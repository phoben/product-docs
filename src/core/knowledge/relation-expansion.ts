import { digest, object, type Claim } from '../../schema/knowledge.ts';
import type { CheckItem, CheckRelation, ReliabilityBundle } from '../../schema/reliability.ts';

type Conditions = CheckRelation['conditions'];
type Rule = Pick<Claim, 'id' | 'revision' | 'conditions'>;
type Graph = Pick<ReliabilityBundle, 'phases' | 'checks' | 'relations'> & { rules: readonly Rule[] };
type Request = {
  action: string;
  phase: string;
  conditions: Conditions;
  expected: readonly Pick<CheckItem, 'id' | 'conditions'>[];
  max_steps?: number;
  max_milliseconds?: number;
};
type Node = { kind: 'phase' | 'check'; id: string; conditions: Conditions };
type Target = { id: string; conditions: Conditions; relation?: string };
type Unresolved = Target & (
  | { reason: 'MISSING_ENDPOINT' | 'MISSING_ACTION_PATH' | 'MISSING_CHECK_PATH' | 'MISSING_RULE_PATH' | 'UNKNOWN_DENOMINATOR' }
  | { reason: 'UNKNOWN_CONDITION'; keys: string[] }
);
type Edge = { relation: CheckRelation; to: string };
type Work = { check: CheckItem } | Edge;
type Boundary = {
  reason: 'STEP_LIMIT' | 'TIME_LIMIT';
  steps: number;
  at: Node;
  next: { id: string; relation?: string };
  pending: Node[];
};

function mode(value: unknown) {
  return object(value) && Object.keys(value).length === 1 ? value.mode : undefined;
}

function conditionValue(value: unknown) {
  if (mode(value) === 'not_applicable') return 'not_applicable';
  if (typeof value === 'string' && value !== 'unknown' && value !== 'any' ||
      typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
}

export function conditionMatch(layers: Conditions[], facts: Conditions) {
  const unknown = new Set<string>();
  const exact = new Map<string, string | number | boolean>();
  const wildcards = new Set<string>();
  for (const layer of layers) {
    for (const [key, condition] of Object.entries(layer)) {
      const actual = Object.hasOwn(facts, key) ? conditionValue(facts[key]) : undefined;
      const value = conditionValue(condition);
      const wildcard = mode(condition) === 'any';
      if (wildcard) {
        if (exact.get(key) === 'not_applicable' || actual === 'not_applicable') return undefined;
        wildcards.add(key);
      } else if (value !== undefined) {
        if (exact.has(key) && exact.get(key) !== value || actual !== undefined && actual !== value ||
            value === 'not_applicable' && wildcards.has(key)) return undefined;
        exact.set(key, value);
      }
      if (actual === undefined || !wildcard && value === undefined) unknown.add(key);
    }
  }
  return [...unknown].sort();
}

function mergeConditions(...layers: Conditions[]): Conditions {
  const combined = new Map<string, unknown>();
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer)) {
      if (!combined.has(key) || mode(value) !== 'any') {
        combined.set(key, mode(value) === 'not_applicable' ? 'not_applicable' : value);
      }
    }
  }
  return Object.fromEntries(combined);
}

function groupBy<T>(items: readonly T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const value = key(item);
    const group = groups.get(value);
    if (group) group.push(item);
    else groups.set(value, [item]);
  }
  return groups;
}

// 输入来自同一固定修订，并已按调用方的授权筛选。应检清单须独立于待遍历关系。
export function expandRequiredRelations(graph: Graph, request: Request) {
  const maxSteps = request.max_steps ?? 10_000;
  const maxMilliseconds = request.max_milliseconds ?? Infinity;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 0 || !(maxMilliseconds >= 0)) {
    throw new RangeError('遍历预算必须为非负数，步数必须为安全整数');
  }
  const checksByPhase = groupBy(graph.checks, check => check.phase);
  const checksById = new Map(graph.checks.map(check => [check.id, check]));
  const phasesById = new Map(graph.phases.map(phase => [phase.id, phase]));
  const rulesById = new Map(graph.rules.map(rule => [rule.id, rule]));
  const edges = groupBy(graph.relations.filter(relation => relation.type !== 'related').flatMap(relation => {
    const forward = { from: relation.from, to: relation.to, relation };
    return relation.type === 'co_impact' || relation.type === 'conflict'
      ? [forward, { from: relation.to, to: relation.from, relation }] : [forward];
  }), edge => edge.from);
  const root = phasesById.get(request.phase);
  const checks: Pick<CheckItem, 'id' | 'phase' | 'conditions'>[] = [];
  const rules = new Map<string, Rule>();
  const relations = new Map<string, CheckRelation>();
  const related = new Map<string, CheckRelation>();
  const unresolved = new Map<string, Unresolved>();
  const queue: Node[] = [];
  const seen = new Set<string>();
  const linked = new Set<string>();
  const readChecks: Node[] = [];
  const reachedChecks = new Set<string>();
  const enqueue = (node: Node) => {
    const key = digest(node);
    if (seen.has(key)) return;
    seen.add(key);
    queue.push(node);
  };
  const addUnresolved = (issue: Unresolved) => unresolved.set(digest(issue), issue);
  const missing = (target: Target) => addUnresolved({ ...target, reason: 'MISSING_ENDPOINT' });
  const qualify = (id: string, layers: Conditions[], relation?: string) => {
    const keys = conditionMatch(layers, request.conditions);
    if (!keys) return undefined;
    const conditions = mergeConditions(...layers);
    if (!keys.length) return conditions;
    addUnresolved({ id, conditions, ...(relation && { relation }), reason: 'UNKNOWN_CONDITION', keys });
  };
  const inScope = (phase: string) => {
    const target = phasesById.get(phase);
    return target && target.scope === root?.scope && target.domain === root.domain;
  };
  function* workFor(node: Node): Generator<Work> {
    if (node.kind === 'phase') {
      for (const check of checksByPhase.get(node.id) ?? []) yield { check };
    }
    yield* edges.get(node.id) ?? [];
  }
  if (!root) missing({ id: request.phase, conditions: {} });
  else if (!(checksByPhase.get(root.id) ?? []).some(check => check.action === request.action)) {
    addUnresolved({ id: request.action, conditions: {}, reason: 'MISSING_ACTION_PATH' });
  } else {
    enqueue({ kind: 'phase', id: root.id, conditions: {} });
  }

  let steps = 0;
  let boundary: Boundary | undefined;
  let index = 0;
  const start = performance.now();
  traverse: for (; index < queue.length; index++) {
    const node = queue[index];
    if (node.kind === 'check') {
      checks.push({ id: node.id, conditions: node.conditions, phase: checksById.get(node.id)!.phase });
      readChecks.push(node);
    }
    for (const work of workFor(node)) {
      if (steps >= maxSteps || performance.now() - start >= maxMilliseconds) {
        boundary = {
          reason: steps >= maxSteps ? 'STEP_LIMIT' : 'TIME_LIMIT', steps, at: node,
          next: 'check' in work ? { id: work.check.id } : { id: work.to, relation: work.relation.id },
          pending: queue.slice(index + 1),
        };
        break traverse;
      }
      steps++;
      if ('check' in work) {
        if (node.id !== request.phase || work.check.action === request.action) {
          const conditions = qualify(work.check.id, [node.conditions, work.check.conditions]);
          if (conditions) enqueue({ kind: 'check', id: work.check.id, conditions });
        }
        continue;
      }
      const { relation, to } = work;
      const layers = [node.conditions, relation.conditions];
      const rule = relation.type === 'checks_rule' ? rulesById.get(to) : undefined;
      const check = checksById.get(to);
      const targetExists = relation.type === 'checks_rule' ? rule !== undefined
        : relation.type === 'phase_successor' ? inScope(to) : check && inScope(check.phase);
      if (!targetExists) {
        const applicable = qualify(to, layers, relation.id);
        if (applicable) missing({ id: to, conditions: applicable, relation: relation.id });
        continue;
      }
      const conditions = qualify(to, [...layers, rule?.conditions ?? check?.conditions ?? {}], relation.id);
      if (!conditions) continue;
      if (rule) {
        const { id, revision } = rule;
        rules.set(digest([id, revision, conditions]), { id, revision, conditions });
        linked.add(digest(node));
      } else {
        enqueue({ kind: relation.type === 'phase_successor' ? 'phase' : 'check', id: to, conditions });
      }
      relations.set(digest([relation.id, relation.revision, conditions]), { ...relation, conditions });
    }
  }
  for (const node of readChecks) {
    reachedChecks.add(node.id);
    if (!boundary && !linked.has(digest(node))) {
      addUnresolved({ id: node.id, conditions: node.conditions, reason: 'MISSING_RULE_PATH' });
    }
  }
  const expected = new Set<string>();
  for (const { id, conditions } of request.expected) {
    const keys = conditionMatch([conditions], request.conditions);
    if (!keys) continue;
    expected.add(digest([id, mergeConditions(conditions)]));
    if (keys.length) {
      addUnresolved({ id, conditions, keys, reason: 'UNKNOWN_CONDITION' });
    } else if (!boundary && !reachedChecks.has(id)) {
      addUnresolved({ id, conditions, reason: 'MISSING_CHECK_PATH' });
    }
  }
  if (!expected.size) addUnresolved({ id: request.action, conditions: {}, reason: 'UNKNOWN_DENOMINATOR' });

  // 普通关联只作一跳提示，检查至多 20 条关联边。
  let relatedBudget = 20;
  const optional = groupBy(graph.relations.filter(relation => relation.type === 'related'), relation => relation.from);
  suggestions: for (const node of queue.slice(0, index + 1)) {
    for (const relation of optional.get(node.id) ?? []) {
      if (relatedBudget-- === 0) break suggestions;
      const check = checksById.get(relation.to);
      if (!check || !inScope(check.phase)) continue;
      const layers = [node.conditions, relation.conditions, check.conditions];
      if (conditionMatch(layers, request.conditions)?.length !== 0) continue;
      const conditions = mergeConditions(...layers);
      related.set(digest([relation.id, relation.revision, conditions]), { ...relation, conditions });
    }
  }
  return { status: unresolved.size || boundary ? 'partial' : 'resolved', checks, rules: [...rules.values()],
    relations: [...relations.values()], related: [...related.values()], unresolved: [...unresolved.values()],
    expected_count: expected.size, ...(boundary && { boundary }) };
}
