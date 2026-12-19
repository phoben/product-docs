import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalProjectPath } from '../paths.ts';
import { documentationDirectory } from '../config.ts';
import { compareKnowledgeImpact } from '../query/semantic-impact.ts';
import { projectKnowledge, traceProjection } from '../query/projection.ts';
import { validatePackage } from '../../schema/index.ts';
import { withProjectDependencyLock } from '../../dependencies/project-lock.ts';
import { readSourceWatch } from '../sync/journal.ts';
import { reconcileStoppedWatch } from '../sync/reconcile.ts';
import { coreModel, digest, knowledgeInstant, object, parseWorkflowTrace, validateKnowledge, type Claim, type Diagnostic, type Domain, type KnowledgeRecord, type ProjectData } from '../../schema/knowledge.ts';
import { isWorkflowKind, workflowSchema } from '../../schema/workflow.ts';
import type { EvidenceTrace } from '../../schema/knowledge-evidence.ts';
import { traceOperation } from './trace.ts';
import { pendingReliability, readReliability } from './reliability.ts';
import { declarations, type ScopeProgress } from './declarations.ts';
import { prepareMarkdown, publishMarkdown, readDocuments, type DocumentPin } from './markdown.ts';
import { decide, readDecision, readJournal, validSubmissionId, worktreePin, writeJournal, writeJsonOnce } from './transaction.ts';
import { assessCoverage, coverageCheckout, coverageStatus, currentCoverage, writeCoverage, type Coverage, type CoverageReview } from './coverage.ts';
import { checkKnowledgeQuality } from './quality.ts';

const revisions = 'docs/knowledge/revisions';
const versionFile = (revision: number) => String(revision).padStart(16, '0') + '.json';
const core = { ...coreModel, digest: digest(coreModel) };
const workflow = { namespace: 'workflow', version: '1.0', digest: digest(workflowSchema) };

function blocked(code: string, target: string, location: string, message: string) {
  return rejected([{ code, target, location, message }]);
}

function rejected(diagnostics: Diagnostic[]) {
  return { status: 'blocked', diagnostics };
}

async function listRevisions(root: string) {
  try {
    const dir = await canonicalProjectPath(root, revisions);
    return (await readdir(dir)).filter(name => /^\d{16}\.json$/.test(name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function pins(data: ProjectData) {
  return {
    core,
    ...(data.records.some(record => object(record) && isWorkflowKind(record.kind)) ? { workflow } : {}),
    domains: (data.domains as Domain[]).map(model => ({ namespace: model.namespace, version: model.version, digest: digest(model) })),
  };
}

async function readRevision(root: string, file: string) {
  const location = revisions + '/' + file;
  let raw: unknown;
  try { raw = JSON.parse(await readFile(await canonicalProjectPath(root, location), 'utf8')); }
  catch { return { failure: blocked('INVALID_REVISION', file, location, '无法读取当前知识修订') }; }
  if (!object(raw) || raw.schema_version !== '2.0') return { failure: blocked('UNKNOWN_VERSION', file, location, '知识格式版本不受支持') };
  const { digest: saved, ...body } = raw;
  if (typeof saved !== 'string' || digest(body) !== saved || body.revision !== Number(file.slice(0, -5))) {
    return { failure: blocked('DIGEST_MISMATCH', file, location, '知识修订与固定摘要或编号不一致') };
  }
  return { raw, digest: saved, location };
}

async function readLegacy(root: string, identity?: string) {
  const directory = await documentationDirectory(root);
  const path = await canonicalProjectPath(root, join(directory, 'manifest.json'));
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return blocked('KNOWLEDGE_NOT_FOUND', 'project', 'manifest.json', '项目尚无知识修订或旧版资料');
    if (error instanceof SyntaxError) return blocked('INVALID_REVISION', 'project', 'manifest.json', '旧版资料清单不是有效 JSON');
    throw error;
  }
  if (!object(manifest) || manifest.schema_version !== '1.0') {
    return blocked('UNKNOWN_VERSION', 'project', 'manifest.json', '资料格式版本不受支持');
  }
  const validation = await validatePackage(directory);
  if (!validation.valid) return { status: 'blocked', schema_version: '1.0', diagnostics: validation.diagnostics };
  const summary = { status: 'completed', schema_version: '1.0', manifest, reliability: pendingReliability() };
  if (!identity) return { ...summary, records: [...validation.entities.values()].map(entry => entry.value) };
  const record = validation.entities.get(identity)?.value;
  return record ? { ...summary, record } : blocked('OBJECT_NOT_FOUND', identity, '/records', '在旧版资料中未找到该编号');
}

export async function readKnowledge(root: string, identity?: string, options?: { trace: unknown }) {
  const file = (await listRevisions(root)).at(-1);
  if (!file) {
    if (options) return blocked('WORKFLOW_NOT_FOUND', identity ?? 'project', '/records', '项目尚无已采纳的流程资料');
    return readLegacy(root, identity);
  }
  const revision = await readRevision(root, file);
  if (revision.failure) return revision.failure;
  const data = revision.raw;
  let coverage: Awaited<ReturnType<typeof assessCoverage>>;
  if (data.coverage_digest) {
    try { coverage = await assessCoverage(root, revision, Date.now()); }
    catch { return blocked('COVERAGE_REPORT_MISMATCH', file, revision.location, '有效修订的覆盖报告缺失或摘要不一致'); }
  }
  const validation = await validateKnowledge(root, data);
  const trace = identity ? validation.evidenceTraces.get(identity) : undefined;
  const diagnostics = trace && identity
    ? validation.diagnostics.filter(item => !item.affected_claims || item.affected_claims.includes(identity))
    : validation.diagnostics;
  if (diagnostics.length) {
    return trace ? { ...rejected(diagnostics), revision: data.revision, digest: revision.digest, evidence_trace: trace } : rejected(diagnostics);
  }
  if (!object(data.models) || digest(data.models) !== digest(pins(data as unknown as ProjectData))) {
    return blocked('MODEL_PIN_MISMATCH', file, revision.location, '通用或领域定义与该修订的版本摘要不符');
  }
  let documents;
  if (Array.isArray(data.documents)) {
    try { documents = await readDocuments(root, data.documents as DocumentPin[]); }
    catch {
      return blocked('MARKDOWN_MISMATCH', file, revision.location, '已发布 Markdown 缺失或与知识修订不一致');
    }
  }
  const summary = {
    ...receipt(data, revision.digest),
    ...(Array.isArray(data.scopes) ? { dependencies: data.dependencies, scopes: data.scopes } : {}),
  };
  if (identity && coverage?.stale.size) {
    const graph = traceProjection(projectKnowledge(revision, []));
    const related = new Set([identity, ...graph.walk(identity, 'upstream').map(item => item.id)]);
    if (coverage.reports.some(report => coverage.stale.has(report.scope) && report.records.some(item => related.has(item.id)))) {
      return blocked('RECONCILE_REQUIRED', identity, revision.location, '相关范围待复核，请确认现行来源后重新审核');
    }
  }
  if (options) {
    const workflow = validation.workflow.workflow(identity ?? '');
    if (!workflow || workflow.lifecycle !== 'active') {
      return blocked('WORKFLOW_NOT_FOUND', identity ?? 'project', '/records', '未找到可追踪的有效流程');
    }
    const parsed = parseWorkflowTrace(options.trace, workflow.id);
    if (parsed.diagnostics) return rejected(parsed.diagnostics);
    return { ...summary, trace: traceOperation(validation.workflow, workflow, parsed.request) };
  }
  const reliability = await readReliability(root, file, {
    baseline: { project_id: data.project_id as string, revision: data.revision as number, digest: revision.digest },
    domainModels: (data.models as ReturnType<typeof pins>).domains,
    records: validation.records,
    claims: validation.claims,
    evidence: validation.evidence,
    diagnostics: validation.diagnostics,
  });
  if (reliability.failure) return reliability.failure;
  if (!identity) {
    return { ...summary, reliability: reliability.reliability, inventory: data.inventory, records: data.records, ...(documents ? { documents } : {}),
      ...(coverage ? coverageStatus(revision, coverage) : {}) };
  }
  const record = validation.records.get(identity);
  if (!record) return blocked('OBJECT_NOT_FOUND', identity, '/records', '在当前知识修订中未找到该编号');
  const claim = validation.claims.get(identity);
  return {
    ...summary, reliability: reliability.reliability, record, normalized: validation.normalized.get(identity),
    evidence: claim?.evidence_ids.map(id => validation.evidence.get(id)),
    operation: validation.workflow.history(identity),
    workflow: validation.workflow.graph(identity),
    evidence_trace: trace,
  };
}

const failed = (...args: Parameters<typeof blocked>) => ({ failure: blocked(...args) });

export type ReplayRequest = { valid_at: string; known_at: string; conditions?: unknown };
export type PublishedRevision = { raw: Record<string, unknown>; digest: string; location: string };

export function validateReplayRequest(id: string, request: ReplayRequest) {
  const validAt = knowledgeInstant(request.valid_at);
  const knownAt = knowledgeInstant(request.known_at);
  if (!Number.isFinite(validAt)) return blocked('INVALID_TIME', id, '/valid_at', '业务时点须是带时区的有效时间');
  if (!Number.isFinite(knownAt)) return blocked('INVALID_TIME', id, '/known_at', '知识记录时点须是带时区的有效时间');
  const { conditions } = request;
  if (conditions !== undefined && (!object(conditions) || Object.values(conditions).some(value => typeof value !== 'string' || !value.trim()))) {
    return blocked('INVALID_REPLAY_CONDITIONS', id, '/conditions', '回放条件须为限定项名称及取值组成的对象');
  }
}

export async function queryRevisions(root: string, history: boolean, checkBudget?: () => void) {
  const files = await listRevisions(root);
  if (!files.length) return { failure: blocked('KNOWLEDGE_NOT_FOUND', 'project', revisions, '项目尚无已采纳的知识修订') };
  const snapshots: PublishedRevision[] = [];
  for (const [index, file] of (history ? files : files.slice(-1)).entries()) {
    checkBudget?.();
    const snapshot = await readRevision(root, file);
    if (snapshot.failure) return { failure: snapshot.failure };
    if (history && (file !== versionFile(index + 1) || snapshot.raw.previous_digest !== (snapshots.at(-1)?.digest ?? null))) {
      return { failure: blocked('HISTORY_GAP', 'project', revisions + '/' + versionFile(index + 1), '已采纳知识修订缺失或历史摘要链不一致') };
    }
    snapshots.push(snapshot);
  }
  return { snapshots };
}

export async function inspectQueryRevision(root: string, snapshot: PublishedRevision) {
  const validation = await validateKnowledge(root, snapshot.raw, { verifyEvidenceFiles: false });
  if (validation.diagnostics.length) return { failure: rejected(validation.diagnostics) };
  if (!object(snapshot.raw.models) || digest(snapshot.raw.models) !== digest(pins(snapshot.raw as unknown as ProjectData))) {
    return { failure: blocked('MODEL_PIN_MISMATCH', String(snapshot.raw.revision), snapshot.location, '已采纳修订的模型与版本摘要不符') };
  }
  try {
    return { documents: Array.isArray(snapshot.raw.documents) ? await readDocuments(root, snapshot.raw.documents as DocumentPin[]) : [] };
  } catch {
    return { failure: blocked('MARKDOWN_MISMATCH', String(snapshot.raw.revision), snapshot.location, '已采纳 Markdown 缺失或与修订摘要不符') };
  }
}

export async function readQueryChecks(root: string, snapshot: PublishedRevision) {
  // 原件的新鲜度在本轮查询中逐项核对，独立清单仍保留缺失原件所对应的分母。
  const validation = await validateKnowledge(root, snapshot.raw, { verifyEvidenceFiles: false });
  const { project_id, revision } = snapshot.raw as { project_id: string; revision: number };
  const checked = await readReliability(root, versionFile(revision), {
    baseline: { project_id, revision, digest: snapshot.digest },
    domainModels: pins(snapshot.raw as unknown as ProjectData).domains,
    records: validation.records, claims: validation.claims, evidence: validation.evidence, diagnostics: validation.diagnostics,
  });
  const report = checked.reliability;
  if (report && 'checks' in report) return {
    report, scopeReports: checked.scopeReports, records: validation.records,
    rules: [...validation.claims.values()].filter(rule => rule.lifecycle === 'active'),
  };
}

export async function replayKnowledge(root: string, id: string, request: ReplayRequest, options?: {
  snapshots: PublishedRevision[];
  projectTrace?: (snapshot: PublishedRevision, trace: EvidenceTrace) => EvidenceTrace | undefined;
  atomic?: {
    matches: (claim: Claim, snapshot: PublishedRevision) => boolean;
    validate: (snapshot: PublishedRevision) => ReturnType<typeof validateKnowledge>;
  };
}) {
  const invalid = validateReplayRequest(id, request);
  if (invalid) return invalid;
  const validAt = knowledgeInstant(request.valid_at);
  const knownAt = knowledgeInstant(request.known_at);
  const { conditions } = request;
  const query = { id, ...request };
  const unknown = (reason: string, location?: string) => ({ status: 'completed', answer: 'unknown' as const, query, reason, ...(location ? { location } : {}) });
  let snapshots = options?.snapshots;
  if (!snapshots) {
    const history = await queryRevisions(root, true);
    if (history.failure) {
      const issue = history.failure.diagnostics[0];
      return issue.code === 'KNOWLEDGE_NOT_FOUND' ? unknown('no_record_at_time') : unknown('history_gap', issue.location);
    }
    snapshots = history.snapshots;
  }
  let previousClaim: Claim | undefined;
  let selected: { claim: Claim; snapshot: PublishedRevision; to: string | null } | undefined;
  for (const snapshot of snapshots) {
    const claim = (snapshot.raw.records as Claim[]).find(item => item.id === id && item.kind === 'claim');
    // 同一结论修订沿用首次采纳时的快照和依据。
    if (!claim || claim.revision === previousClaim?.revision) continue;
    const begin = knowledgeInstant(claim.record_time.from);
    if (previousClaim && begin <= knowledgeInstant(previousClaim.record_time.from) && begin <= knownAt) {
      if (!options?.atomic || options.atomic.matches(claim, snapshot) ||
          selected && options.atomic.matches(selected.claim, selected.snapshot)) return unknown('record_time_conflict', snapshot.location);
    }
    previousClaim = claim;
    if (begin <= knownAt) {
      selected = { claim, snapshot, to: claim.record_time.to };
    } else if (!options?.atomic && selected && (selected.to === null || knowledgeInstant(selected.to) > begin)) {
      selected.to = claim.record_time.from;
    }
  }
  if (!selected || selected.to !== null && knownAt >= knowledgeInstant(selected.to)) return unknown('no_record_at_time');
  const { claim, snapshot, to } = selected;
  if (claim.lifecycle !== 'active' || (options?.atomic
    ? !options.atomic.matches(claim, snapshot)
    : object(conditions) && !matchesScope(claim.conditions, conditions))) return unknown('no_applicable_record');
  if (claim.atomic_rule && !options?.atomic) return unknown('phase_replay_required');
  const pinned = { ...receipt(snapshot.raw, snapshot.digest), location: snapshot.location,
    record: { ...claim, record_time: { ...claim.record_time, to } } };
  const effective = claim.valid_time;
  if ('state' in effective) return options?.atomic
    ? { ...unknown('valid_time_unknown'), ...pinned }
    : unknown('valid_time_unknown', snapshot.location);
  if (validAt < knowledgeInstant(effective.from) || effective.to !== null && validAt >= knowledgeInstant(effective.to)) {
    return unknown('no_applicable_record');
  }
  if (!object(snapshot.raw.models) || digest(snapshot.raw.models) !== digest(pins(snapshot.raw as unknown as ProjectData))) {
    return unknown('history_gap', snapshot.location);
  }
  // 阶段规则按所选快照校验依据字节。原编号回放兼容既有的历史依据链查询。
  const validation = await (options?.atomic?.validate(snapshot) ?? validateKnowledge(root, snapshot.raw, { verifyEvidenceFiles: false }));
  const issues = validation.diagnostics.filter(item => !item.affected_claims || item.affected_claims.includes(id));
  const unavailable = unknown('historical_evidence_unavailable', snapshot.location);
  if (issues.length) return options?.atomic ? { ...unavailable, ...pinned, diagnostics: issues } : { ...unavailable, diagnostics: issues };
  const originalTrace = validation.evidenceTraces.get(id);
  const trace = originalTrace && options?.projectTrace ? options.projectTrace(snapshot, originalTrace) : originalTrace;
  if (!trace || trace.links.some(link => link.materials.some(source => knowledgeInstant(source.collected_at) > knownAt))) {
    return options?.atomic ? { ...unavailable, ...pinned } : unavailable;
  }
  if (!trace.links.some(link => link.relation === 'supports' && link.perspective === claim.perspective)) {
    return options?.atomic ? { ...unavailable, ...pinned, evidence_trace: trace } : unavailable;
  }
  return {
    ...pinned, answer: 'known' as const, query, evidence_trace: trace,
  };
}

function matchesScope(scope: Record<string, unknown>, requested: Record<string, unknown>) {
  return Object.entries(requested).every(([key, value]) => Object.hasOwn(scope, key) &&
    (scope[key] === value || object(scope[key]) && scope[key].mode === 'any')) &&
    Object.entries(scope).every(([key, value]) => typeof value !== 'string' || Object.hasOwn(requested, key));
}

async function prepareKnowledge(root: string, candidate: unknown, submissionId?: string, scoped = false) {
  if (!object(candidate) || candidate.schema_version !== '2.0') return failed('UNKNOWN_VERSION', 'project', '/schema_version', '请提供 2.0 知识候选');
  const files = await listRevisions(root);
  const latest = files.at(-1);
  const previous = latest ? await readRevision(root, latest) : undefined;
  if (previous?.failure) return { failure: previous.failure };
  if (!scoped && (previous?.raw.coverage_digest || await (await import('./investigation.ts')).requiresScopedPublication(root))) {
    return failed('SCOPE_REVIEW_REQUIRED', 'project', '/', '当前项目启用了独立范围审核，请用 knowledge publish-scope 发布知识');
  }
  if (candidate.base_digest !== (previous?.digest ?? null)) return failed('BASE_CHANGED', 'project', '/base_digest', '候选基于其他修订，请读取当前摘要后重新核对');
  if (!scoped && !submissionId && (previous?.raw.submission || ['submission_id', 'dependencies', 'scopes', 'documents'].some(key => Object.hasOwn(candidate, key)))) {
    return failed('REVIEW_REQUIRED', 'project', '/', '有依赖、范围或人工稿的项目须先用 knowledge submit 提交评审');
  }
  const validation = await validateKnowledge(root, candidate);
  if (validation.diagnostics.length) return { failure: rejected(validation.diagnostics) };
  const { schema_version, project_id, domains, inventory, records } = candidate as unknown as ProjectData;
  const project = { schema_version, project_id, domains, inventory, records };
  if (previous && previous.raw.project_id !== project_id) {
    return failed('IDENTITY_CHANGED', project_id, '/project_id', '项目编号不能在后续修订中更改');
  }
  if (previous) {
    const prior = previous.raw as unknown as ProjectData;
    const keys = new Map(inventory.map(item => [item.key, item.id]));
    const next = new Map(inventory.map(item => [item.id, item.key]));
    for (const item of prior.inventory) {
      if (keys.get(item.key) !== item.id || next.get(item.id) !== item.key) {
        return failed('IDENTITY_CHANGED', item.key, '/inventory', '保留已登记的规则编号和业务键，停用时更新生命周期');
      }
    }
    for (const record of prior.records) {
      if (!object(record) || typeof record.id !== 'string' || typeof record.revision !== 'number') continue;
      const updated = validation.records.get(record.id);
      if (!updated || updated.revision < record.revision || (updated.revision === record.revision && digest(updated) !== digest(record))) {
        return failed('RECORD_REVISION_CONFLICT', record.id, '/records', '应保留已有对象，内容变化时需提高其修订编号');
      }
    }
  }
  const models = pins(project);
  const requested = new Map(models.domains.map(model => [model.namespace + '@' + model.version, model]));
  for (const file of files) {
    const history = file === latest ? previous! : await readRevision(root, file);
    if (history.failure) return { failure: history.failure };
    for (const model of (history.raw.models as typeof models).domains) {
      const current = requested.get(model.namespace + '@' + model.version);
      if (current && model.digest !== current.digest) {
        return failed('MODEL_REDEFINED', model.namespace, '/domains', '此领域版本已有固定定义，变更定义须升版');
      }
    }
  }
  const revision = latest ? Number(latest.slice(0, -5)) + 1 : 1;
  if (!Number.isSafeInteger(revision)) return failed('INVALID_REVISION', 'project', '/revision', '修订编号超出支持范围');
  const body = { ...project, revision, previous_digest: previous?.digest ?? null, models };
  if (!submissionId) return { body };
  const meta = declarations(candidate, validation.records, (previous?.raw.scopes ?? []) as ScopeProgress[],
    [models.core, ...models.domains, ...(models.workflow ? [models.workflow] : [])], revision);
  const markdown = await prepareMarkdown(root, candidate.documents, (previous?.raw.documents ?? []) as DocumentPin[]);
  if (!meta.data || meta.diagnostics.length || markdown.diagnostics.length) {
    return { failure: rejected([...meta.diagnostics, ...markdown.diagnostics]) };
  }
  const changes = { ...meta.data };
  const published = { ...body, ...changes, documents: markdown.pins, submission: { id: submissionId, request_digest: digest(candidate) } };
  return {
    body: published,
    conflicts: markdown.reviewed.some(item => item.conflicts.length),
    blobs: markdown.blobs,
    diff: {
      records: recordDiff(previous?.raw.records, validation.records),
      models: modelDiff(previous?.raw.models, models),
      previous_dependencies: previous?.raw.dependencies ?? [],
      previous_scopes: previous?.raw.scopes ?? [],
      ...changes,
      ...(previous ? { impact: compareKnowledgeImpact(previous, { raw: published, digest: digest(published), location: '' }) } : {}),
      documents: markdown.reviewed,
    },
  };
}

function recordDiff(old: unknown, next: Map<string, unknown>) {
  const previous = new Map((Array.isArray(old) ? old : []).map(record => [record.id, record]));
  return [...next].flatMap(([id, after]) => {
    const before = previous.get(id) ?? null;
    return digest(before) === digest(after) ? [] : [{ id, before, after }];
  });
}

function modelDiff(before: unknown, after: unknown) {
  return digest(before ?? null) === digest(after) ? null : { before: before ?? null, after };
}

function receipt(body: Record<string, unknown>, sha256: string) {
  const { schema_version, project_id, revision, models, submission } = body;
  return { status: 'completed', schema_version, project_id, revision, digest: sha256, models,
    ...(object(submission) ? { submission_id: submission.id } : {}) };
}

async function checkedSourceSequence(root: string, refresh: boolean) {
  const read = () => readSourceWatch(root, new Set());
  let state = await read();
  if (refresh && state.status !== 'not_started' && !state.writer_active) {
    await reconcileStoppedWatch(root);
    state = await read();
  }
  if (state.status === 'not_started') return { sequence: null };
  if (state.compensation !== 'complete' || state.status === 'degraded') {
    return { failure: blocked('SOURCE_SEQUENCE_UNAVAILABLE', 'project', '/source_sequence', '来源变化日志待恢复，请核对当前待办后再提交') };
  }
  return { sequence: state.sequence };
}

function sequenceChanged() {
  return blocked('SOURCE_SEQUENCE_CHANGED', 'project', '/source_sequence', '来源已再次保存，请重新定位影响和待办，再使用新候选提交');
}

async function publishRevision(root: string, body: Record<string, unknown> & { revision: number }, blobs?: Map<string, string>,
  review?: { id: string; sequence: number | null }, scoped?: { coverage: Coverage; verify: () => Promise<void> }) {
  const migrationDirectory = await canonicalProjectPath(root, '.product-docs/migrations');
  const migrationEntries = () => readdir(migrationDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const sha256 = digest(body);
  const file = versionFile(body.revision);
  async function publish() {
    if (blobs) await publishMarkdown(root, blobs);
    if (review) {
      const current = await checkedSourceSequence(root, false);
      if (current.failure) return current.failure;
      if (current.sequence !== review.sequence) return sequenceChanged();
      if (await decide(root, review.id, 'publish') !== 'publish') {
        return blocked('SUBMISSION_DISCARDED', review.id, '/submission_id', '候选已撤销，请创建新候选');
      }
    }
    if (scoped) await writeCoverage(root, sha256, scoped.coverage);
    if (await writeJsonOnce(root, revisions + '/' + file, { ...body, digest: sha256 }, scoped?.verify)) return receipt(body, sha256);
    const current = await readRevision(root, file);
    if (current.failure) return current.failure;
    if (body.submission && current.digest === sha256) return receipt(current.raw, current.digest);
    return blocked('BASE_CHANGED', 'project', '/base_digest', '其他写者已提交此修订，请读回核对');
  }
  const related = (names: string[]) => names.some(name => name === 'write.lock' || /^migration_[0-9a-f]{64}$/.test(name));
  if (!related(await migrationEntries())) return publish();
  return withProjectDependencyLock(root, async () => {
    const latest = (await listRevisions(root)).at(-1);
    if (!latest) return blocked('MIGRATION_WRITE_PAUSED', 'project', revisions, '迁移尚未发布或已回退，请先核对有效版本');
    const current = await readRevision(root, latest);
    if (current.failure) return current.failure;
    if (body.submission && current.digest === sha256) return receipt(current.raw, current.digest);
    if (current.digest !== body.previous_digest || Number(latest.slice(0, -5)) + 1 !== body.revision) {
      return blocked('BASE_CHANGED', 'project', '/base_digest', '有效修订已变化，请重新读取并核对后再发布');
    }
    return publish();
  });
}

export async function publishReviewedScope(root: string, base: PublishedRevision | undefined, candidate: ProjectData,
  review: CoverageReview, verify: () => Promise<void>) {
  const keyed = (values: unknown, field: string) => new Map(
    (Array.isArray(values) ? values : []).filter(object).map(value => [value[field], value]));
  const merged = (previous: unknown, next: unknown, field: string) =>
    [...new Map([...keyed(previous, field), ...keyed(next, field)]).values()];
  const mergedCandidate = { schema_version: candidate.schema_version, project_id: candidate.project_id, base_digest: base?.digest ?? null,
    records: merged(base?.raw.records, candidate.records, 'id'), domains: merged(base?.raw.domains, candidate.domains, 'namespace'),
    inventory: merged(base?.raw.inventory, candidate.inventory, 'key') };
  const prepared = await prepareKnowledge(root, mergedCandidate, undefined, true);
  if ('failure' in prepared) return prepared.failure;
  const quality = await checkKnowledgeQuality(root, mergedCandidate, 'delivery', { sources: review.sources });
  if (quality.status !== 'passed' || quality.check_set.digest !== review.quality.check_set.digest) {
    return blocked('MERGED_SCOPE_QUALITY_FAILED', review.scope, '/', '合并后的知识未通过同版本检查，请核对对象、模型及依赖');
  }
  const { body } = prepared;
  const prior = base ? await currentCoverage(root, base) : undefined;
  const records = keyed(body.records, 'id');
  const candidateModels = pins(candidate);
  const currentModels = [body.models.core, ...body.models.domains, ...(body.models.workflow ? [body.models.workflow] : [])];
  const stillCovered = (prior?.reports ?? []).filter(report =>
    report.scope !== review.scope && report.plan_id === review.plan_id && report.quality.check_set.digest === review.quality.check_set.digest &&
    [report.models.core, ...report.models.domains, ...(report.models.workflow ? [report.models.workflow] : [])].every(model =>
      currentModels.some(current => current.namespace === model.namespace && current.digest === model.digest)) &&
    report.records.every(record => records.has(record.id) && digest(records.get(record.id)) === record.digest));
  const kept = stillCovered.filter(report => Object.entries(report.requires).every(([scope, sha]) =>
    (scope === review.scope ? review.quality.receipt === sha : stillCovered.some(item => item.scope === scope && item.quality.receipt === sha))));
  const coverage_report = { ...review, models: candidateModels };
  const coverage: Coverage = { version: 1, worktree: await worktreePin(root), checkout: await coverageCheckout(root),
    reports: [...kept, coverage_report] };
  const reader = candidate as ProjectData & Record<string, unknown>;
  const attaching = ['documents', 'scopes', 'dependencies'].some(key => Object.hasOwn(reader, key));
  let dependencies: unknown = base?.raw.dependencies ?? [];
  let scopes: unknown = base?.raw.scopes ?? [];
  let documents: unknown = base?.raw.documents;
  let blobs: Map<string, string> | undefined;
  if (attaching) {
    const requested = Array.isArray(reader.scopes) ? reader.scopes : [];
    if (!requested.some(scope => object(scope) && scope.id === review.scope)) {
      return blocked('SCOPE_DECLARATION_REQUIRED', review.scope, '/scopes', '发布读者正文或范围声明时须绑定当前审核范围');
    }
    const priorScopeIds = new Set((Array.isArray(base?.raw.scopes) ? base.raw.scopes : []).flatMap(scope =>
      object(scope) && typeof scope.id === 'string' ? [scope.id] : []));
    if (requested.some(scope => object(scope) && typeof scope.id === 'string' && scope.id !== review.scope && !priorScopeIds.has(scope.id))) {
      return blocked('SCOPE_DECLARATION_MISMATCH', review.scope, '/scopes', '范围声明只能绑定当前审核范围或沿用已发布范围');
    }
    const publishedRecords = new Map<string, KnowledgeRecord>();
    for (const record of Array.isArray(body.records) ? body.records : []) {
      if (object(record) && typeof record.id === 'string') publishedRecords.set(record.id, record as unknown as KnowledgeRecord);
    }
    const meta = declarations(reader, publishedRecords, (base?.raw.scopes ?? []) as ScopeProgress[], currentModels, body.revision);
    const markdown = await prepareMarkdown(root, reader.documents, (Array.isArray(base?.raw.documents) ? base.raw.documents : []) as DocumentPin[]);
    if (!meta.data || meta.diagnostics.length || markdown.diagnostics.length) {
      return rejected([...meta.diagnostics, ...markdown.diagnostics]);
    }
    if (markdown.reviewed.some(item => item.conflicts.length)) {
      return blocked('MERGE_CONFLICT', review.scope, '/documents', '冲突已保留，请处理人工稿与建议后重新提交范围候选');
    }
    ({ dependencies, scopes } = meta.data);
    documents = markdown.pins;
    blobs = markdown.blobs;
  } else if (Array.isArray(documents)) {
    await readDocuments(root, documents as DocumentPin[]);
  }
  const result = await publishRevision(root, { ...body, coverage_digest: digest(coverage), dependencies, scopes,
    ...(Array.isArray(documents) ? { documents } : {}) }, blobs, undefined, { coverage, verify });
  return 'digest' in result ? { ...result, coverage_report } : result;
}

export async function saveKnowledge(root: string, candidate: unknown) {
  const prepared = await prepareKnowledge(root, candidate);
  if ('failure' in prepared) return prepared.failure;
  return publishRevision(root, prepared.body);
}

async function committedReceipt(root: string, revision: number, sha256: string) {
  const file = versionFile(revision);
  if (!(await listRevisions(root)).includes(file)) return;
  const published = await readRevision(root, file);
  if (published.failure) return published.failure;
  if (published.digest === sha256) return receipt(published.raw, published.digest);
}

async function findPublishedSubmission(root: string, id: string, requestDigest?: string) {
  for (const file of (await listRevisions(root)).reverse()) {
    const published = await readRevision(root, file);
    if (published.failure) return published.failure;
    const submission = published.raw.submission;
    if (!object(submission) || submission.id !== id) continue;
    if (requestDigest !== undefined && submission.request_digest !== requestDigest) {
      return blocked('SUBMISSION_REUSED', id, '/submission_id', '此编号已用于另一份候选');
    }
    return receipt(published.raw, published.digest);
  }
}

async function existingSubmission(root: string, id: string, candidate: Record<string, unknown>, existing: NonNullable<Awaited<ReturnType<typeof readJournal>>>) {
  if (digest(existing.request) !== digest(candidate)) return blocked('SUBMISSION_REUSED', id, '/submission_id', '此编号已用于另一份候选');
  return await committedReceipt(root, existing.revision, existing.revision_digest) ??
    (await readDecision(root, id) === 'discard' ? { status: 'discarded', submission_id: id } : existing.review);
}

export async function submitKnowledge(root: string, candidate: unknown) {
  if (!object(candidate) || !validSubmissionId(candidate.submission_id)) {
    return blocked('INVALID_SUBMISSION', 'project', '/submission_id', '请指定唯一候选编号，只使用小写字母、数字和连字符');
  }
  const id = candidate.submission_id;
  const existing = await readJournal(root, id);
  if (existing) return existingSubmission(root, id, candidate, existing);
  const published = await findPublishedSubmission(root, id, digest(candidate));
  if (published) return published;
  const source = await checkedSourceSequence(root, true);
  if (source.failure) return source.failure;
  if (candidate.source_sequence !== undefined) {
    if (typeof candidate.source_sequence !== 'number' || !Number.isSafeInteger(candidate.source_sequence) || candidate.source_sequence < 0) {
      return blocked('INVALID_SOURCE_SEQUENCE', 'project', '/source_sequence', '请使用查询或监听返回的非负来源序号');
    }
    if (candidate.source_sequence !== source.sequence) return sequenceChanged();
  }
  const prepared = await prepareKnowledge(root, candidate, id);
  if ('failure' in prepared) {
    const concurrent = await readJournal(root, id);
    return concurrent ? existingSubmission(root, id, candidate, concurrent) : prepared.failure;
  }
  const sha256 = digest(prepared.body);
  const review = { status: prepared.conflicts ? 'conflict' : 'prepared', submission_id: id, base_digest: candidate.base_digest,
    ...(source.sequence === null ? {} : { source_sequence: source.sequence }),
    digest: sha256, diff: prepared.diff };
  const recorded = await writeJournal(root, id, {
    version: 1, worktree: await worktreePin(root), request: candidate, revision: prepared.body.revision, revision_digest: sha256, review,
    source_sequence: source.sequence,
  });
  if (recorded) return review;
  const concurrent = await readJournal(root, id);
  if (!concurrent) throw new Error('候选日志在写入期间被移除');
  return existingSubmission(root, id, candidate, concurrent);
}

export async function recoverKnowledge(root: string, id: string, action: 'publish' | 'discard') {
  if (!validSubmissionId(id)) return blocked('INVALID_SUBMISSION', 'project', '/submission_id', '候选编号不合法');
  const journal = await readJournal(root, id);
  if (!journal) return await findPublishedSubmission(root, id) ??
    blocked('SUBMISSION_NOT_FOUND', id, '/submission_id', '本工作树未找到候选日志');
  const published = await committedReceipt(root, journal.revision, journal.revision_digest);
  if (published) return published;
  if (action === 'discard') {
    if (await decide(root, id, 'discard') === 'discard') return { status: 'discarded', submission_id: id };
    return await committedReceipt(root, journal.revision, journal.revision_digest) ??
      blocked('PUBLISH_DECIDED', id, '/submission_id', '已开始发布，请恢复发布并核对结果');
  }
  if (await readDecision(root, id) === 'discard') return blocked('SUBMISSION_DISCARDED', id, '/submission_id', '候选已撤销，请创建新候选');
  if (journal.review.status === 'conflict') return blocked('MERGE_CONFLICT', id, '/documents', '冲突已保留，请处理人工稿与建议后提交新候选');
  const source = await checkedSourceSequence(root, true);
  const prepared = await prepareKnowledge(root, journal.request, id);
  if ('failure' in prepared) return await committedReceipt(root, journal.revision, journal.revision_digest) ?? prepared.failure;
  if (prepared.conflicts || digest(prepared.body) !== journal.revision_digest) {
    return blocked('REVIEW_CHANGED', id, '/', '重新核对后的修订与已评审内容不同');
  }
  if (source.failure) return source.failure;
  // 老日志未固定监听序号，只能在项目从未使用监听时继续恢复。
  const expectedSequence = journal.source_sequence ?? null;
  if (source.sequence !== expectedSequence) return await committedReceipt(root, journal.revision, journal.revision_digest) ?? sequenceChanged();
  return publishRevision(root, prepared.body, prepared.blobs, { id, sequence: expectedSequence });
}
