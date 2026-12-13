import { includesInstant, type TraceRequest, type Workflow, type WorkflowModel } from '../../schema/workflow.ts';

export function traceOperation(model: WorkflowModel, workflow: Workflow, request: TraceRequest) {
  const at = Date.parse(request.at);
  const current = { state_id: request.state_id, effects: [], handoff: null };
  const fail = (decision: 'denied' | 'unknown', reason: string, details = {}) => ({ ...current, decision, reason, ...details });
  const branches = workflow.transitions.filter(edge => edge.action_id === request.action_id);
  if (!workflow.states.includes(request.state_id) || !branches.length) return fail('denied', 'ILLEGAL_TRANSITION');
  const previous = model.previousOperation(request, at);
  if (previous) return { ...current, decision: 'duplicate', reason: 'OPERATION_ALREADY_RECORDED', event_id: previous.id };
  const available = branches.filter(edge => edge.from === request.state_id);
  if (!available.length) return fail('denied', 'ILLEGAL_TRANSITION');

  if (Object.hasOwn(request.fields, 'warehouse') && request.fields.warehouse !== request.warehouse) {
    return fail('denied', 'FIELD_CONFLICT', { field: 'warehouse' });
  }
  const fields: TraceRequest['fields'] = { ...request.fields, warehouse: request.warehouse };
  for (const { from, to } of workflow.field_links) {
    if (!Object.hasOwn(fields, from)) continue;
    if (Object.hasOwn(fields, to) && fields[to] !== fields[from]) return fail('denied', 'FIELD_CONFLICT', { field: to });
    fields[to] = fields[from];
  }

  const possible = available.filter(edge => edge.when.every(({ field, equals }) => !Object.hasOwn(fields, field) || fields[field] === equals));
  const ready = possible.filter(edge => edge.when.every(({ field }) => Object.hasOwn(fields, field)));
  if (!possible.length) return fail('denied', 'PRECONDITION_FAILED');
  if (!ready.length) return fail('unknown', 'PRECONDITION_UNKNOWN', {
    missing_fields: [...new Set(possible.flatMap(edge => edge.when.map(({ field }) => field).filter(field => !Object.hasOwn(fields, field))))],
  });
  if (possible.length !== 1) return fail('unknown', 'AMBIGUOUS_TRANSITION');
  const edge = ready[0];
  const authorization = model.authorization(edge.role_id, request, at);
  if (!authorization) {
    const covered = workflow.authorization_coverage.some(scope => scope.warehouse === request.warehouse
      && scope.action_id === request.action_id && includesInstant(scope.valid_time, at));
    return covered
      ? fail('denied', 'NO_AUTHORIZATION', { role_id: edge.role_id })
      : fail('unknown', 'AUTHORIZATION_SCOPE_UNCONFIRMED', { role_id: edge.role_id });
  }
  const receiver = edge.handoff === null ? undefined : model.role(edge.handoff);
  return {
    decision: 'allowed', transition: edge.key, fields, authorization, state_id: edge.to, effects: edge.effects,
    handoff: receiver ? { id: receiver.id, name: receiver.name, domain: receiver.domain } : null,
  };
}
