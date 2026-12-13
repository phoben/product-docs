import { coreModel, digest, object } from '../../schema/knowledge.ts';
import { auditInventory, readInventory, type Clue, type ReviewQuestion, type Target } from '../inventory.ts';
import type { RunRecord } from '../runs.ts';
import { parseObservationTarget, verifyObservation, type ObservationTarget } from '../observation.ts';
import { validSubmissionId } from './transaction.ts';

type Data = Record<string, unknown>;
export type ReviewScope = { target_keys: string[]; pending_clues: string[]; operations: Operation[] };
type Operation = { id: string; target: ObservationTarget; required: boolean };
export type ReviewBook = { revision: number; digest: string };
export type ReviewInput = { knowledge: Data & { records: unknown[]; domains: unknown[] }; answers: Data[]; observations: Data };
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
  return { revision: book.questions.revision, digest: book.questions.digest };
}

export function reviewInput(raw: Data): ReviewInput {
  const { knowledge, answers, observations = {} } = raw;
  requireValue(Object.keys(raw).every(key => ['findings', 'knowledge', 'answers', 'observations'].includes(key)) &&
    object(knowledge) && knowledge.schema_version === '2.0' && Array.isArray(knowledge.records) &&
    Array.isArray(knowledge.inventory) && Array.isArray(knowledge.domains) && Array.isArray(answers) && answers.every(object) &&
    object(observations) && Object.values(observations).every(id => typeof id === 'string' && /^observation_[0-9a-f-]{36}$/.test(id)),
  '审核候选须包含 2.0 知识、结构化回答和已登记的操作观察编号');
  return { knowledge: { ...knowledge, records: knowledge.records, domains: knowledge.domains }, answers, observations };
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
  const audit = await auditInventory(root, inventoryScope, input.knowledge, String(pin.revision));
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
  };
  const passed = report.questions.passed === report.questions.total && !pending_clues.length && !missing.length &&
    !missing_evidence.length && !outside.length && !unregistered_answers && !unregistered_observations.length && !audit.knowledge_diagnostics.length &&
    observations.every(operation => !operation.required || operation.passed);
  const records = input.knowledge.records.filter(object).flatMap(record =>
    typeof record.id === 'string' && typeof record.revision === 'number' && targets.some(target => target.id === record.id)
      ? [{ id: record.id, revision: record.revision, digest: digest(record) }] : []);
  return { passed, report, records };
}
