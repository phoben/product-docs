import { createHash } from 'node:crypto';
import { object, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import { queryRevisions } from '../knowledge/store.ts';
import { readOptional, validSubmissionId, worktreePin } from '../knowledge/transaction.ts';
import { accessView, visibleForPurpose, type QueryHost } from '../query/access.ts';
import { validAnswerEvidence, type AnswerEvidence } from './task-adoption.ts';
import { needsEvidenceReview, requestPath, scopeRequest, windowsDevice } from './task-context.ts';
import { queryQuestions, type Question } from './task-query.ts';

export type ContributionScope = {
  projectId: string;
  worktreeId: string;
  subject: string;
  sessionId: string;
  taskId: string;
  taskInputSha256: string;
};

// 回执编号及范围由获准宿主绑定。查询结果可来自完整分题查询或单页回执。
export type ContributionQueryReceipt = { id: string; scope: ContributionScope; result: unknown };

// 正式收尾和终稿都由宿主绑定同一轮任务，且只传本次实际使用的最终回执。
export type ContributionDeliveryReceipt = { id: string; scope: ContributionScope } & (
  { kind: 'answer'; answerEvidence: AnswerEvidence } | { kind: 'development'; result: unknown }
);

export type ContributionRequest = {
  scope: ContributionScope;
  goal: string;
  authorization: QueryHost;
  queries: readonly ContributionQueryReceipt[];
  delivery?: ContributionDeliveryReceipt;
};

type RecordPin = { id: string; revision: number };
type Citation = { rule: RecordPin; evidence: RecordPin };
type Material = { citations: Citation[]; records: RecordPin[] };
type Recorded = { hits: { receiptId: string; material: Material }[]; gaps: string[] };

export type ContributionItem = {
  questionId: string;
  purpose: Question['purpose'];
  question: string;
  status: 'available' | 'pending';
  receiptIds: string[];
  citations: Citation[];
  code?: string;
  adoption?: { receiptId: string; citations: Citation[] };
};

export type ContributionSummary = {
  counts: { available: number; pending: number; adopted?: number };
  items: ContributionItem[];
};

const sameScope = (a: ContributionScope, b: ContributionScope) =>
  a.projectId === b.projectId && a.worktreeId === b.worktreeId && a.subject === b.subject &&
  a.sessionId === b.sessionId && a.taskId === b.taskId && a.taskInputSha256 === b.taskInputSha256;

const key = (...values: unknown[]) => JSON.stringify(values);
const recordKey = (record: RecordPin) => key(record.id, record.revision);
const citationKey = ({ rule, evidence }: Citation) => key(recordKey(rule), recordKey(evidence));
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function pin(value: unknown): RecordPin | undefined {
  if (object(value) && typeof value.id === 'string' && Number.isSafeInteger(value.revision) && Number(value.revision) > 0) {
    return { id: value.id, revision: Number(value.revision) };
  }
}

function material(value: unknown): Material | undefined {
  if (!object(value)) return;
  const rule = pin(value.record);
  if (!rule || !object(value.record) || value.record.kind !== 'claim') return;
  const records = [rule];
  const citations: Citation[] = [];
  const addBasis = (sources: unknown, supportsRule: boolean) => {
    for (const source of array(sources)) {
      if (!object(source)) continue;
      const basis = pin(source);
      if (!basis) continue;
      records.push(basis);
      for (const original of source.original ? [source] : array(source.roots)) {
        const evidence = pin(original);
        if (!evidence) continue;
        records.push(evidence);
        if (supportsRule && source.relation === 'supports') citations.push({ rule, evidence });
      }
    }
  };
  addBasis(value.basis, true);
  for (const conflict of array(value.conflicting_claims)) {
    const other = pin(conflict);
    if (other) records.push(other);
    if (object(conflict)) addBasis(conflict.basis, false);
  }
  return { citations, records };
}

function delivered(queries: readonly ContributionQueryReceipt[], scope: ContributionScope) {
  const receipts = new Map<string, Recorded>();
  for (const { id, scope: associated, result } of queries) {
    if (!id || !sameScope(associated, scope) || !object(result) ||
        (result.status !== 'needs_agent' && result.status !== 'completed') ||
        (typeof result.task_id === 'string' && result.task_id !== scope.taskId)) continue;
    const hits = array(result.results);
    for (const question of array(result.questions)) {
      if (!object(question) || typeof question.id !== 'string' || typeof question.purpose !== 'string') continue;
      const materials = [...array(question.evidence), ...hits.filter(hit => object(hit) && hit.question_id === question.id)]
        .flatMap(hit => material(hit) ?? []);
      const gap = question.status === 'gap' || question.status === 'ambiguous';
      if (!gap && !materials.length) continue;
      const identity = key(question.id, question.purpose);
      const row = receipts.get(identity) ?? { hits: [], gaps: [] };
      row.hits.push(...materials.map(material => ({ receiptId: id, material })));
      if (gap) row.gaps.push(id);
      receipts.set(identity, row);
    }
  }
  return receipts;
}

function pinsVisible(pins: RecordPin[], current: ReadonlyMap<string, KnowledgeRecord>, view: ReadonlySet<string>,
  purpose: 'development' | 'delivery') {
  const seen = new Set<string>();
  const pending = [...pins];
  for (const pin of pending) {
    const id = recordKey(pin);
    if (seen.has(id)) continue;
    seen.add(id);
    const record = current.get(pin.id);
    if (record?.lifecycle !== 'active' || !view.has(id) || !view.has(recordKey(record)) || !visibleForPurpose(record, purpose)) return false;
    if (record.kind === 'evidence') pending.push(...(record as Evidence).derived_from ?? []);
  }
  return true;
}

function summarize(items: ContributionItem[], recordedAdoption = false): ContributionSummary {
  return { counts: {
    available: items.filter(item => item.status === 'available').length,
    pending: items.filter(item => item.status === 'pending').length,
    ...(items.length && recordedAdoption ? { adopted: items.filter(item => item.adoption).length } : {}),
  }, items };
}

function adopted(citations: Citation[], references: AnswerEvidence[number] | undefined, receiptId: string | undefined) {
  if (!references?.rules.length || !receiptId) return;
  const requested = new Set(references.rules.flatMap(({ rule, evidence }) => evidence.map(id => key(rule, id))));
  const matched = citations.filter(({ rule, evidence }) => requested.has(key(rule.id, evidence.id)));
  if (new Set(matched.map(({ rule, evidence }) => key(rule.id, evidence.id))).size === requested.size) {
    return { receiptId, citations: matched };
  }
}

function deliveryReferences(delivery: ContributionDeliveryReceipt | undefined, scope: ContributionScope, goal: string) {
  if (!delivery?.id || !sameScope(scope, delivery.scope)) return;
  if (delivery.kind === 'answer') return validAnswerEvidence(delivery.answerEvidence) ? delivery.answerEvidence : undefined;
  const { result } = delivery;
  if (!object(result) || result.task_id !== scope.taskId || !object(result.project) ||
      result.project.worktree_id !== scope.worktreeId || !object(result.project.knowledge) ||
      result.project.knowledge.project_id !== scope.projectId || !object(result.scope) || result.scope.goal !== goal.trim() ||
      (result.status !== 'completed' && result.status !== 'needs_agent') ||
      !Number.isSafeInteger(result.checkpoint) || Number(result.checkpoint) < 1) return;
  const references = array(result.adoption).flatMap(item => object(item) && item.status === 'adoptable' && array(item.evidence).length
    ? [{ question: item.question, rules: item.evidence }] : []);
  if (validAnswerEvidence(references)) return references;
}

export async function summarizeTaskContribution(root: string, request: ContributionRequest): Promise<ContributionSummary> {
  const { scope, goal, authorization, queries, delivery } = request;
  const empty = () => summarize([]);
  if (!scope.sessionId || !authorization.subject || !authorization.permissionVersion || scope.subject !== authorization.subject ||
      !validSubmissionId(scope.taskId) || windowsDevice.test(scope.taskId)) return empty();
  const { now, ...grants } = authorization;
  const host = { ...structuredClone(grants), now };
  const taskGrants = host.taskContexts?.filter(item => item.id === scope.taskId) ?? [];
  if (taskGrants.length !== 1 || taskGrants[0].sha256.toLowerCase() !== scope.taskInputSha256) return empty();
  const recorded = delivered(queries, scope);
  if (!recorded.size) return empty();
  const references = deliveryReferences(delivery, scope, goal);
  try {
    if (await worktreePin(root) !== scope.worktreeId) return empty();
    const readTask = () => readOptional(root, requestPath(scope.taskId) + '.json');
    const [text, history] = await Promise.all([readTask(), queryRevisions(root, false)]);
    const snapshot = history.snapshots?.[0];
    if (!text || createHash('sha256').update(text).digest('hex') !== scope.taskInputSha256 ||
        !snapshot || snapshot.raw.project_id !== scope.projectId || typeof snapshot.raw.revision !== 'number') return empty();
    const { scope: task } = scopeRequest(scope.taskId, goal, JSON.parse(text));
    const selection = task.questions?.filter(question => recorded.has(key(question.id, question.purpose)));
    if (!selection?.length) return empty();
    const currentRecords = new Map((snapshot.raw.records as KnowledgeRecord[]).map(record => [record.id, record]));
    const views = { development: accessView(host, 'development')!, delivery: accessView(host, 'delivery')! };
    const { questions, plans, mode } = await queryQuestions(root, selection,
      { project_id: scope.projectId, revision: snapshot.raw.revision, digest: snapshot.digest }, host, task.host, true);
    if (mode !== 'compatible' && mode !== 'strict') return empty();
    const items = questions.flatMap((question, index): ContributionItem[] => {
      const { id, purpose, evidence, confidence } = question;
      const declared = selection[index];
      const seen = recorded.get(key(id, purpose))!;
      const accessPurpose = purpose === 'delivery' ? 'delivery' : 'development';
      const plan = plans[index].plan;
      // 撤回检查报告、对象或任一来源授权时，同一题的历史命中也会退出汇总。
      if (declared.checks && !plan ||
          !pinsVisible(seen.hits.flatMap(hit => hit.material.records), currentRecords, views[accessPurpose], accessPurpose)) return [];
      const active = evidence.flatMap(hit => material(hit)?.citations ?? []);
      const previous = new Set(seen.hits.flatMap(hit => hit.material.citations).map(citationKey));
      const matched = new Map(active.filter(cite => previous.has(citationKey(cite))).map(cite => [citationKey(cite), cite]));
      const deliveredRules = new Set([...matched.values()].map(cite => cite.rule.id));
      const requiredRules = plan?.byRule.keys() ?? [];
      const enough = question.status === 'hit' && !question.code && !needsEvidenceReview(confidence) &&
        matched.size > 0 && Array.from(requiredRules).every(id => deliveredRules.has(id));
      const base = { questionId: id, purpose, question: declared.text };
      if (enough) {
        const citations = [...matched.values()];
        const adoption = adopted(citations, references?.find(reference => reference.question === id), delivery?.id);
        const receipts = seen.hits.filter(hit => hit.material.citations.some(cite => matched.has(citationKey(cite))));
        return [{ ...base, status: 'available', receiptIds: [...new Set(receipts.map(hit => hit.receiptId))].sort(), citations,
          ...(adoption && { adoption }) }];
      }
      if (!seen.gaps.length && !seen.hits.length) return [];
      const code = question.code ?? (purpose === 'runtime' && confidence?.dimensions.verification === 'unknown'
        ? 'RUNTIME_OBSERVATION_REQUIRED' : confidence?.reason) ?? (question.status === 'ambiguous' ? 'EVIDENCE_CONFLICT'
        : question.status === 'gap' ? 'EVIDENCE_REQUIRED' : 'EVIDENCE_RECHECK_REQUIRED');
      return [{ ...base, status: 'pending', code,
        receiptIds: [...new Set([...seen.gaps, ...seen.hits.map(hit => hit.receiptId)])].sort(), citations: [] }];
    });
    const [latest, latestTask] = await Promise.all([queryRevisions(root, false), readTask()]);
    if (latest.snapshots?.[0].digest !== snapshot.digest || latestTask !== text) return empty();
    return summarize(items, references?.some(({ rules }) => rules.length > 0));
  } catch {
    // 汇总读不到当前授权材料时，旧回执不得作为回退结果。
    return empty();
  }
}
