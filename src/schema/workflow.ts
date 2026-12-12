import { readFile } from 'node:fs/promises';
import type { KnowledgeRecord } from './knowledge.ts';
import { inspectWorkflowGraph } from './workflow-graph.ts';

export const workflowKinds = ['role', 'authorization', 'operation_event', 'workflow_state', 'workflow'] as const;
type WorkflowKind = typeof workflowKinds[number];
export const workflowSchema = JSON.parse(await readFile(new URL('../../schemas/knowledge/workflow.schema.json', import.meta.url), 'utf8'));
export function isWorkflowKind(kind: unknown): kind is WorkflowKind {
  return workflowKinds.some(value => value === kind);
}

export type Role = KnowledgeRecord & { name: string; domain: string };
type Interval = { from: string; to: string | null };
type Scalar = number | string | boolean;
type Authorization = KnowledgeRecord & {
  role_id: string; subject: string; warehouse: string; action_ids: string[];
  valid_time: Interval; revoked_at?: string;
};
type OperationEvent = KnowledgeRecord & {
  authorization_id: string; actor: string; action_id: string; warehouse: string; case_id: string;
  occurred_at: string; operation_key: string;
};
export type Transition = {
  key: string; from: string; to: string; action_id: string; role_id: string;
  when: { field: string; equals: Scalar }[]; effects: string[];
  handoff: string | null; exit_condition?: string;
};
export type Workflow = KnowledgeRecord & {
  start_state: string; end_states: string[]; states: string[];
  field_links: { from: string; to: string }[];
  authorization_coverage: { warehouse: string; action_id: string; valid_time: Interval; default: 'deny' }[];
  transitions: Transition[];
};
export type TraceRequest = {
  actor: string; warehouse: string; case_id: string; state_id: string; action_id: string;
  at: string; operation_key: string; fields: Record<string, Scalar>;
};
type Report = (code: string, target: string, location: string, message: string) => void;

function operationIdentity(item: Pick<OperationEvent, 'warehouse' | 'case_id' | 'action_id' | 'operation_key'>) {
  return JSON.stringify([item.warehouse, item.case_id, item.action_id, item.operation_key]);
}

export function includesInstant(interval: Interval, at: number) {
  return at >= Date.parse(interval.from) && (interval.to === null || at < Date.parse(interval.to));
}

function covers(authorization: Authorization, actor: string, action: string, warehouse: string, at: number) {
  return authorization.subject === actor && authorization.warehouse === warehouse
    && authorization.action_ids.includes(action)
    && includesInstant(authorization.valid_time, at)
    && (authorization.revoked_at === undefined || at < Date.parse(authorization.revoked_at));
}

export class WorkflowModel {
  private readonly roles = new Map<string, Role>();
  private readonly authorizations = new Map<string, Authorization>();
  private readonly events = new Map<string, OperationEvent>();
  private readonly operations = new Map<string, OperationEvent>();
  private readonly workflows = new Map<string, Workflow>();
  private readonly graphs = new Map<string, ReturnType<typeof inspectWorkflowGraph>>();
  private readonly locations = new Map<string, string>();

  add(record: KnowledgeRecord, location: string) {
    this.locations.set(record.id, location);
    if (record.kind === 'role') this.roles.set(record.id, record as Role);
    if (record.kind === 'authorization') this.authorizations.set(record.id, record as Authorization);
    if (record.kind === 'operation_event') this.events.set(record.id, record as OperationEvent);
    if (record.kind === 'workflow') this.workflows.set(record.id, record as Workflow);
  }

  validate(records: ReadonlyMap<string, KnowledgeRecord>, instant: (value: string) => number, report: Report) {
    const at = (record: KnowledgeRecord, field: string) => this.locations.get(record.id)! + '/' + field;
    const endpoint = (record: KnowledgeRecord, field: string, id: string, kind: string) => {
      if (records.get(id)?.kind === kind) return true;
      report('INVALID_ENDPOINT', record.id, at(record, field), '端点须指向已登记的 ' + kind + '：' + id);
      return false;
    };
    const interval = (record: KnowledgeRecord, field: string, value: Interval) => {
      const from = instant(value.from);
      if (!Number.isFinite(from) || value.to !== null && !(instant(value.to) > from)) {
        report('INVALID_INTERVAL', record.id, at(record, field), '有效期须包含开始时刻，结束时刻须晚于开始');
      }
    };
    for (const authorization of this.authorizations.values()) {
      endpoint(authorization, 'role_id', authorization.role_id, 'role');
      for (const [index, action] of authorization.action_ids.entries()) endpoint(authorization, 'action_ids/' + index, action, 'action');
      interval(authorization, 'valid_time', authorization.valid_time);
      if (authorization.revoked_at !== undefined && !Number.isFinite(instant(authorization.revoked_at))) {
        report('INVALID_TIME', authorization.id, at(authorization, 'revoked_at'), '撤销时刻不合法');
      }
    }
    for (const event of this.events.values()) {
      endpoint(event, 'action_id', event.action_id, 'action');
      endpoint(event, 'authorization_id', event.authorization_id, 'authorization');
      const occurred = instant(event.occurred_at);
      if (!Number.isFinite(occurred)) {
        report('INVALID_TIME', event.id, at(event, 'occurred_at'), '事件发生时刻不合法');
        continue;
      }
      const authorization = this.authorizations.get(event.authorization_id);
      if (authorization && !covers(authorization, event.actor, event.action_id, event.warehouse, occurred)) {
        report('INVALID_EVENT_AUTHORIZATION', event.id, at(event, 'authorization_id'), '授权在事件发生时未覆盖该人员、仓库或动作');
      }
      const key = operationIdentity(event);
      if (this.operations.has(key)) {
        report('DUPLICATE_OPERATION', event.id, at(event, 'operation_key'), '同仓库、单据及动作已有相同操作键的成功事件');
      }
      this.operations.set(key, event);
    }

    for (const workflow of this.workflows.values()) {
      const states = new Set(workflow.states), ends = new Set(workflow.end_states);
      let validGraph = true;
      const problem = (code: string, field: string, message: string) => report(code, workflow.id, at(workflow, field), message);
      const member = (field: string, state: string) => {
        if (states.has(state)) return;
        problem('INVALID_ENDPOINT', field, '状态未登记在该流程内：' + state);
        validGraph = false;
      };
      for (const [index, state] of workflow.states.entries()) {
        if (!endpoint(workflow, 'states/' + index, state, 'workflow_state')) validGraph = false;
      }
      member('start_state', workflow.start_state);
      for (const [index, state] of workflow.end_states.entries()) member('end_states/' + index, state);

      const linkedFields = new Map(workflow.field_links.map(({ to }, index) => [to, index]));
      for (const [index, { from, to }] of workflow.field_links.entries()) {
        if (to === 'warehouse' || linkedFields.get(to) !== index || (linkedFields.get(from) ?? -1) >= index) {
          problem('INVALID_FIELD_LINK', 'field_links/' + index, '联动目标不得覆盖仓库或被重复设置，联动来源须先于使用它的规则');
        }
      }
      const keys = new Set<string>();
      for (const [index, edge] of workflow.transitions.entries()) {
        const field = 'transitions/' + index;
        member(field + '/from', edge.from);
        member(field + '/to', edge.to);
        endpoint(workflow, field + '/action_id', edge.action_id, 'action');
        endpoint(workflow, field + '/role_id', edge.role_id, 'role');
        if (edge.handoff !== null) endpoint(workflow, field + '/handoff', edge.handoff, 'role');
        if (keys.has(edge.key)) problem('DUPLICATE_TRANSITION', field + '/key', '流程内的转换编号重复：' + edge.key);
        keys.add(edge.key);
        if (ends.has(edge.from)) {
          problem('ILLEGAL_TRANSITION', field + '/from', '终点状态不得作为动作的起点：' + edge.from);
          validGraph = false;
        }
        if (new Set(edge.when.map(guard => guard.field)).size !== edge.when.length) {
          problem('ILLEGAL_TRANSITION', field + '/when', '同一转换的前提不得重复指定同一字段');
        }
      }
      for (const [index, scope] of workflow.authorization_coverage.entries()) {
        const field = 'authorization_coverage/' + index;
        endpoint(workflow, field + '/action_id', scope.action_id, 'action');
        interval(workflow, field + '/valid_time', scope.valid_time);
      }
      if (validGraph) this.graphs.set(workflow.id, inspectWorkflowGraph(workflow, problem));
    }
  }

  history(id: string) {
    const event = this.events.get(id);
    if (!event) return undefined;
    const authorization = this.authorizations.get(event.authorization_id)!;
    return { authorization, role: this.roles.get(authorization.role_id) };
  }

  workflow(id: string) { return this.workflows.get(id); }
  graph(id: string) { return this.graphs.get(id); }
  role(id: string) { return this.roles.get(id); }

  authorization(role: string, request: TraceRequest, at: number) {
    if (this.roles.get(role)?.lifecycle !== 'active') return undefined;
    return [...this.authorizations.values()].find(grant => grant.lifecycle === 'active' && grant.role_id === role
      && covers(grant, request.actor, request.action_id, request.warehouse, at));
  }

  previousOperation(request: TraceRequest, at: number) {
    const event = this.operations.get(operationIdentity(request));
    if (event && Date.parse(event.occurred_at) <= at) return event;
  }
}
