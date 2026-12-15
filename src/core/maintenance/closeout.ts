import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import type { LocalSnapshot } from '../../adapters/sources/local.ts';
import { digest, object } from '../../schema/knowledge.ts';
import { knowledgeChangeFilter, listKnowledgeClues, reconcileKnowledgeClues, sourceGapAtPath,
  type ReconcileCluesInput } from '../knowledge/change-clues.ts';
import { readOptional, validSubmissionId, worktreePin, writeJsonOnce } from '../knowledge/transaction.ts';
import { withWriteOnceLock } from '../knowledge/write-once-lock.ts';
import { readDevelopmentCloseout } from '../orchestration/task.ts';
import { canonicalProjectPath } from '../paths.ts';
import { readRun } from '../runs.ts';
import { isOutside, slash } from '../sync/reconcile.ts';
import { authorizedModelEffort, finalizeMaintenanceBudget, readMaintenanceAuthorization, reserveMaintenanceBudget, withMaintenanceAuthorization,
  type MaintenanceAuthorizationRef, type MaintenanceDispatchRequest } from './authorization.ts';
import { isVerificationEffort, type VerificationEffort } from './verification-contract.ts';

const directory = '.product-docs/maintenance/closeout';
const planPath = (task: string) => `${directory}/plan-${task}.json`;
const batchPath = (id: string) => `${directory}/${id}.json`;
const batchId = (worktree: string, task: string) => 'batch-' + digest([worktree, task]);
const quietPath = (id: string, receipt: string) => `${directory}/quiet-${digest([id, receipt])}.json`;
const isBatchId = (value: string) => /^batch-[a-f0-9]{64}$/.test(value);
const blocked = (code: string) => ({ status: 'blocked' as const, code });
const label = (value: unknown): value is string => typeof value === 'string' && value.length > 0 &&
  value.length <= 512 && value.trim() === value && !/[\x00-\x1f\x7f]/u.test(value);
const sorted = (values: readonly string[]) => [...new Set(values)].sort();

type Development = NonNullable<Awaited<ReturnType<typeof readDevelopmentCloseout>>>;
type Receipt = NonNullable<Development['receipt']>;
type ScopePlan = { scope_id: string; paths: string[]; units: number; decision_prompt?: string };
type Plan = { worktree_id: string; task_id: string; context_digest: string; project_id: string; run_id: string;
  model: string; effort?: VerificationEffort; items: ScopePlan[]; source_pin: string; baseline_versions: Record<string, string> };
type Change = Receipt['changes'][number] & { source_id: string; source_version: string; source_path: string };
type Request = { id: string; authorization: MaintenanceAuthorizationRef; materials: string[]; model: string; effort?: VerificationEffort;
  reservation: { attempt_id: string; units: number } };
const decisions = ['allow', 'deny', 'defer'] as const;
type Decision = typeof decisions[number];
type Reviewed = NonNullable<ReconcileCluesInput['no_business_impact']>;
type Item = { id: string; scope_id: string; units: number; changes: Change[]; clue_ids: string[]; rule_ids: string[];
  test_evidence: string[]; evidence_pins: Record<string, string>; unresolved_paths: string[];
  reason?: string; request?: Request; reservation_pending?: Request; reservation_round?: number;
  decision_prompt?: string; decision?: Decision;
  status: 'blocked' | 'processing' | 'awaiting_review' | 'declined' | 'deferred' };
export type MaintenanceCloseoutBatch = { id: string; task_id: string; worktree_id: string; project_id: string; run_id: string;
  baseline_versions: Record<string, string>; receipt: Pick<Receipt, 'attempt' | 'checkpoint' | 'digest'>; items: Item[];
  question_item_ids?: string[]; reviewed: Reviewed };

async function readSaved<T extends { worktree_id: string }>(root: string, file: string, worktree: string): Promise<T | undefined> {
  const text = await readOptional(root, file);
  if (text === undefined) return;
  const envelope: unknown = JSON.parse(text);
  if (!object(envelope) || !object(envelope.body) || envelope.digest !== digest(envelope.body)) throw new Error('维护收尾记录损坏');
  if (envelope.body.worktree_id !== worktree) return;
  return envelope.body as T;
}

function sealed<T>(body: T) { return { body, digest: digest(body) }; }

async function saveBatch(root: string, batch: MaintenanceCloseoutBatch) {
  const path = batchPath(batch.id);
  const contents = JSON.stringify(sealed(batch)) + '\n';
  if (contents === await readOptional(root, path)) return;
  const temporary = await canonicalProjectPath(root, path + '.' + randomUUID() + '.tmp');
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, await canonicalProjectPath(root, path));
  } finally { await rm(temporary, { force: true }); }
}

async function lockTask<T>(root: string, task: string, action: () => Promise<T>) {
  const id = randomUUID();
  const staging = `${directory}/${id}.claim`;
  const owner = `owner-${process.pid}-${id}`;
  await mkdir(await canonicalProjectPath(root, directory), { recursive: true });
  const local = await canonicalProjectPath(root, staging);
  await mkdir(local);
  try { return await withWriteOnceLock(root, `${directory}/task-${task}`, staging, owner, action); }
  finally {
    await rm(resolve(local, owner), { force: true });
    try { await rmdir(local); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

function readPlanInput(input: unknown, development: Development) {
  if (!object(input) || !label(input.project_id) || !label(input.model) || typeof input.run_id !== 'string' ||
      input.effort !== undefined && !isVerificationEffort(input.effort) ||
      !/^run_[a-f0-9-]{36}$/.test(input.run_id) || !Array.isArray(input.items) || !input.items.length || input.items.length > 128) return;
  const items: ScopePlan[] = [];
  for (const item of input.items) {
    if (!object(item) || !label(item.scope_id) || !Array.isArray(item.paths) || !item.paths.length ||
        !item.paths.every(path => typeof path === 'string' && Object.hasOwn(development.files, path)) ||
        typeof item.units !== 'number' || !Number.isSafeInteger(item.units) || item.units < 1 ||
        items.some(prior => prior.scope_id === item.scope_id) ||
        item.decision_prompt !== undefined && !label(item.decision_prompt)) return;
    items.push({ scope_id: item.scope_id, paths: sorted(item.paths), units: item.units,
      ...(item.decision_prompt ? { decision_prompt: item.decision_prompt } : {}) });
  }
  if (Object.keys(development.files).some(path => !items.some(item => item.paths.includes(path)))) return;
  return { project_id: input.project_id, run_id: input.run_id, model: input.model, items,
    ...(input.effort !== undefined ? { effort: input.effort } : {}) };
}

async function fixedRun(root: string, id: string) {
  const run = await readRun(root, id);
  if (run.task.allowed_output !== resolve(root, '.product-docs', 'runs', id, 'result')) throw new Error('固定来源任务属于其他工作树');
  return run;
}

function mappedSource(root: string, path: string, sources: LocalSnapshot[]) {
  const target = resolve(root, path);
  return sources.filter(source => source.capture_mode !== 'git_object' && !source.origin_uri &&
    !isOutside(slash(relative(root, source.root))) && !isOutside(slash(relative(source.root, target))))
    .sort((left, right) => right.root.length - left.root.length)[0];
}

function sourcePath(root: string, path: string, source: LocalSnapshot) {
  return slash(relative(source.root, resolve(root, path)));
}

function observedHash(source: LocalSnapshot, path: string) {
  return source.files.find(file => file.path === path)?.hash ?? null;
}

export async function prepareMaintenanceCloseout(project: string, task: string, input: unknown) {
  const root = await canonicalProjectPath(project, '.');
  const worktree = await worktreePin(root);
  const development = await readDevelopmentCloseout(root, task);
  if (!development || development.receipt) return blocked('CLOSEOUT_DEVELOPMENT_BASELINE_REQUIRED');
  const fields = readPlanInput(input, development);
  if (!fields) return blocked('CLOSEOUT_PLAN_INVALID');
  const run = await fixedRun(root, fields.run_id).catch(() => undefined);
  if (!run || !run.sources.some(source => !source.origin_uri && source.capture_mode !== 'git_object') ||
      Object.entries(development.files).some(([path, before]) => {
        const source = mappedSource(root, path, run.sources);
        return source && observedHash(source, sourcePath(root, path, source)) !== before;
      })) return blocked('CLOSEOUT_SOURCE_BASELINE_MISMATCH');
  const plan: Plan = { ...fields, task_id: task, worktree_id: worktree, context_digest: development.context_digest,
    baseline_versions: run.task.source_versions, source_pin: digest(run.task.source_vector) };
  // 同一固定来源任务只绑定一次，避免把旧范围误用到另一轮开发。
  return lockTask(root, task, async () => {
    if ((await readDevelopmentCloseout(root, task))?.receipt) return blocked('CLOSEOUT_DEVELOPMENT_BASELINE_REQUIRED');
    const prior = await readSaved<Plan>(root, planPath(task), worktree);
    if (prior) return digest(prior) === digest(plan) ? { status: 'prepared' as const, plan: prior } : blocked('CLOSEOUT_PLAN_CONFLICT');
    const binding = `${directory}/${plan.run_id}.json`;
    const owner = sealed({ worktree_id: worktree, task_id: task });
    if (!await writeJsonOnce(root, binding, owner) &&
        (await readSaved<{ worktree_id: string; task_id: string }>(root, binding, worktree))?.task_id !== task) {
      return blocked('CLOSEOUT_RUN_ALREADY_BOUND');
    }
    await writeJsonOnce(root, planPath(task), sealed(plan));
    return { status: 'prepared' as const, plan };
  });
}

function reviewedLocations(input: unknown): Reviewed | undefined {
  if (input === undefined) return [];
  if (!object(input) || !Array.isArray(input.no_business_impact) || input.no_business_impact.length > 512) return;
  const reviewed = [];
  for (const entry of input.no_business_impact) {
    if (!object(entry) || typeof entry.source_id !== 'string' || !/^source_[a-f0-9-]{36}$/.test(entry.source_id) ||
        typeof entry.source_version !== 'string' || !/^snapshot_[a-f0-9]{64}$/.test(entry.source_version) || !label(entry.path) ||
        entry.path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:]/u.test(part))) return;
    reviewed.push({ source_id: entry.source_id, source_version: entry.source_version, path: entry.path });
  }
  return reviewed;
}

async function makeBatch(root: string, plan: Plan, receipt: Receipt, run: Awaited<ReturnType<typeof fixedRun>>, reviewed: Reviewed) {
  const observed = new Map<string, LocalSnapshot>();
  const isBusinessPath = await knowledgeChangeFilter(root);
  const clues = await reconcileKnowledgeClues(root, { project_id: plan.project_id, task_id: plan.task_id,
    scopes: plan.items.map(item => item.scope_id), run_id: plan.run_id, test_evidence: [], no_business_impact: reviewed }, 'deny',
    { observeSource: source => observed.set(source.source_id, source), allowCompletePaths: true });
  const recorded = (await listKnowledgeClues(root, plan.project_id)).filter(clue => clue.task_ids.includes(plan.task_id));
  const batch: MaintenanceCloseoutBatch = { id: batchId(plan.worktree_id, plan.task_id), task_id: plan.task_id,
    worktree_id: plan.worktree_id, project_id: plan.project_id, run_id: plan.run_id, baseline_versions: plan.baseline_versions,
    receipt: { attempt: receipt.attempt, checkpoint: receipt.checkpoint, digest: receipt.digest }, items: [], reviewed };
  for (const scope of plan.items) {
    const changes: Change[] = [];
    const clueIds = new Set<string>();
    const ruleIds = new Set<string>();
    const unresolved_paths: string[] = [];
    let reason: string | undefined;
    for (const change of receipt.changes.filter(change => scope.paths.includes(change.path))) {
      if (!isBusinessPath(resolve(root, change.path))) continue;
      const source = mappedSource(root, change.path, run.sources);
      const current = source && observed.get(source.source_id);
      if (!source || !current ||
          'code' in clues && ['CLUE_KNOWLEDGE_UNAVAILABLE', 'CLUE_PROJECT_MISMATCH'].includes(clues.code ?? '')) {
        reason = 'source_reconciliation_incomplete';
        unresolved_paths.push(change.path);
        continue;
      }
      const path = sourcePath(root, change.path, source);
      if (sourceGapAtPath(source, path) || sourceGapAtPath(current, path)) {
        reason = 'source_reconciliation_incomplete';
        unresolved_paths.push(change.path);
        continue;
      }
      if (current.excluded.some(entry => entry.path === path)) continue;
      if (observedHash(source, path) !== change.before || observedHash(current, path) !== change.after) {
        reason = 'source_reconciliation_incomplete';
        unresolved_paths.push(change.path);
        continue;
      }
      if (reviewed.some(entry => entry.source_id === source.source_id && entry.source_version === current.snapshot_id && entry.path === path)) continue;
      const matches = [...clues.clues, ...recorded].filter(clue => clue.source_id === source.source_id && clue.source_version === current.snapshot_id &&
        clue.scopes.includes(scope.scope_id) && clue.locations.some(location => location.path === path));
      if (!matches.length) continue;
      for (const clue of matches) {
        clueIds.add(clue.id);
        if (clue.rule_id) ruleIds.add(clue.rule_id);
      }
      changes.push({ ...change, source_id: source.source_id, source_version: current.snapshot_id, source_path: path });
    }
    if (!changes.length && !reason) continue;
    const evidence = receipt.checks.filter(check => changes.some(change => change.path === check.path));
    const ruleEvidence = receipt.rule_checks.filter(check => changes.some(change =>
      check.paths.includes(change.path) || check.path === change.path));
    for (const check of ruleEvidence) ruleIds.add(check.rule_id);
    if (!reason && changes.some(change => !evidence.some(check => check.path === change.path) &&
        !ruleEvidence.some(check => check.paths.includes(change.path) || check.path === change.path))) reason = 'test_evidence_required';
    batch.items.push({ id: digest([batch.id, scope.scope_id]), scope_id: scope.scope_id, units: scope.units, changes,
      clue_ids: [...clueIds].sort(), rule_ids: [...ruleIds].sort(), unresolved_paths,
      test_evidence: sorted([...evidence.map(check => `${check.path}#${digest(check)}`),
        ...ruleEvidence.map(check => `${check.path}#${check.name}`)]),
      evidence_pins: Object.fromEntries(ruleEvidence.map(check => [check.path, check.sha256])),
      status: 'blocked', ...(reason ? { reason } : {}), ...(scope.decision_prompt ? { decision_prompt: scope.decision_prompt } : {}) });
  }
  return batch;
}

export async function matchingPins(root: string, pins: ReadonlyArray<readonly [string, string | null]>) {
  for (const [path, expected] of pins) {
    const file = await canonicalProjectPath(root, path);
    const contents = await readFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if ((contents === undefined ? null : createHash('sha256').update(contents).digest('hex')) !== expected) return false;
  }
  return true;
}

async function releasePending(root: string, batch: MaintenanceCloseoutBatch, item: Item) {
  if (!item.reservation_pending) return;
  const { authorization, reservation } = item.reservation_pending;
  const released = await finalizeMaintenanceBudget(root, { authorization, attempt_id: reservation.attempt_id, outcome: 'release' });
  if (released.status === 'released') item.reservation_round = (item.reservation_round ?? 0) + 1;
  else if (!('reason' in released) || released.reason !== 'budget_reservation_required') throw new Error('派工预留仍需核对');
  delete item.reservation_pending;
  await saveBatch(root, batch);
}

async function dispatch(root: string, batch: MaintenanceCloseoutBatch, plan: Pick<Plan, 'model' | 'effort'>) {
  const current = await readMaintenanceAuthorization(root);
  const { model } = plan;
  for (const item of batch.items) {
    if (item.request || item.decision === 'deny' || item.decision === 'defer' ||
        item.reason === 'source_reconciliation_incomplete' || item.reason === 'test_evidence_required') continue;
    if (current.status !== 'active' || current.policy.mode !== 'closeout') {
      await releasePending(root, batch, item);
      item.reason = current.status === 'active' ? 'mode_not_allowed' : 'authorization_pending';
      continue;
    }
    const authorization = current.authorization;
    const effort = plan.effort ?? authorizedModelEffort(current.policy, model);
    const execution = effort === undefined ? { model } : { model, effort };
    if (item.reservation_pending && digest(item.reservation_pending.authorization) !== digest(authorization)) {
      await releasePending(root, batch, item);
    }
    const attempt_id = 'reservation-' + digest([item.id, authorization, item.reservation_round ?? 0]);
    const materials = sorted([...item.changes.map(change => change.path), ...Object.keys(item.evidence_pins)]);
    const request: MaintenanceDispatchRequest = { authorization, scope_id: item.scope_id, materials,
      ...execution, action: 'dispatch', mode: 'closeout', attempt_id };
    const access = await withMaintenanceAuthorization(root, { authorization, scope_id: item.scope_id,
      materials, ...execution, action: 'read' }, () => true);
    if (access.status !== 'allowed') {
      item.status = 'blocked';
      item.reason = 'reason' in access ? access.reason : 'authorization_pending';
      continue;
    }
    if (!current.policy.actions.includes('dispatch')) {
      item.status = 'blocked';
      item.reason = 'action_not_allowed';
      continue;
    }
    if (item.decision_prompt && !item.decision) {
      if (!batch.question_item_ids || batch.question_item_ids.includes(item.id)) {
        item.status = 'awaiting_review';
        delete item.reason;
      } else {
        item.status = 'blocked';
        item.reason = 'decision_round_closed';
      }
      continue;
    }
    const pins = [...item.changes.map(change => [change.path, change.after] as const),
      ...Object.entries(item.evidence_pins)];
    if (!await matchingPins(root, pins).catch(() => false)) {
      await releasePending(root, batch, item);
      item.status = 'blocked';
      item.reason = 'source_reconciliation_incomplete';
      continue;
    }
    const registration = { id: 'request-' + item.id, authorization, materials, ...execution, reservation: { attempt_id, units: item.units } };
    if (!item.reservation_pending) {
      item.reservation_pending = registration;
      await saveBatch(root, batch);
    }
    const budget = await reserveMaintenanceBudget(root, request, item.units);
    if (budget.status !== 'reserved') {
      delete item.reservation_pending;
      if (budget.status === 'released') item.reservation_round = (item.reservation_round ?? 0) + 1;
      item.reason = 'reason' in budget ? budget.reason : budget.status === 'released' ? 'reservation_retry'
        : budget.status === 'settled' ? 'budget_attempt_conflict' : 'authorization_pending';
      continue;
    }
    const result = await withMaintenanceAuthorization(root, request, async () => {
      item.request = registration;
      delete item.reservation_pending;
      item.status = 'processing';
      delete item.reason;
      await saveBatch(root, batch);
    });
    if (result.status !== 'allowed') {
      await releasePending(root, batch, item);
      item.reason = 'reason' in result ? result.reason : 'authorization_pending';
    }
  }
  await saveBatch(root, batch);
}

const options = [
  { id: 'allow', consequence: '有有效授权和足够额度时，允许安排该范围的查证。' },
  { id: 'deny', consequence: '本轮关闭该项并保留拒绝记录。' },
  { id: 'defer', consequence: '保留待处理记录，本轮先继续其他范围。' },
] as const;

async function finishView(root: string, batch: MaintenanceCloseoutBatch) {
  const questions = batch.question_item_ids ? [] : batch.items.filter(item => item.status === 'awaiting_review')
    .map(item => ({ item_id: item.id, scope_id: item.scope_id, prompt: item.decision_prompt, options }));
  if (questions.length) {
    batch.question_item_ids = questions.map(question => question.item_id);
    await saveBatch(root, batch);
  }
  return { status: 'completed' as const, batch, questions, ...await delivery(root, batch, true) };
}

async function delivery(root: string, batch: MaintenanceCloseoutBatch, generate = false) {
  const { maintenanceDelivery, maintenancePresentation } = await import('./delivery.ts');
  const plan = await readSaved<Plan>(root, planPath(batch.task_id), batch.worktree_id);
  const authorization = await readMaintenanceAuthorization(root);
  const visible = { ...batch, items: batch.items.filter(item => closeoutAccess(item, plan?.model, authorization)) };
  const view = await maintenanceDelivery(root, visible);
  const presentation = await maintenancePresentation(root, visible, plan?.model, authorization, view, generate);
  return { delivery: view, ...(presentation ? { presentation } : {}) };
}

export async function finishMaintenanceCloseout(project: string, task: string, review?: unknown) {
  if (!validSubmissionId(task)) return blocked('CLOSEOUT_TASK_INVALID');
  const root = await canonicalProjectPath(project, '.');
  const worktree = await worktreePin(root);
  const id = batchId(worktree, task);
  const plan = await readSaved<Plan>(root, planPath(task), worktree);
  if (!plan) return blocked('CLOSEOUT_NOT_PREPARED');
  const existing = await readSaved<MaintenanceCloseoutBatch>(root, batchPath(id), worktree);
  const reviewed = existing?.reviewed ?? reviewedLocations(review);
  if (!reviewed) return blocked('CLOSEOUT_REVIEW_INVALID');
  let draft: MaintenanceCloseoutBatch | undefined;
  const authorization = await readMaintenanceAuthorization(root);
  if (!existing || existing.items.some(item => item.reason === 'source_reconciliation_incomplete')) {
    const development = await readDevelopmentCloseout(root, task);
    if (!development?.receipt) return blocked('CLOSEOUT_DEVELOPMENT_INCOMPLETE');
    if (development.context_digest !== plan.context_digest) return blocked('CLOSEOUT_TASK_BASELINE_MISMATCH');
    const isBusinessPath = await knowledgeChangeFilter(root);
    if (!development.receipt.changes.some(change => isBusinessPath(resolve(root, change.path)))) {
      return { status: 'quiet' as const, batch: null };
    }
    if (authorization.status === 'active') {
      const run = await fixedRun(root, plan.run_id).catch(() => undefined);
      if (!run || digest(run.task.source_vector) !== plan.source_pin) return blocked('CLOSEOUT_SOURCE_BASELINE_MISMATCH');
      draft = await makeBatch(root, plan, development.receipt, run, reviewed);
      if (!existing && !draft.items.length) {
        await writeJsonOnce(root, quietPath(id, development.receipt.digest), { id, receipt: development.receipt.digest });
        return { status: 'quiet' as const, batch: null };
      }
    } else if (!existing) return { status: 'needs_review' as const, code: 'CLOSEOUT_AUTHORIZATION_REQUIRED', batch: null };
  }
  return lockTask(root, task, async () => {
    const batch = await readSaved<MaintenanceCloseoutBatch>(root, batchPath(id), worktree) ?? draft!;
    if (draft && batch !== draft && digest(batch.reviewed) === digest(draft.reviewed)) batch.items = batch.items.map(item => {
      const recovered = draft.items.find(candidate => candidate.id === item.id);
      if (!recovered || item.reason !== 'source_reconciliation_incomplete') return item;
      return { ...recovered, ...(item.decision ? { decision: item.decision } : {}),
        ...(item.reservation_round ? { reservation_round: item.reservation_round } : {}) };
    });
    await dispatch(root, batch, plan);
    return finishView(root, batch);
  });
}

export async function decideMaintenanceCloseout(project: string, id: string, input: unknown) {
  if (!isBatchId(id) || !object(input) || !object(input.answers)) return blocked('CLOSEOUT_DECISIONS_INVALID');
  const answers = input.answers;
  const root = await canonicalProjectPath(project, '.');
  const worktree = await worktreePin(root);
  const first = await readSaved<MaintenanceCloseoutBatch>(root, batchPath(id), worktree);
  if (!first) return blocked('CLOSEOUT_BATCH_NOT_FOUND');
  return lockTask(root, first.task_id, async () => {
    const batch = (await readSaved<MaintenanceCloseoutBatch>(root, batchPath(id), worktree))!;
    const active = batch.items.filter(item => batch.question_item_ids?.includes(item.id));
    if (!active.length || Object.keys(answers).length !== active.length ||
        active.some(item => !decisions.some(value => value === answers[item.id]) || item.decision && item.decision !== answers[item.id])) {
      return blocked('CLOSEOUT_DECISIONS_INVALID');
    }
    if (active.some(item => !item.decision)) {
      for (const item of active) {
        item.decision = answers[item.id] as Decision;
        item.status = item.decision === 'deny' ? 'declined' : item.decision === 'defer' ? 'deferred' : 'blocked';
        if (item.decision === 'allow') item.reason = 'authorization_pending';
      }
      await saveBatch(root, batch);
    }
    const plan = (await readSaved<Plan>(root, planPath(first.task_id), worktree))!;
    await dispatch(root, batch, plan);
    return { status: 'completed' as const, batch, ...await delivery(root, batch, true) };
  });
}

async function closeoutNames(root: string) {
  return readdir(await canonicalProjectPath(root, directory)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

type Authorization = Awaited<ReturnType<typeof readMaintenanceAuthorization>>;

export function closeoutAccess(item: Item, model: string | undefined, current: Authorization) {
  const materials = item.request?.materials ?? sorted([...item.changes.map(change => change.path),
    ...Object.keys(item.evidence_pins), ...item.unresolved_paths]);
  if (current.status !== 'active' || !current.policy.actions.includes('read') || !model ||
      !current.policy.models.includes(model) || item.request && digest(item.request.authorization) !== digest(current.authorization) ||
      !materials.length || !current.policy.scopes.some(scope => scope.scope_id === item.scope_id &&
        materials.every(path => scope.materials.includes(path)))) return;
  return { authorization: current.authorization, materials, model, scope_id: item.scope_id, action: 'read' as const };
}

/** 仅读取正式收尾元数据。对账、派工和额度检查由显式收尾执行。 */
export async function* maintenanceCloseoutPending(root: string, worktree: string, hook?: 'SessionStart' | 'Stop',
  names?: string[]): AsyncGenerator<Pick<MaintenanceCloseoutBatch, 'id' | 'task_id' | 'receipt'>> {
  names ??= await closeoutNames(root);
  if (!names.length) return;
  const current = hook ? await readMaintenanceAuthorization(root) : undefined;
  if (current && (current.status !== 'active' || current.policy.mode !== 'closeout' ||
      !current.policy.actions.includes('read') || !current.policy.actions.includes('dispatch'))) return;
  const isBusinessPath = await knowledgeChangeFilter(root);
  const entries = new Set(names);
  for (const name of names) {
    if (!name.startsWith('plan-') || !name.endsWith('.json')) continue;
    const task = name.slice(5, -5);
    if (!validSubmissionId(task)) continue;
    const id = batchId(worktree, task);
    const hasBatch = entries.has(`${id}.json`);
    if (hasBatch && hook !== 'SessionStart') continue;
    const plan = await readSaved<Plan>(root, planPath(task), worktree);
    if (!plan || plan.task_id !== task || current?.status === 'active' && !current.policy.models.includes(plan.model)) continue;
    if (hasBatch && current?.status === 'active') {
      const batch = await readSaved<MaintenanceCloseoutBatch>(root, batchPath(id), worktree);
      if (!batch) continue;
      const { maintenancePresentationDisplayed, maintenanceRecoveryPending } = await import('./delivery.ts');
      if (await maintenancePresentationDisplayed(root, batch)) continue;
      for (const item of batch.items) {
        if (!['blocked', 'processing', 'awaiting_review'].includes(item.status) ||
            item.decision === 'deny' || item.decision === 'defer' || !closeoutAccess(item, plan.model, current)) continue;
        if (!await maintenanceRecoveryPending(root, batch, item)) continue;
        const latest = await readMaintenanceAuthorization(root);
        if (latest.status === 'active' && digest(latest.authorization) === digest(current.authorization) &&
            !await maintenancePresentationDisplayed(root, batch)) yield { id, task_id: task, receipt: batch.receipt };
        break;
      }
      continue;
    }
    const development = await readDevelopmentCloseout(root, task);
    if (development?.context_digest !== plan.context_digest || !development.receipt) continue;
    const receipt = development.receipt;
    if (entries.has(quietPath(id, receipt.digest).slice(directory.length + 1))) continue;
    const paths = receipt.changes.filter(change => isBusinessPath(resolve(root, change.path))).map(change => change.path);
    if (!paths.length || current?.status === 'active' && !plan.items.some(item => {
      const materials = paths.filter(path => item.paths.includes(path));
      return materials.length > 0 && current.policy.scopes.some(scope => scope.scope_id === item.scope_id &&
        materials.every(path => scope.materials.includes(path)));
    })) continue;
    yield { id, task_id: task, receipt: { attempt: receipt.attempt, checkpoint: receipt.checkpoint, digest: receipt.digest } };
  }
}

export async function readMaintenanceCloseout(project: string, id?: string) {
  const root = await canonicalProjectPath(project, '.');
  const worktree = await worktreePin(root);
  if (id !== undefined) {
    if (!isBatchId(id)) return blocked('CLOSEOUT_BATCH_INVALID');
    const batch = await readSaved<MaintenanceCloseoutBatch>(root, batchPath(id), worktree);
    if (batch) return { status: 'completed' as const, batch, ...await delivery(root, batch) };
    for await (const pending of maintenanceCloseoutPending(root, worktree)) {
      if (pending.id === id) return { status: 'recovery_pending' as const, pending };
    }
    return blocked('CLOSEOUT_BATCH_NOT_FOUND');
  }
  const names = await closeoutNames(root);
  const batches = await Promise.all(names.filter(name => name.endsWith('.json') && isBatchId(name.slice(0, -5))).sort()
    .map(name => readSaved<MaintenanceCloseoutBatch>(root, `${directory}/${name}`, worktree)));
  const recovery_pending = [];
  for await (const pending of maintenanceCloseoutPending(root, worktree, undefined, names)) recovery_pending.push(pending);
  return { status: 'completed' as const, batches: batches.filter(batch => batch !== undefined), recovery_pending };
}

export async function readMaintenanceCloseoutBatch(root: string, id: string) {
  if (isBatchId(id)) return readSaved<MaintenanceCloseoutBatch>(root, batchPath(id), await worktreePin(root));
}

export async function maintenanceCloseoutCommand(root: string, args: string[], confirmed: boolean,
  readInput: (name: 'maintenance-closeout' | 'maintenance-closeout-review' | 'maintenance-decisions', optional?: boolean) => Promise<unknown>) {
  const [action, id] = args;
  if (!confirmed && action === 'status' && args.length <= 2) return readMaintenanceCloseout(root, id);
  if (!confirmed && args.length === 2 && validSubmissionId(id)) {
    if (action === 'prepare') return prepareMaintenanceCloseout(root, id, await readInput('maintenance-closeout'));
    if (action === 'finish') return finishMaintenanceCloseout(root, id, await readInput('maintenance-closeout-review', true));
  }
  if (confirmed && action === 'decide' && args.length === 2 && isBatchId(id)) {
    return decideMaintenanceCloseout(root, id, await readInput('maintenance-decisions'));
  }
  if (confirmed && action === 'acknowledge' && args.length === 3 && isBatchId(id)) {
    const batch = await readMaintenanceCloseoutBatch(root, id);
    if (!batch) return blocked('CLOSEOUT_BATCH_NOT_FOUND');
    const plan = await readSaved<Plan>(root, planPath(batch.task_id), batch.worktree_id);
    const { acknowledgeMaintenancePresentation } = await import('./delivery.ts');
    return acknowledgeMaintenancePresentation(root, batch, plan?.model, args[2]);
  }
  return blocked('CLOSEOUT_ARGUMENT_INVALID');
}
