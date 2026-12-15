import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, rmdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gitOutput } from '../../adapters/sources/git-objects.ts';
import { digest, object } from '../../schema/knowledge.ts';
import { readOptional } from '../knowledge/transaction.ts';
import { withWriteOnceLock } from '../knowledge/write-once-lock.ts';
import { readDevelopmentCloseout } from '../orchestration/task.ts';
import { canonicalProjectPath } from '../paths.ts';
import { readRun } from '../runs.ts';
import { finalizeMaintenanceBudget, readRetiredMaintenanceBudget, withMaintenanceAuthorization,
  withReadOnlyMaintenanceAuthorization } from './authorization.ts';
import { matchingPins, readMaintenanceCloseoutBatch } from './closeout.ts';
import { mergeEvidence, readCall, readEvidence, readVerificationTokens, type MaterialVersion, type ObserveVerificationUsage, type VerificationCall,
  type VerificationEvidence, type VerificationHandoff, type VerificationHost, type VerificationHostResult,
  type VerificationUsage } from './verification-contract.ts';

const directory = '.product-docs/maintenance/verification';
const blocked = (code: string) => ({ status: 'blocked' as const, code });
const receiptId = (batch: string, request: string) => 'verification-' + digest([batch, request]);
const receiptPattern = /^verification-[a-f0-9]{64}$/;
const byteLimit = 64 * 1024;
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

async function lookup(project: string, batchId: string, requestId: string) {
  const root = await canonicalProjectPath(project, '.');
  const batch = await readMaintenanceCloseoutBatch(root, batchId);
  if (!batch) return;
  const item = batch.items.find(entry => entry.status === 'processing' && entry.request?.id === requestId);
  if (!item?.request) return;
  const { authorization, materials, model, effort, reservation } = item.request;
  const access = { authorization, materials, model, effort, scope_id: item.scope_id };
  return { root, batch, item, access, reservation, receipt: receiptId(batchId, requestId), requestId,
    fingerprint: digest([batch.worktree_id, batch.baseline_versions, batch.receipt, item]) };
}

type Job = NonNullable<Awaited<ReturnType<typeof lookup>>>;
type Source = { git_head: string; git_ref: string | null };
export type MaintenanceCandidate = {
  schema_version: 1; receipt_id: string; batch_id: string; request_id: string;
  project_id: string; worktree_id: string; scope_id: string;
  authorization: Job['access']['authorization']; materials: string[];
  source: Source & { task_id: string; run_id: string; baseline_versions: Record<string, string>;
    changes: Job['item']['changes']; evidence_pins: Job['item']['evidence_pins']; closeout_receipt: Job['batch']['receipt'] };
  call: VerificationCall; calls: VerificationCall[]; result: VerificationEvidence;
};
type State = {
  version: 1; receipt_id: string; batch_id: string; request_id: string; fingerprint: string;
  worktree_id: string; used_units: number; verified_units?: number; reason?: string;
  lease?: { token: string; expires_at: number };
  usage?: (VerificationUsage & { attempt: number })[];
  progress?: { evidence: VerificationEvidence; calls: VerificationCall[] };
  candidate?: MaintenanceCandidate; settled?: true;
};

const statePath = (receipt: string) => `${directory}/${receipt}.json`;
async function loadState(root: string, receipt: string): Promise<State | undefined> {
  const text = await readOptional(root, statePath(receipt));
  if (text === undefined) return;
  const raw: unknown = JSON.parse(text);
  if (!object(raw) || !object(raw.body) || raw.digest !== digest(raw.body) || raw.body.version !== 1 ||
      raw.body.receipt_id !== receipt) throw new Error('知识查证记录损坏');
  return raw.body as State;
}

async function readState(job: Job) {
  const state = await loadState(job.root, job.receipt);
  if (state && (state.worktree_id !== job.batch.worktree_id || state.fingerprint !== job.fingerprint)) {
    throw new Error('知识查证记录与当前工作树或固定请求不一致');
  }
  return state;
}

async function saveState(root: string, state: State) {
  const path = statePath(state.receipt_id);
  const temporary = await canonicalProjectPath(root, path + '.' + randomUUID() + '.tmp');
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify({ body: state, digest: digest(state) }) + '\n');
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, await canonicalProjectPath(root, path));
  } finally { await rm(temporary, { force: true }); }
}

async function serialize<T>(job: Job, operation: () => Promise<T>) {
  const id = randomUUID();
  const staging = `${directory}/${id}.claim`;
  const owner = `owner-${process.pid}-${id}`;
  const path = await canonicalProjectPath(job.root, staging);
  await mkdir(path, { recursive: true, mode: 0o700 });
  try { return await withWriteOnceLock(job.root, `${directory}/${job.batch.id}`, staging, owner, operation); }
  finally {
    await rm(resolve(path, owner), { force: true });
    await rmdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

function view(job: Job, state?: State, now = Date.now(), batchLeased = false) {
  const ids = { batch_id: job.batch.id, request_id: job.requestId };
  if (state?.settled && state.candidate) return { status: 'submitted' as const, ...ids,
    receipt_id: job.receipt, summary: state.candidate.result.summary };
  if (batchLeased) return { status: 'in_progress' as const, ...ids, remaining_units: job.reservation.units - (state?.used_units ?? 0) };
  if (!state) return { status: 'ready' as const, ...ids };
  const remaining_units = job.reservation.units - state.used_units;
  if (state.candidate) return { status: 'paused' as const, ...ids, reason: 'settlement_pending', remaining_units };
  if (state.lease && state.lease.expires_at > now) return { status: 'in_progress' as const, ...ids, remaining_units };
  return { status: 'paused' as const, ...ids, reason: state.lease ? 'lease_expired' : state.reason, remaining_units,
    ...(state.usage?.length ? { usage: state.usage } : {}) };
}

async function hasPeerLease(job: Job, now: number) {
  const peers = job.batch.items.flatMap(item => item.request && item.request.id !== job.requestId ? [item.request.id] : []);
  for (const request of peers) {
    const peer = await loadState(job.root, receiptId(job.batch.id, request));
    if (peer?.worktree_id === job.batch.worktree_id && peer.lease && peer.lease.expires_at > now) return true;
  }
  return false;
}

async function permits(job: Job, action: 'claim' | 'read' | 'submit') {
  return withMaintenanceAuthorization(job.root, { ...job.access, action }, () => true);
}

export async function readMaintenanceVerification(project: string, batchId: string, requestId: string) {
  const job = await lookup(project, batchId, requestId);
  if (!job) return blocked('VERIFICATION_REQUEST_NOT_FOUND');
  const access = await withReadOnlyMaintenanceAuthorization(job.root, { ...job.access, action: 'read' }, async () => {
    const now = Date.now();
    return view(job, await readState(job), now, await hasPeerLease(job, now));
  });
  return access.status === 'allowed' ? access.value : blocked(access.reason);
}

export async function readMaintenanceCandidate(project: string, receipt: string) {
  return withMaintenanceCandidate(project, receipt, 'read', ({ candidate }) => ({ status: 'submitted' as const, candidate }), true);
}

async function readMaintenanceHandoff(project: string, receipt: string) {
  return withMaintenanceCandidate(project, receipt, 'read', async ({ candidate, sourceCurrent }) => {
    const { readMaintenancePublicationStatus } = await import('../knowledge/investigation.ts');
    const release = await readMaintenancePublicationStatus(project, receipt);
    const knownUnpublished = 'receipt_id' in release && 'code' in release
      && ['MAINTENANCE_TEST_EVIDENCE_REQUIRED', 'MAINTENANCE_SOURCE_CHANGED',
        'MAINTENANCE_REVIEW_BLOCKED', 'action_not_allowed'].includes(release.code);
    const publication = release.status === 'published' && 'knowledge_revision' in release
      ? { status: 'published', current: release.current, revision: release.knowledge_revision }
      : release.status === 'submitted' || release.status === 'awaiting_review'
        ? { status: 'unpublished', review: release.status === 'awaiting_review' ? 'awaiting_review' : 'pending' }
        : knownUnpublished
          ? { status: 'unpublished', review: 'blocked', code: release.code }
          : { status: 'unknown', ...('code' in release ? { code: release.code } : {}) };
    const { summary, conditions, exceptions, citations, tests, pending } = candidate.result;
    const sources = new Map<string, { path: string; before: number[]; after: number[] }>();
    for (const citation of citations) {
      const source = sources.get(citation.path) ?? { path: citation.path, before: [], after: [] };
      source[citation.version].push(citation.line);
      sources.set(citation.path, source);
    }
    return { status: 'submitted' as const, receipt_id: receipt, evidence: {
      summary, conditions, exceptions, sources: [...sources.values()], test_states: tests.map(test => test.result), pending,
      applicability: await sourceCurrent() ? 'current' : 'needs_recheck', publication,
    } };
  }, true);
}

type CandidateAccess = {
  candidate: MaintenanceCandidate;
  required_tests: string[];
  sourceCurrent: () => Promise<boolean>;
};

// 发布回调与撤权共用一把锁，来源仍须在正式切换前再次复核。
export async function withMaintenanceCandidate<T>(project: string, receipt: string, action: 'read' | 'publish',
  use: (binding: CandidateAccess) => T | Promise<T>, readOnly = false) {
  if (!receiptPattern.test(receipt)) return blocked('VERIFICATION_RECEIPT_INVALID');
  const root = await canonicalProjectPath(project, '.');
  const saved = await loadState(root, receipt);
  if (!saved) return blocked('VERIFICATION_RECEIPT_NOT_FOUND');
  const job = await lookup(root, saved.batch_id, saved.request_id);
  if (!job || job.receipt !== receipt || job.batch.worktree_id !== saved.worktree_id) return blocked('VERIFICATION_RECEIPT_NOT_FOUND');
  const authorize = readOnly ? withReadOnlyMaintenanceAuthorization : withMaintenanceAuthorization;
  const access = await authorize(root, { ...job.access, action }, async () => {
    const state = await readState(job);
    if (!state?.settled || !state.candidate) return blocked('VERIFICATION_RECEIPT_NOT_FOUND');
    const candidate = state.candidate;
    return use({ candidate, required_tests: job.item.test_evidence, sourceCurrent: async () => {
      const currentJob = await lookup(root, job.batch.id, job.requestId);
      if (currentJob?.fingerprint !== job.fingerprint) return false;
      const current = await fixedSource(job);
      return !!current && current.git_head === candidate.source.git_head && current.git_ref === candidate.source.git_ref;
    } });
  });
  return access.status === 'allowed' ? access.value : blocked(access.reason);
}

const pins = (job: Job) => new Map<string, string | null>([
  ...job.item.changes.map(change => [change.path, change.after] as const), ...Object.entries(job.item.evidence_pins),
]);

async function fixedSource(job: Job): Promise<Source | undefined> {
  const record = await readDevelopmentCloseout(job.root, job.batch.task_id);
  if (record?.receipt?.digest !== job.batch.receipt.digest || !record.git_head) return;
  const [head, ref] = await Promise.all([
    gitOutput(job.root, ['rev-parse', '--verify', 'HEAD']).then(value => value.trim(), () => undefined),
    gitOutput(job.root, ['symbolic-ref', '--quiet', 'HEAD']).then(value => value.trim(),
      (error: { code?: unknown }) => error.code === 1 ? null : undefined),
  ]);
  if (head !== record.git_head || ref !== record.git_ref || !await matchingPins(job.root, [...pins(job)]).catch(() => false)) return;
  return { git_head: record.git_head, git_ref: record.git_ref };
}

async function currentText(root: string, path: string, expected: string) {
  const file = await open(await canonicalProjectPath(root, path),
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > byteLimit) return;
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(buffer, { offset: 0, length: buffer.length });
    const bytes = buffer.subarray(0, bytesRead);
    if (sha256(bytes) === expected && !bytes.includes(0)) return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally { await file.close(); }
}

async function original(job: Job, path: string, version: MaterialVersion) {
  if (version === 'after') {
    const expected = pins(job).get(path);
    if (expected) return currentText(job.root, path, expected);
    return;
  }
  const change = job.item.changes.find(entry => entry.path === path);
  if (!change?.before) return;
  const run = await readRun(job.root, job.batch.run_id);
  const source = run.sources.find(entry => entry.source_id === change.source_id &&
    entry.snapshot_id === job.batch.baseline_versions[change.source_id]);
  const saved = source?.files.find(entry => entry.path === change.source_path && entry.hash === change.before);
  if (saved?.content !== undefined && saved.size <= byteLimit && sha256(saved.content) === saved.hash) return saved.content;
}

type Timing = { leaseMs?: number; timeoutMs?: number; now?: () => number };
function hasConfirmedUsage(usage: VerificationUsage) {
  return usage.final?.confirmed === true && !!readVerificationTokens(usage.final.tokens, true);
}

function confirmedUsage(state: State, attempt: number) {
  return state.usage?.some(entry => entry.attempt === attempt && hasConfirmedUsage(entry)) ?? false;
}

function verifiedUnits(state: State) {
  if (state.verified_units !== undefined) return state.verified_units;
  // 旧宿主回执没有尝试编号，可能与最终计量重叠。分别计数取较大值，且当前租约单独核对。
  const lastFinished = state.used_units - Number(!!state.lease);
  const attempts = new Set(state.usage?.filter(entry => Number.isSafeInteger(entry.attempt) &&
    entry.attempt > 0 && entry.attempt <= lastFinished && hasConfirmedUsage(entry)).map(entry => entry.attempt));
  return Math.max(state.candidate?.calls.length ?? state.progress?.calls.length ?? 0, attempts.size);
}

async function closeRetiredBudget(job: Job, state: State | undefined, now: number) {
  const entry = await readRetiredMaintenanceBudget(job.root, { ...job.access, action: 'dispatch', mode: 'closeout',
    attempt_id: job.reservation.attempt_id }, job.reservation.units);
  if (!entry) return blocked('VERIFICATION_SETTLEMENT_PENDING');
  if (!entry.retired) return blocked('VERIFICATION_AUTHORIZATION_ACTIVE');
  const { status, attempt_id, used_units } = entry;
  if (status !== 'reserved') return { status, attempt_id, used_units };
  if (state?.lease && state.lease.expires_at > now) return { status: 'pending_review' as const, reason: 'in_progress', attempt_id };
  const used = state?.used_units ?? 0;
  const confirmed = state ? verifiedUnits(state) + Number(!!state.lease && confirmedUsage(state, used)) : 0;
  if (used !== confirmed) return { status: 'pending_review' as const, reason: 'execution_unverified', attempt_id };
  return finalizeMaintenanceBudget(job.root, { authorization: job.access.authorization, attempt_id,
    ...(used ? { outcome: 'settle', used_units: used } : { outcome: 'release' }) });
}

async function settleRetiredVerification(root: string, batchId: string, requestId: string) {
  const job = await lookup(root, batchId, requestId);
  if (!job) return blocked('VERIFICATION_REQUEST_NOT_FOUND');
  return serialize(job, async () => closeRetiredBudget(job, await readState(job), Date.now()));
}

async function recoverSettlement(job: Job, state: State) {
  const result = await finalizeMaintenanceBudget(job.root, { authorization: job.access.authorization,
    attempt_id: job.reservation.attempt_id, outcome: 'settle', used_units: state.used_units }, true);
  if (result.status === 'denied' && ['authorization_revoked', 'authorization_paused', 'authorization_stale'].includes(result.reason)) {
    await closeRetiredBudget(job, state, Date.now());
    return blocked(result.reason);
  }
  if (result.status !== 'settled') return blocked('VERIFICATION_SETTLEMENT_PENDING');
  if (!state.settled) {
    state.settled = true;
    await saveState(job.root, state);
  }
  return view(job, state);
}

export async function runMaintenanceVerification(project: string, batchId: string, requestId: string, host: VerificationHost,
  timing: Timing = {}) {
  const job = await lookup(project, batchId, requestId);
  if (!job) return blocked('VERIFICATION_REQUEST_NOT_FOUND');
  const now = timing.now ?? Date.now;
  const timeoutMs = timing.timeoutMs ?? 120_000;
  const claim = await serialize(job, async () => {
    const access = await permits(job, 'read');
    if (access.status !== 'allowed') return blocked(access.reason);
    const existing = await readState(job);
    if (existing?.settled) return view(job, existing, now());
    if (existing?.candidate) return recoverSettlement(job, existing);
    const claimedAt = now();
    if (existing?.lease && existing.lease.expires_at > claimedAt) return view(job, existing, claimedAt);
    if (await hasPeerLease(job, claimedAt)) return view(job, existing, claimedAt, true);
    const state: State = existing ?? { version: 1, receipt_id: job.receipt, batch_id: batchId, request_id: requestId,
      fingerprint: job.fingerprint, worktree_id: job.batch.worktree_id, used_units: 0 };
    if (state.used_units >= job.reservation.units) {
      state.verified_units = verifiedUnits(state) + Number(!!state.lease && confirmedUsage(state, state.used_units));
      delete state.lease;
      state.reason = 'budget_exceeded';
      await saveState(job.root, state);
      return recoverSettlement(job, state);
    }
    for (const action of ['claim', 'submit'] as const) {
      const eligibility = await permits(job, action);
      if (eligibility.status !== 'allowed') return blocked(eligibility.reason);
    }
    const source = await fixedSource(job);
    if (!source) return blocked('VERIFICATION_SOURCE_CHANGED');
    const token = randomUUID();
    const leased = await withMaintenanceAuthorization(job.root, { ...job.access, action: 'dispatch', mode: 'closeout',
      attempt_id: job.reservation.attempt_id }, async () => {
      delete state.reason;
      state.verified_units = verifiedUnits(state) + Number(!!state.lease && confirmedUsage(state, state.used_units));
      state.lease = { token, expires_at: now() + (timing.leaseMs ?? timeoutMs + 30_000) };
      state.used_units++;
      await saveState(job.root, state);
      return { token, attempt: state.used_units, prior: state.progress };
    });
    return leased.status === 'allowed' ? leased.value : blocked(leased.reason);
  });
  if (!('token' in claim)) return claim;
  const scopedChanges = job.item.changes.map(({ path, source_id, source_version, before, after }) =>
    ({ path, source_id, source_version, before, after }));
  const handoff: VerificationHandoff = { goal: '独立核对新旧业务规则、例外与既有测试记录，提交候选和缺口。',
    model: job.access.model, scope_id: job.access.scope_id, materials: job.access.materials,
    ...(job.access.effort !== undefined ? { effort: job.access.effort } : {}),
    baseline_versions: Object.fromEntries(scopedChanges.map(change =>
      [change.source_id, job.batch.baseline_versions[change.source_id]])), changes: scopedChanges,
    rules: job.item.rule_ids, evidence: job.item.test_evidence,
    ...(claim.prior ? { prior_evidence: claim.prior.evidence } : {}) };
  const opened = new Map<string, number>();
  for (const citation of claim.prior?.evidence.citations ?? []) {
    const key = JSON.stringify([citation.path, citation.version]);
    opened.set(key, Math.max(opened.get(key) ?? 0, citation.line));
  }
  const signal = AbortSignal.timeout(timeoutMs);
  const observeUsage: ObserveVerificationUsage = usage => serialize(job, async () => {
    const state = await readState(job);
    if (!state?.lease || state.lease.token !== claim.token || state.lease.expires_at <= now()) return;
    const entry = { ...usage, attempt: claim.attempt };
    const previous = state.usage?.at(-1);
    if (previous?.attempt === claim.attempt && digest(previous) === digest(entry)) return;
    state.usage = [...(state.usage ?? []).filter(record => record.attempt !== claim.attempt), entry];
    await saveState(job.root, state);
  });
  const read = async (path: string, version: MaterialVersion) => {
    if (signal.aborted || !job.access.materials.includes(path) || (version !== 'before' && version !== 'after')) return;
    return serialize(job, async () => {
      const lease = (await readState(job))?.lease;
      if (signal.aborted || lease?.token !== claim.token || lease.expires_at <= now()) return;
      const authorized = await withMaintenanceAuthorization(job.root, { ...job.access, action: 'read' }, () =>
        original(job, path, version).catch(() => undefined));
      if (authorized.status !== 'allowed' || authorized.value === undefined) return;
      opened.set(JSON.stringify([path, version]), authorized.value.split(/\r\n|\n|\r/u).length);
      return authorized.value;
    });
  };
  let onTimeout: () => void = () => {};
  const timeout = new Promise<VerificationHostResult>(done => {
    onTimeout = () => done({ status: 'paused', reason: 'timeout' });
    signal.addEventListener('abort', onTimeout, { once: true });
  });
  const result = await Promise.race([Promise.resolve().then(() => host(handoff, read, signal, observeUsage))
    .catch((): VerificationHostResult => ({ status: 'paused', reason: 'host_failed' })), timeout]);
  signal.removeEventListener('abort', onTimeout);
  return serialize(job, async () => {
    const state = await readState(job);
    if (!state?.lease || state.lease.token !== claim.token || state.lease.expires_at <= now()) return blocked('VERIFICATION_LEASE_EXPIRED');
    delete state.lease;
    const call = result.status !== 'paused' ? readCall(result.call, job.access.model, job.access.effort) : undefined;
    state.verified_units = verifiedUnits(state) + Number(!!call || confirmedUsage(state, claim.attempt));
    const evidence = result.status !== 'paused' && call ? readEvidence(result.output, opened, handoff.evidence) : undefined;
    if (!call || !evidence) {
      state.reason = result.status === 'paused' ? result.reason : call ? 'invalid_candidate' : 'model_mismatch';
      if (result.status === 'paused' && result.charge === false &&
          !state.usage?.some(entry => entry.attempt === claim.attempt)) state.used_units--;
      await saveState(job.root, state);
      const access = await permits(job, 'read');
      if (access.status !== 'allowed') {
        await closeRetiredBudget(job, state, now());
        return blocked(access.reason);
      }
      if (state.used_units >= job.reservation.units) return recoverSettlement(job, state);
      return view(job, state, now());
    }
    const source = await fixedSource(job);
    if (!source) {
      state.reason = 'VERIFICATION_SOURCE_CHANGED';
      await saveState(job.root, state);
      const access = await permits(job, 'read');
      if (access.status !== 'allowed') {
        await closeRetiredBudget(job, state, now());
        return blocked(access.reason);
      }
      return view(job, state, now());
    }
    const submission = await withMaintenanceAuthorization(job.root, { ...job.access, action: 'submit' }, async () => {
      const resultEvidence = mergeEvidence(state.progress?.evidence, evidence);
      const calls = [...(state.progress?.calls ?? []), call];
      if (result.status === 'checkpoint') {
        state.progress = { evidence: resultEvidence, calls };
        state.reason = 'evidence_checkpoint';
        await saveState(job.root, state);
        return;
      }
      state.candidate = { schema_version: 1, receipt_id: job.receipt, batch_id: batchId, request_id: requestId,
        project_id: job.batch.project_id, worktree_id: job.batch.worktree_id, scope_id: job.access.scope_id,
        authorization: job.access.authorization, materials: job.access.materials, source: { ...source,
          task_id: job.batch.task_id, run_id: job.batch.run_id, baseline_versions: handoff.baseline_versions,
          changes: job.item.changes, evidence_pins: job.item.evidence_pins, closeout_receipt: job.batch.receipt },
        call, calls, result: resultEvidence };
      delete state.progress;
      await saveState(job.root, state);
    });
    if (submission.status !== 'allowed') {
      state.reason = submission.reason;
      await saveState(job.root, state);
      await closeRetiredBudget(job, state, now());
      return blocked(submission.reason);
    }
    return state.candidate || state.used_units >= job.reservation.units
      ? recoverSettlement(job, state) : view(job, state, now());
  });
}

export async function maintenanceVerificationCommand(root: string, args: string[], confirmed: boolean) {
  if (confirmed && args[0] === 'settle' && args.length === 3) return settleRetiredVerification(root, args[1], args[2]);
  if (!confirmed && args[0] === 'status' && args.length === 3) return readMaintenanceVerification(root, args[1], args[2]);
  if (!confirmed && args[0] === 'candidate' && args.length === 2) return readMaintenanceCandidate(root, args[1]);
  if (!confirmed && args[0] === 'handoff' && args.length === 2) return readMaintenanceHandoff(root, args[1]);
  if (!confirmed && args[0] === 'run' && args.length === 4 && (args[3] === 'codex' || args[3] === 'claude')) {
    const { nativeVerificationHost } = await import('../../adapters/hosts/verification.ts');
    return runMaintenanceVerification(root, args[1], args[2], nativeVerificationHost(args[3]));
  }
  return blocked('VERIFICATION_ARGUMENT_INVALID');
}
