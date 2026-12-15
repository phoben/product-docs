import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Ajv } from 'ajv';
import { digest, knowledgeInstant, object, type KnowledgeRecord } from '../../schema/knowledge.ts';
import { digest as sourceIdentity } from '../../adapters/sources/selection.ts';
import { readInventory, type Clue, type Target } from '../inventory.ts';
import { inspectRun } from '../runs.ts';
import { canonicalPath } from '../paths.ts';
import { readSourceWatch } from '../sync/journal.ts';
import { reconcileStoppedWatch, slash } from '../sync/reconcile.ts';
import { projectKnowledge, traceProjection } from '../query/projection.ts';
import { activeAt, timeImpact } from '../query/semantic-impact.ts';
import { qualityCheckPin } from './quality.ts';
import { readOptional, worktreePin, writeJsonOnce } from './transaction.ts';
import type { ReviewedRecord } from './investigation-review.ts';
import type { RelationGraph } from '../../schema/reliability.ts';
import type { PublishedRevision } from './store.ts';
import type { MaintenancePublication } from '../maintenance/publication.ts';

type Pin = { revision: number; digest: string };
export type CoverageReview = {
  status: 'published'; scope: string; plan_id: string; run_id: string;
  inventory_scope: string; inventory: { candidates: Pin; expected: Pin; questions: Pin };
  inventory_digest: string; questions_digest: string; candidate_digest: string; answer_digest: string;
  records: ReviewedRecord[]; sources: Record<string, string>; source_vector: unknown[];
  quality: { receipt: string; check_set: { version: string; stage: string; digest: string } };
  applicable: string[]; verified: string[]; unresolved: { id: string; code: string }[];
  requires: Record<string, string>;
  graph?: RelationGraph;
  metrics: { questions: { passed: number; total: number; checks_passed: number; checks_total: number };
    modeled: { passed: number; total: number }; verified: { passed: number; total: number } };
  reviewed_at: string;
  source_checkpoint?: { generation: string; sequence: number };
  maintenance?: MaintenancePublication;
};
type ModelPin = { namespace: string; version: string; digest: string };
export type CoverageReport = CoverageReview & { models: { core: ModelPin; domains: ModelPin[]; workflow?: ModelPin } };
export type Coverage = {
  version: 1; worktree: string; checkout: string | null; reports: CoverageReport[];
};
type CoveragePacket = { knowledge_digest: string; body: Coverage };

const git = promisify(execFile);
let coverageValidator: Promise<import('ajv').ValidateFunction<CoveragePacket>> | undefined;
function validateCoveragePacket() {
  return coverageValidator ??= readFile(new URL('../../../schemas/knowledge/scope-coverage.schema.json', import.meta.url), 'utf8')
    .then(schema => new Ajv({ ownProperties: true, strictRequired: false }).compile<CoveragePacket>(JSON.parse(schema)));
}

export async function coverageCheckout(root: string) {
  for (let directory = resolve(root); ; directory = dirname(directory)) {
    try { await lstat(join(directory, '.git')); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (directory === dirname(directory)) return null;
    }
  }
  const pin = (args: string[]) => git('git', args, { cwd: root }).then(result => result.stdout.trim()).catch(error => {
    if (error.code === 1) return null;
    throw error;
  });
  const [branch, commit] = await Promise.all([
    pin(['symbolic-ref', '--quiet', 'HEAD']),
    pin(['rev-parse', '--verify', '--quiet', 'HEAD']),
  ]);
  return digest([branch, commit]);
}

const packetPath = (knowledge: string) => 'docs/knowledge/scope-reports/' + knowledge + '.json';
const sha256 = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export async function writeCoverage(root: string, knowledge: string, body: Coverage) {
  const path = packetPath(knowledge);
  const packet = { knowledge_digest: knowledge, body };
  if (!(await validateCoveragePacket())(packet)) throw new Error('暂存的覆盖报告不符合格式约定');
  if (!await writeJsonOnce(root, path, packet)) {
    const saved = await readOptional(root, path);
    if (!saved || digest(JSON.parse(saved)) !== digest(packet)) throw new Error('覆盖报告的暂存内容与固定修订不一致');
  }
}

// 只有通过正式知识修订引用的报告才生效。暂存成功但尚未切换的报告对读者不可见。
export async function readCoverage(root: string, revision: { raw: Record<string, unknown>; digest: string }) {
  const required = revision.raw.coverage_digest;
  if (required === undefined) return;
  if (!sha256(required) || !sha256(revision.digest)) throw new Error('覆盖报告引用摘要无效');
  const content = await readOptional(root, packetPath(revision.digest));
  const raw: unknown = content === undefined ? null : JSON.parse(content);
  const validate = await validateCoveragePacket();
  if (!validate(raw) || raw.knowledge_digest !== revision.digest || digest(raw.body) !== required) {
    throw new Error('覆盖报告缺失、版本未知或摘要不一致');
  }
  return raw.body;
}

export async function currentCoverage(root: string, revision: { raw: Record<string, unknown>; digest: string }) {
  const data = await readCoverage(root, revision);
  if (!data || data.worktree !== await worktreePin(root) || data.checkout !== await coverageCheckout(root)) return;
  return data;
}

export async function reviewWatch(root: string, since: number, refresh: boolean, strictReadOnly = false) {
  const read = () => readSourceWatch(root, new Set(), undefined, since, strictReadOnly);
  if (strictReadOnly) return read();
  const waitMs = 5500;
  async function settled(state: Awaited<ReturnType<typeof read>>) {
    const deadline = AbortSignal.timeout(waitMs);
    // 另一进程可能正在离线核对同一来源。等它提交检查点，期间只读日志。
    while (state.status === 'stopped' && state.compensation === 'pending' && !deadline.aborted) {
      await delay(50);
      state = await read();
    }
    return state;
  }
  const state = await read();
  if (!refresh) return settled(state);
  if (state.writer_active) return state;
  const deadline = AbortSignal.timeout(waitMs);
  // 两个离线查询或发布共用同一把对账锁。等在先的扫描释放锁，再取得可靠检查点。
  do {
    const result = await reconcileStoppedWatch(root);
    const latest = await read();
    if (latest.writer_active) return latest;
    if (result === 'complete') return settled(latest);
    if (result === 'failed' || deadline.aborted) return { ...latest, review: undefined };
    await delay(50);
  } while (true);
}

export function sourceCheckpoint(state: Awaited<ReturnType<typeof reviewWatch>>) {
  if (state.review && state.compensation === 'complete' && state.status !== 'degraded' && state.sequence === state.merged_sequence) {
    return { generation: state.review.generation, sequence: state.sequence };
  }
}

export async function assessCoverage(root: string, revision: PublishedRevision, at: number, strictReadOnly = false) {
  root = await canonicalPath(root);
  const coverage = await readCoverage(root, revision);
  if (!coverage?.reports.length) return;
  const reports = coverage.reports;
  const stale = new Map<string, string>();
  const invalidate = (code: string) => { for (const report of reports) stale.set(report.scope, code); };
  const sameWorktree = coverage.worktree === await worktreePin(root);
  if (!sameWorktree || coverage.checkout !== await coverageCheckout(root)) {
    invalidate('COVERAGE_WORKTREE_CHANGED');
    if (sameWorktree && !strictReadOnly) await reviewWatch(root, Number.MAX_SAFE_INTEGER, true);
    return { reports, stale };
  }
  const since = Math.min(...reports.map(report => report.source_checkpoint?.sequence ?? 0));
  const watch = await reviewWatch(root, since, true, strictReadOnly);
  const checkpoint = sourceCheckpoint(watch);
  const checkSet = await qualityCheckPin(root, 'delivery').catch(() => undefined);
  const graph = traceProjection(projectKnowledge(revision, []));
  const timed = new Map<number, Set<string>>();
  function timeAffected(reviewed: number) {
    let result = timed.get(reviewed);
    if (!result) {
      result = new Set(timeImpact(revision, reviewed, at, true).causes.flatMap(cause =>
        [cause, ...cause.scopes].flatMap(item => item.affected.map(record => record.id))));
      timed.set(reviewed, result);
    }
    return result;
  }
  const plans = new Map<string, ReturnType<typeof loadInputs>>();
  async function loadInputs(report: CoverageReport) {
    const [run, candidates, expected, questions, entry, write] = await Promise.all([
      inspectRun(root, report.run_id), ...(['candidates', 'expected', 'questions', 'entry', 'write'] as const)
        .map(kind => readInventory(root, kind, report.inventory_scope)),
    ] as const);
    if (run.content_status !== 'available' || digest(run.task.source_versions) !== digest(report.sources) ||
      candidates.digest !== report.inventory.candidates.digest || expected.digest !== report.inventory.expected.digest ||
      questions.digest !== report.inventory.questions.digest || !object(candidates.routes) ||
      !object(candidates.routes.entry) || candidates.routes.entry.digest !== entry.digest ||
      !object(candidates.routes.write) || candidates.routes.write.digest !== write.digest) return;
    return { run, clues: candidates.clues as Clue[], targets: expected.targets as Target[] };
  }
  function inputs(report: CoverageReport) {
    const key = digest([report.run_id, report.inventory_scope, report.inventory, report.sources]);
    let result = plans.get(key);
    if (!result) {
      result = loadInputs(report).catch(() => undefined);
      plans.set(key, result);
    }
    return result;
  }
  await Promise.all(reports.map(async report => {
    const pin = report.source_checkpoint;
    if (!checkpoint || !pin || checkpoint.generation !== pin.generation || checkpoint.sequence < pin.sequence) {
      stale.set(report.scope, 'COVERAGE_CHECKPOINT_UNAVAILABLE');
      return;
    }
    const driftMarker = '.product-docs/source-watch/drift-' + digest(report) + '.json';
    if (await readOptional(root, driftMarker) !== undefined) {
      stale.set(report.scope, 'COVERAGE_SOURCE_CHANGED');
      return;
    }
    const input = await inputs(report);
    if (!input) {
      stale.set(report.scope, 'COVERAGE_INPUT_CHANGED');
      return;
    }
    const ids = new Set(report.records.flatMap(record => [record.id, ...graph.walk(record.id, 'upstream').map(item => item.id)]));
    const reviewed = knowledgeInstant(report.reviewed_at);
    if (!Number.isFinite(reviewed) || reviewed > at || [...timeAffected(reviewed)].some(id => ids.has(id))) {
      stale.set(report.scope, 'COVERAGE_VALIDITY_CHANGED');
      return;
    }
    const targetScopes = new Map<string, string[]>();
    for (const other of reports.filter(item => item.plan_id === report.plan_id)) {
      for (const target of input.targets.filter(target => other.applicable.includes(target.key))) {
        targetScopes.set(target.clue_id, [...targetScopes.get(target.clue_id) ?? [], other.scope]);
      }
    }
    const affected = (source: string, path: string) => {
      if (path === '.') return true;
      const collections = (revision.raw.dependencies ?? []) as Array<{ kind: string; owner: { id: string };
        sources?: Record<string, string>; valid_time: { from: string; to: string | null } }>;
      if (collections.some(item => item.kind === 'collection' && ids.has(item.owner.id) && item.sources &&
        Object.hasOwn(item.sources, source) && (activeAt(item.valid_time, at) || activeAt(item.valid_time, reviewed)))) return true;
      const known = input.clues.filter(clue => clue.source_id === source && clue.path === path);
      if (known.some(clue => targetScopes.get(clue.into ?? clue.id)?.includes(report.scope))) return true;
      const sourceRoot = input.run.sources.find(item => item.source_id === source)?.root;
      const projectPath = sourceRoot && slash(relative(root, resolve(sourceRoot, path)));
      if ((revision.raw.records as KnowledgeRecord[]).some(record => ids.has(record.id) && record.kind === 'evidence' &&
        record.source_id === source && record.path === projectPath)) return true;
      // 只在完整路径已映射到其他已审核范围时保留本范围。
      return !known.length || known.some(clue => !targetScopes.has(clue.into ?? clue.id));
    };
    const sources = new Map(input.run.sources.filter(source => source.capture_mode !== 'git_object')
      .map(source => [sourceIdentity(source.root), source.source_id]));
    const changed = watch.review?.changes.some(item => item.sequence > pin.sequence &&
      (sources.has(item.source) ? affected(sources.get(item.source)!, item.path) : sources.size > 0));
    const drifted = input.run.source_drift?.some(item => item.coverage === 'source' ||
      item.changed_paths.some(path => affected(item.source_id, path)));
    if (changed || drifted) {
      stale.set(report.scope, 'COVERAGE_SOURCE_CHANGED');
      // 固定输入核对也可能早于监听合并发现漂移，保留这次发现供重启后的查询复查。
      if (!changed && !strictReadOnly) await writeJsonOnce(root, driftMarker, { code: 'COVERAGE_SOURCE_CHANGED' }).catch(() => undefined);
    } else if (report.quality.check_set.digest !== checkSet?.digest) stale.set(report.scope, 'COVERAGE_QUALITY_CHANGED');
  }));
  const finalWatch = sourceCheckpoint(await reviewWatch(root, since, false, strictReadOnly));
  if (digest(finalWatch ?? null) !== digest(checkpoint ?? null)) invalidate('COVERAGE_CHECKPOINT_UNAVAILABLE');
  if (coverage.checkout !== await coverageCheckout(root)) invalidate('COVERAGE_WORKTREE_CHANGED');
  const byScope = new Map(reports.map(report => [report.scope, report]));
  for (let changed = true; changed;) {
    changed = false;
    for (const report of reports) if (!stale.has(report.scope) && Object.entries(report.requires).some(([scope, sha]) =>
      stale.has(scope) || byScope.get(scope)?.quality.receipt !== sha)) {
      stale.set(report.scope, 'COVERAGE_DEPENDENCY_CHANGED');
      changed = true;
    }
  }
  return { reports, stale };
}

export function coverageStatus(revision: PublishedRevision, result: Awaited<ReturnType<typeof assessCoverage>>) {
  const coverage_reports = result?.reports.filter(report => !result.stale.has(report.scope)).map(({ maintenance: _binding, ...report }) => ({
    ...report, knowledge_digest: revision.digest, knowledge_revision: revision.raw.revision,
  })) ?? [];
  const coverage_pending = result?.reports.flatMap(report => {
    const code = result.stale.get(report.scope);
    return code ? [{ scope: report.scope, code }] : [];
  }) ?? [];
  return { coverage_reports, ...(coverage_pending.length ? { coverage_pending } : {}) };
}

export async function pinCoverageReview(root: string, base: string | null, review: Omit<CoverageReview, 'reviewed_at'>) {
  const key = digest({ base, review });
  const path = '.product-docs/knowledge-transactions/scope-' + key + '.review.json';
  const value = { key, reviewed_at: new Date().toISOString() };
  if (await writeJsonOnce(root, path, value)) return { ...review, reviewed_at: value.reviewed_at };
  const read = await readOptional(root, path);
  const pinned: unknown = read && JSON.parse(read);
  if (!object(pinned) || pinned.key !== key || typeof pinned.reviewed_at !== 'string' || !Number.isFinite(Date.parse(pinned.reviewed_at))) {
    throw new Error('覆盖报告的发布日志不可恢复');
  }
  return { ...review, reviewed_at: pinned.reviewed_at };
}
