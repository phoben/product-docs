import { knowledgeInstant, object, validateKnowledge, type Claim } from '../../schema/knowledge.ts';
import { queryRevisions, replayKnowledge, validateReplayRequest, type PublishedRevision, type ReplayRequest } from './store.ts';

function matchingConditions(scope: Claim['conditions'], requested: Record<string, unknown>) {
  return Object.entries(requested).every(([name, value]) => {
    if (!Object.hasOwn(scope, name)) return false;
    const condition = scope[name];
    return condition === value || object(condition) &&
      (condition.mode === 'any' && value !== 'not_applicable' || condition.mode === value);
  });
}

function overlappingConditions(left: Claim['conditions'], right: Claim['conditions']) {
  return Object.keys(left).length === Object.keys(right).length && Object.entries(left).every(([key, value]) => {
    if (!Object.hasOwn(right, key)) return false;
    const other = right[key];
    const a = object(value) ? value.mode : value;
    const b = object(other) ? other.mode : other;
    return a === b || a !== 'not_applicable' && b !== 'not_applicable' && (a === 'any' || b === 'any');
  });
}

export async function replayPhase(root: string, action: string, phase: string, request: ReplayRequest) {
  const invalid = validateReplayRequest(action, request);
  if (invalid) return invalid;
  const query = { action, phase, ...request };
  const history = await queryRevisions(root, true);
  if (history.failure) {
    const issue = history.failure.diagnostics[0];
    return { status: 'completed', answer: 'unknown', query, rules: [], diagnostics: [issue] };
  }

  const ids = new Set<string>();
  const actionsByRevision = new Map<string, Set<string>>();
  for (const snapshot of history.snapshots) {
    const records = snapshot.raw.records;
    if (!Array.isArray(records)) return { status: 'blocked', diagnostics: [{
      code: 'INVALID_REVISION', target: action, location: snapshot.location, message: '修订缺少知识对象列表',
    }] };
    const actions = new Set<string>();
    for (const item of records) {
      if (item?.kind === 'action' && item.lifecycle === 'active' && (item.id === action || item.name === action)) actions.add(item.id);
    }
    actionsByRevision.set(snapshot.digest, actions);
    for (const item of records) {
      if (item?.kind === 'claim' && item.atomic_rule?.phase === phase && actions.has(item.subject)) ids.add(item.id);
    }
  }

  const requested = object(request.conditions) ? request.conditions : {};
  const validations = new Map<string, ReturnType<typeof validateKnowledge>>();
  const matches = (claim: Claim, snapshot: PublishedRevision) => claim.atomic_rule?.phase === phase &&
    actionsByRevision.get(snapshot.digest)!.has(claim.subject) && matchingConditions(claim.conditions, requested);
  const validate = (snapshot: PublishedRevision) => {
    const task = validations.get(snapshot.digest) ?? validateKnowledge(root, snapshot.raw);
    validations.set(snapshot.digest, task);
    return task;
  };
  const replies = await Promise.all([...ids].sort().map(id => replayKnowledge(root, id, request, {
    snapshots: history.snapshots, atomic: { matches, validate },
  })));
  const applicable = replies.flatMap(reply => 'record' in reply && reply.record ? [{ reply, record: reply.record }] : []);
  const unresolved = replies.filter(reply => 'reason' in reply &&
    ['record_time_conflict', 'history_gap'].includes(reply.reason));
  const rules = applicable.map(({ reply, record }) => {
    const domain = record.predicate.split(':')[0];
    const competitors = applicable.filter(({ record: comparison }) => {
      return record.id !== comparison.id && record.value !== comparison.value &&
        record.subject === comparison.subject && record.predicate === comparison.predicate &&
        record.perspective === comparison.perspective && 'from' in record.valid_time && 'from' in comparison.valid_time &&
        overlappingConditions(record.conditions, comparison.conditions);
    }).map(other => other.record.id);
    const refuted = 'evidence_trace' in reply && reply.evidence_trace?.links.some(link =>
      link.relation === 'refutes' && link.perspective === record.perspective &&
      link.materials.every(item => knowledgeInstant(item.collected_at) <= knowledgeInstant(request.known_at)));
    const answer = competitors.length || refuted ? 'conflict' : reply.answer;
    return { ...reply, domain, answer, ...(competitors.length || refuted ? { conflicts_with: competitors, code: 'RULE_CONFLICT' } : {}) };
  });
  const answer = rules.some(rule => rule.answer === 'conflict') ? 'conflict'
    : unresolved.length || rules.some(rule => rule.answer === 'unknown') ? (rules.some(rule => rule.answer === 'known') ? 'partial' : 'unknown')
      : rules.length ? 'known' : 'unknown';
  return { status: 'completed', answer, query, rules, ...(unresolved.length ? { unresolved } : {}),
    ...(rules.length || unresolved.length ? {} : { reason: 'no_applicable_record' }) };
}
