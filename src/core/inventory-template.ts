import { digest } from '../schema/knowledge.ts';

const stages = {
  read: ['permission', 'filter', 'freshness', 'visible_result'],
  write: ['permission', 'input', 'state', 'submit', 'write', 'side_effect', 'exception', 'concurrency', 'undo', 'special_case'],
} as const;

export type OperationKind = keyof typeof stages;
export type CheckStage = (typeof stages)[OperationKind][number];
export type OperationClue = {
  id: string; goal: string; object: string; action: string; dimension: string;
  operation_kind?: OperationKind; check?: CheckStage; applicability?: 'not_applicable';
  disposition: string; into?: string; derived_from?: string[]; reason: string; recheck?: string;
};

export function validCheck(stage: unknown, kind?: OperationKind): stage is CheckStage {
  return (kind ? stages[kind] : [...stages.read, ...stages.write]).some(item => item === stage);
}

export function freezeOperationTemplate(clues: OperationClue[]) {
  const dispositions = new Map(clues.map(clue => [clue.id, clue.disposition]));
  const groups = new Map<string, OperationClue[]>();
  for (const clue of clues) {
    if (clue.derived_from?.length) continue;
    const key = JSON.stringify([clue.goal, clue.object, clue.action]);
    const group = groups.get(key) ?? [];
    group.push(clue);
    groups.set(key, group);
  }
  return { version: '1.0' as const, operations: [...groups].map(([key, group]) => {
    const { goal, object, action } = group[0];
    const classified = group.map(clue => ({
      clue,
      kind: ['submit', 'persistence'].includes(clue.dimension) ? 'write' as const : clue.operation_kind,
    }));
    const kinds = new Set(classified.flatMap(({ kind }) => kind ? [kind] : []));
    const kind = kinds.size === 1 ? [...kinds][0] : 'unknown';
    const applicable = (clue: OperationClue) => dispositions.get(clue.into ?? clue.id) === 'included';
    const anchor_clue_ids = classified.filter(({ clue, kind: type }) => type === kind && applicable(clue)).map(({ clue }) => clue.id);
    const id = 'operation-' + digest(key);
    const checks = kind === 'unknown' ? [] : stages[kind].map(stage => {
      const clues = group.filter(clue => clue.check === stage || clue.applicability !== 'not_applicable' &&
        (clue.dimension === 'submit' && stage === 'submit' || clue.dimension === 'persistence' && stage === 'write'));
      return {
        id: id + '-' + stage, stage,
        evidence: clues.filter(applicable).map(clue => ({ clue_id: clue.id, target_clue_id: clue.into ?? clue.id })),
        exclusions: clues.flatMap(clue => clue.disposition === 'excluded' && clue.applicability === 'not_applicable' && clue.recheck
          ? [{ clue_id: clue.id, reason: clue.reason, recheck: clue.recheck }] : []),
      };
    });
    return { id, goal, object, action, kind, anchor_clue_ids, checks };
  }) };
}

export function auditOperationTemplate(template: ReturnType<typeof freezeOperationTemplate>, missingOriginals: Set<string>, missingTargets: Set<string>) {
  const unknown_operations = template.operations.filter(operation => operation.kind === 'unknown' ||
    !operation.anchor_clue_ids.some(id => !missingOriginals.has(id)))
    .map(({ id, goal, object, action }) => ({ id, goal, object, action }));
  const checks = template.operations.flatMap(operation => operation.checks.map(({ id, stage, evidence, exclusions }) => {
    const { goal, object, action, anchor_clue_ids } = operation;
    const excluded = !evidence.length && exclusions.length > 0;
    const verified = evidence.some(item => !missingOriginals.has(item.clue_id) && !missingTargets.has(item.target_clue_id));
    const status = excluded && exclusions.some(item => !missingOriginals.has(item.clue_id)) ? 'not_applicable'
      : verified && !exclusions.length ? 'verified' : 'needs_followup';
    return { id, goal, object, action, stage, status, included_in_denominator: !excluded,
      anchor_clue_ids, clue_ids: evidence.map(item => item.clue_id), exclusions };
  }));
  const denominator = checks.filter(check => check.included_in_denominator).length;
  const numerator = checks.filter(check => check.status === 'verified').length;
  const status = !denominator || unknown_operations.length ? 'scope_unknown'
    : checks.some(check => check.status === 'needs_followup') ? 'needs_followup' : 'complete';
  return { version: template.version, status, unknown_operations, checks,
    coverage: { numerator, denominator, ratio: denominator ? numerator / denominator : null } };
}
