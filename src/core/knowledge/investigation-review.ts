import { coreModel, digest, object, validateKnowledge } from '../../schema/knowledge.ts';
import { parseRelationGraph } from '../../schema/reliability.ts';
import { auditInventory, readInventory, type Clue, type ReviewQuestion, type Target } from '../inventory.ts';
import type { RunRecord } from '../runs.ts';
import { parseObservationTarget, verifyObservation, type ObservationTarget } from '../observation.ts';
import { validSubmissionId } from './transaction.ts';
import { validateBundle } from './reliability.ts';
import { expandRequiredRelations } from './relation-expansion.ts';

type Data = Record<string, unknown>;
export type ReviewScope = { target_keys: string[]; pending_clues: string[]; operations: Operation[] };
type Operation = { id: string; target: ObservationTarget; required: boolean };
export type ReviewBook = { revision: number; digest: string; independent?: true };
export type ReviewInput = { knowledge: Data & { records: unknown[]; domains: unknown[] }; answers: Data[]; observations: Data; graph?: Data };
export type ReviewedRecord = { id: string; revision: number; digest: string };

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(validSubmissionId) && new Set(value).size === value.length;
}

export function reviewScope(raw: Data, sources: Record<string, string>): ReviewScope {
  const { target_keys, pending_clues = [], operations = [] } = raw;
  requireValue(Array.isArray(target_keys) && target_keys.length && target_keys.every(key => typeof key === 'string' && key.trim()) &&
    new Set(target_keys).size === target_keys.length && ids(pending_clues) && Array.isArray(operations), '须固定范围应有对象、待确认线索与核验目标');
  const parsed = operations.map((operation: unknown) => {
    requireValue(object(operation) && validSubmissionId(operation.id) && typeof operation.required === 'boolean', '操作须固定编号和是否为交付先决条件');
    const target = parseObservationTarget(operation.target);
    requireValue(digest(target.sources) === digest(sources), '操作核验须使用调查固定来源');
    return { id: operation.id, required: operation.required, target };
  });
  requireValue(new Set(parsed.map(operation => operation.id)).size === parsed.length, '操作核验编号不能重复');
  return { target_keys, pending_clues, operations: parsed };
}

async function books(root: string, inventoryScope: string, revision: string) {
  const questions = await readInventory(root, 'questions', inventoryScope, revision);
  const expected = await readInventory(root, 'expected', inventoryScope, String(questions.expected_revision));
  const candidates = await readInventory(root, 'candidates', inventoryScope, String(expected.candidates_revision));
  return { questions, expected, candidates, targets: expected.targets as Target[], clues: candidates.clues as Clue[],
    cases: questions.questions as ReviewQuestion[] };
}

export async function pinReview(root: string, inventoryScope: string, revision: number, expectedDigest: string, scopes: ReviewScope[]) {
  const book = await books(root, inventoryScope, String(revision));
  const latest = await readInventory(root, 'questions', inventoryScope);
  requireValue(latest.digest === book.questions.digest && book.expected.digest === expectedDigest && book.questions.expected_digest === expectedDigest &&
    book.cases.length && book.cases.every(question => question.checks), '发布审核须固定当前应有对象及可执行的问题集修订');
  const pending = book.clues.filter(clue => clue.disposition === 'pending').map(clue => clue.id);
  const targetKeys = scopes.flatMap(scope => scope.target_keys);
  const pendingKeys = scopes.flatMap(scope => scope.pending_clues);
  requireValue(targetKeys.length === book.targets.length && new Set(targetKeys).size === targetKeys.length &&
    book.targets.every(target => targetKeys.includes(target.key)) && pendingKeys.length === pending.length &&
    new Set(pendingKeys).size === pending.length && pending.every(id => pendingKeys.includes(id)),
  '每个应有对象及待确认线索须唯一归入一个计划范围');
  requireValue(book.cases.every(question => scopes.some(scope => question.target_keys.every(key => scope.target_keys.includes(key)))) &&
    scopes.every(scope => scope.operations.every(operation => book.targets.some(target =>
      target.id === operation.target.conclusion.id && scope.target_keys.includes(target.key)))),
  '每道问题及操作核验必须归入同一范围内的固定对象');
  return { revision: book.questions.revision, digest: book.questions.digest,
    ...(book.candidates.routes ? { independent: true as const } : {}) };
}

export async function assertCurrentReviewRoutes(root: string, scope: string, pin: ReviewBook) {
  if (!pin.independent) return;
  const { candidates } = await books(root, scope, String(pin.revision));
  const [entry, write] = await Promise.all(['entry', 'write'].map(route => readInventory(root, route, scope)));
  requireValue(object(candidates.routes) && object(candidates.routes.entry) && object(candidates.routes.write) &&
    entry.digest === candidates.routes.entry.digest && write.digest === candidates.routes.write.digest,
  '独立调查路线修订已变化，请归并最新盘点后建立新计划');
}

export function reviewInput(raw: Data): ReviewInput {
  const { knowledge, answers, observations = {}, graph } = raw;
  requireValue(Object.keys(raw).every(key => ['findings', 'knowledge', 'answers', 'observations', 'graph'].includes(key)) &&
    object(knowledge) && knowledge.schema_version === '2.0' && Array.isArray(knowledge.records) &&
    Array.isArray(knowledge.inventory) && Array.isArray(knowledge.domains) && Array.isArray(answers) && answers.every(object) &&
    object(observations) && Object.values(observations).every(id => typeof id === 'string' && /^observation_[0-9a-f-]{36}$/.test(id)) &&
    (graph === undefined || object(graph)),
  '审核候选须包含 2.0 知识、结构化回答和已登记的操作观察编号');
  return { knowledge: { ...knowledge, records: knowledge.records, domains: knowledge.domains }, answers, observations, ...(graph ? { graph } : {}) };
}

async function reviewRelations(root: string, input: ReviewInput, selected: ReviewQuestion[],
  required: { operation: string; actions: string[] }[]) {
  const requests = selected.flatMap(question => question.relation_check ? [{ id: question.id, check: question.relation_check }] : []);
  const missing_operations = required.filter(item => !requests.some(request => item.actions.includes(request.check.action)))
    .map(item => item.operation);
  if (missing_operations.length || input.graph && !requests.length) {
    return { passed: false, checks: [], code: 'RELATION_CHECK_UNPINNED', missing_operations };
  }
  if (!input.graph) return { passed: !requests.length, checks: [],
    ...(requests.length ? { code: 'RELATION_GRAPH_MISSING' } : {}) };
  const graph = await parseRelationGraph(input.graph);
  if (!graph) return { passed: false, checks: [], code: 'RELATION_GRAPH_INVALID' };
  const baseline = { project_id: input.knowledge.project_id as string, revision: 1, digest: digest(input.knowledge) };
  const body = { version: 1 as const, baseline, ...graph, scope_reports: [], evaluations: [] };
  const validated = await validateKnowledge(root, input.knowledge);
  const domainModels = input.knowledge.domains.filter(object).map(model =>
    ({ namespace: model.namespace as string, version: model.version as string, digest: digest(model) }));
  const invalid = validateBundle({ ...body, digest: digest(body) }, { ...validated, baseline, domainModels }, '/graph');
  if (invalid) return { passed: false, checks: [], diagnostics: invalid.diagnostics };
  const rules = [...validated.claims.values()];
  const results = requests.map(({ id, check }) => ({ id, ...expandRequiredRelations({ ...graph, rules }, check) }));
  return { passed: results.every(result => result.status === 'resolved'), checks: results, graph };
}

function checkAnswer(check: ReviewQuestion['checks'][string], rows: Data[], clueAvailable: (id: string) => boolean) {
  const [answer] = rows;
  if (rows.length === 0) return 'ANSWER_MISSING';
  if (rows.length !== 1) return 'ANSWER_DUPLICATE';
  if (Object.keys(answer).sort().join(',') !== 'citations,judgment,question_id,variant' ||
      !object(answer.judgment) || digest(answer.judgment) !== digest(check.judgment)) return 'JUDGMENT_MISMATCH';
  if (!ids(answer.citations) || digest([...answer.citations].sort()) !== digest([...check.required_clues].sort())) return 'CITATION_MISMATCH';
  if (!check.required_clues.every(clueAvailable)) return 'CITATION_UNAVAILABLE';
  return null;
}

export async function reviewCandidate(root: string, inventoryScope: string, pin: ReviewBook, scope: ReviewScope, run: RunRecord,
  input: ReviewInput, findings: unknown[], dependencies: ReviewedRecord[]) {
  const book = await books(root, inventoryScope, String(pin.revision));
  requireValue(book.questions.digest === pin.digest, '固定问题集摘要不一致');
  const clueAvailable = (id: string) => {
    const clue = book.clues.find(item => item.id === id);
    if (!clue) return false;
    const file = run.sources.find(source => source.source_id === clue.source_id)?.files.find(file => file.path === clue.path);
    return !!(file?.content?.includes(clue.locator) || file?.segments?.some(segment => segment.content?.includes(clue.locator)));
  };
  const selected = book.cases.filter(question => question.target_keys.every(key => scope.target_keys.includes(key)));
  const versions = new Map<string, unknown>([[coreModel.namespace, coreModel.version]]);
  for (const domain of input.knowledge.domains) if (object(domain) && typeof domain.namespace === 'string') versions.set(domain.namespace, domain.version);
  const questions = selected.map(question => {
    const compatible = Object.entries(question.model_versions).every(([key, version]) => versions.get(key) === version);
    const answers = input.answers.filter(answer => answer.question_id === question.id);
    const checks = Object.entries(question.checks).map(([variant, check]) => ({ variant,
      code: compatible ? checkAnswer(check, answers.filter(answer => answer.variant === variant), clueAvailable) : 'MODEL_VERSION_MISMATCH',
    }));
    const unexpected = answers.some(answer => typeof answer.variant !== 'string' || !Object.hasOwn(question.checks, answer.variant));
    return { id: question.id, passed: !unexpected && checks.every(check => !check.code), checks,
      ...(unexpected ? { code: 'UNREGISTERED_VARIANT' } : {}) };
  });
  const audit = await auditInventory(root, inventoryScope, input.knowledge, String(pin.revision),
    pin.independent ? { targets: scope.target_keys, pending: scope.pending_clues } : undefined);
  const relationReview = pin.independent ? await reviewRelations(root, input, selected,
    ('relation_actions' in audit.discovery && audit.discovery.relation_actions) || []) : undefined;
  const graph = relationReview?.graph;
  const relationChecks = relationReview && { passed: relationReview.passed, checks: relationReview.checks,
    ...('code' in relationReview ? { code: relationReview.code } : {}),
    ...('diagnostics' in relationReview ? { diagnostics: relationReview.diagnostics } : {}),
    ...('missing_operations' in relationReview ? { missing_operations: relationReview.missing_operations } : {}) };
  const targets = book.targets.filter(target => scope.target_keys.includes(target.key));
  const missing = audit.uncovered.filter(target => scope.target_keys.includes(target.key));
  const supported = findings.filter(object).filter(finding => finding.state === 'supported').flatMap(finding => finding.sources as Data[]);
  const missing_evidence = targets.filter(target => {
    const clue = book.clues.find(clue => clue.id === target.clue_id);
    return !clue || !clueAvailable(clue.id) || !supported.some(source => source.source_id === clue.source_id &&
      source.path === clue.path && source.locator === clue.locator);
  }).map(target => ({ key: target.key, clue_id: target.clue_id }));
  const outside = book.targets.filter(target => !scope.target_keys.includes(target.key) &&
    input.knowledge.records.some(record => object(record) && record.id === target.id &&
      !dependencies.some(pinned => pinned.id === record.id && pinned.digest === digest(record))));
  const unregistered_records = pin.independent ? input.knowledge.records.filter(object).filter(record =>
    !targets.some(target => target.id === record.id) &&
    !dependencies.some(pinned => pinned.id === record.id && pinned.digest === digest(record))).map(record => record.id) : [];
  const unregistered_answers = input.answers.filter(answer => !selected.some(question => question.id === answer.question_id)).length;
  const unregistered_observations = Object.keys(input.observations).filter(id => !scope.operations.some(operation => operation.id === id));
  const observations = await Promise.all(scope.operations.map(async ({ id, target, required }) => {
    const observationId = input.observations[id];
    const conclusion = input.knowledge.records.find(record => object(record) && record.id === target.conclusion.id &&
      record.revision === target.conclusion.revision);
    if (typeof observationId !== 'string' || !conclusion) return { id, required, passed: false, code: 'OBSERVATION_MISSING' };
    try {
      const result = await verifyObservation(root, target.runner, { target, observation_id: observationId });
      return { id, required, passed: result.status === 'passed', code: result.code };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { id, required, passed: false, code: 'OBSERVATION_MISSING' };
    }
  }));
  const pending_clues = scope.pending_clues;
  const report = {
    questions: { passed: questions.filter(question => question.passed).length, total: questions.length,
      checks_passed: questions.flatMap(question => question.checks).filter(check => !check.code).length,
      checks_total: questions.flatMap(question => question.checks).length },
    modeled: { passed: targets.length - missing.length, total: targets.length },
    verified: { passed: observations.filter(operation => operation.passed).length, total: observations.length },
    todos: questions.filter(question => !question.passed), pending_clues, observations,
    disputes: book.clues.filter(clue => pending_clues.includes(clue.id)).map(({ id, owner_question, reason, source_id, path, locator }) =>
      ({ id, question: owner_question, reason, evidence: { source_id, path, locator } })),
    missing, missing_evidence, outside: outside.map(target => target.key), unregistered_answers,
    unregistered_observations, diagnostics: audit.knowledge_diagnostics,
    ...(pin.independent ? { discovery: audit.discovery, unregistered_records } : {}),
    ...(relationReview ? { relations: relationChecks } : {}),
  };
  const passed = report.questions.passed === report.questions.total && !pending_clues.length && !missing.length &&
    !missing_evidence.length && !outside.length && !unregistered_answers && !unregistered_observations.length && !audit.knowledge_diagnostics.length &&
    observations.every(operation => !operation.required || operation.passed) &&
    (!pin.independent || audit.discovery.status === 'surveyed' && !unregistered_records.length && selected.length > 0 && relationReview?.passed);
  const records = input.knowledge.records.filter(object).flatMap(record =>
    typeof record.id === 'string' && typeof record.revision === 'number' && targets.some(target => target.id === record.id)
      ? [{ id: record.id, revision: record.revision, digest: digest(record) }] : []);
  const inventory = { candidates: { revision: book.candidates.revision, digest: book.candidates.digest },
    expected: { revision: book.expected.revision, digest: book.expected.digest },
    questions: { revision: book.questions.revision, digest: book.questions.digest } };
  return { passed: !!passed, report, records, inventory, graph };
}
