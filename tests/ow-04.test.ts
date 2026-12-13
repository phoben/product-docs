import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import inbound from '../fixtures/ow-04/inbound.json' with { type: 'json' };
import approvalRequest from '../fixtures/ow-04/trace.json' with { type: 'json' };

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const id = (kind: string, number: number) => kind + '_affbd421-60cc-4cf0-91c9-' + String(number).padStart(12, '0');
const action = id('action', 1), role = id('role', 2), grant = id('authorization', 3), audit = id('operation_event', 4);
const flow = id('workflow', 1), pending = id('workflow_state', 1), posted = id('workflow_state', 2);
const withdraw = id('action', 2), finance = id('role', 3), closed = id('workflow_state', 3), confirm = id('action', 3);

function record<Fields extends object>(kind: string, number: number, name: string, fields: Fields) {
  return { schema_version: '2.0', revision: 1, lifecycle: 'active', id: id(kind, number), kind, name, ...fields };
}

function candidate() {
  return { ...structuredClone(inbound), base_digest: null as string | null };
}

function workflowCandidate() {
  const draft = candidate();
  return { draft, definition: draft.records.find(item => item.id === flow)! };
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '入库 项目-'));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function cli(root: string, exit: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, 'knowledge', ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, exit, result.error?.message || result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function input(root: string, value: unknown, name = 'knowledge') {
  const path = join(root, '.product-docs/inputs', name + '.json');
  writeFileSync(path, JSON.stringify(value));
  return path;
}

test('同一 A 仓审核记录在临时授权撤销后仍可按事件编号追溯到人和角色', t => {
  const root = project(t);
  const draft = candidate();
  input(root, draft);
  const first = cli(root, 0, 'save');
  assert.equal(first.models.workflow.version, '1.0');
  assert.equal(cli(root, 0, 'read', grant).record.warehouse, 'A');
  const before = cli(root, 0, 'read', audit);
  assert.equal(before.record.actor, '人员甲');
  assert.equal(before.operation.role.id, role);
  assert.equal(before.operation.authorization.id, grant);

  draft.base_digest = first.digest;
  draft.records[2] = { ...draft.records[2], revision: 2, revoked_at: '2026-12-01T12:00:00+08:00' } as typeof draft.records[number];
  input(root, draft);
  const current = cli(root, 0, 'save');
  assert.equal(current.revision, 2);
  const after = cli(root, 0, 'read', audit);
  assert.deepEqual(after.record, before.record);
  assert.equal(after.operation.authorization.revoked_at, '2026-12-01T12:00:00+08:00');
  assert.equal(after.operation.role.name, '临时审核员');

  draft.base_digest = current.digest;
  const invalidEventIndex = draft.records.length;
  draft.records.push(record('operation_event', 5, '撤销时刻后审核', {
    authorization_id: grant, actor: '人员甲', action_id: action, warehouse: 'A', case_id: '入库样例-002',
    occurred_at: '2026-12-01T04:00:00Z', operation_key: '审核-002',
  }));
  const rejectedInput = input(root, draft);
  const rejected = cli(root, 1, 'save');
  assert.deepEqual(rejected.diagnostics.map(({ code, target, location }: Record<string, string>) => [code, target, location]),
    [['INVALID_EVENT_AUTHORIZATION', id('operation_event', 5), '/records/' + invalidEventIndex + '/authorization_id']]);
  assert.equal(readFileSync(rejectedInput, 'utf8'), JSON.stringify(draft));
  assert.equal(cli(root, 0, 'read', audit).digest, current.digest);
});

test('CQ-03 同一入库的追踪区别未知与拒绝，并解释字段、状态、库存副作用、财务交接、撤回和重试', t => {
  const root = project(t);
  const { draft } = workflowCandidate();
  input(root, draft);
  const saved = cli(root, 0, 'save');
  const trace = (overrides = {}) => {
    input(root, { ...approvalRequest, ...overrides }, 'knowledge-trace');
    const result = cli(root, 0, 'trace', flow);
    assert.equal(result.digest, saved.digest);
    return result.trace;
  };
  const approved = trace();
  assert.equal(approved.decision, 'allowed');
  assert.equal(approved.authorization.id, grant);
  assert.equal(approved.fields.posting_warehouse, 'A');
  assert.equal(approved.state_id, posted);
  assert.deepEqual(approved.effects, ['增加可用库存']);
  assert.deepEqual(approved.handoff, { id: finance, name: '财务记账员', domain: 'finance' });

  const wrongWarehouse = trace({ warehouse: 'B', fields: { quality: 'passed', expected_warehouse: 'B' } });
  assert.equal(wrongWarehouse.decision, 'unknown');
  const expired = trace({ at: '2026-12-02T00:00:00Z' });
  assert.equal(expired.decision, 'denied');
  const missingCheck = trace({ fields: { expected_warehouse: 'A' } });
  assert.equal(missingCheck.reason, 'PRECONDITION_UNKNOWN');
  const denied = trace({ fields: { quality: 'failed', expected_warehouse: 'A' } });
  assert.equal(denied.reason, 'PRECONDITION_FAILED');
  assert.equal(denied.state_id, pending);
  assert.deepEqual(denied.effects, []);
  assert.equal(trace({ fields: { quality: 'passed', expected_warehouse: 'A', posting_warehouse: 'B' } }).reason, 'FIELD_CONFLICT');
  assert.equal(trace({ state_id: posted }).reason, 'ILLEGAL_TRANSITION');
  const duplicate = trace({ state_id: posted, operation_key: '审核-001', at: '2026-12-01T03:00:00Z' });
  assert.equal(duplicate.decision, 'duplicate');
  assert.equal(duplicate.event_id, audit);
  assert.deepEqual(duplicate.effects, []);
  assert.equal(trace({ operation_key: '审核-001', at: '2026-12-01T01:00:00Z' }).decision, 'allowed');
  assert.equal(trace({ operation_key: '审核-001', case_id: '入库样例-002', at: '2026-12-01T03:00:00Z' }).decision, 'allowed');

  const withdrawn = trace({ state_id: posted, action_id: withdraw, at: '2026-12-01T03:00:00Z', fields: { finance_status: 'unposted' } });
  assert.equal(withdrawn.state_id, pending);
  assert.deepEqual(withdrawn.effects, ['冲回可用库存']);
  assert.equal(withdrawn.handoff.id, role);
  assert.equal(trace({ state_id: posted, action_id: withdraw, fields: { finance_status: 'posted' } }).reason, 'PRECONDITION_FAILED');
  const completed = trace({ actor: '人员乙', state_id: posted, action_id: confirm, at: '2026-12-01T03:00:00Z', fields: { finance_status: 'posted' } });
  assert.equal(completed.decision, 'allowed');
  assert.equal(completed.state_id, closed);
  assert.deepEqual(completed.effects, ['确认财务交接']);
  assert.equal(completed.handoff, null);

  const after = cli(root, 0, 'read', audit);
  assert.equal(after.digest, saved.digest);
});

test('定位流程的错误端点、终态回退和缺失退出条件，修正后读回可终止遍历的回圈', t => {
  const root = project(t);
  const { draft, definition } = workflowCandidate();
  const transitions = definition.transitions!;
  input(root, draft);
  const first = cli(root, 0, 'save');
  const path = join(root, 'docs/knowledge/revisions/0000000000000001.json');
  const frozen = readFileSync(path, 'utf8');

  draft.base_digest = first.digest;
  draft.records.find(item => item.id === flow)!.revision = 2;
  transitions[0].handoff = action;
  transitions[1].from = closed;
  const exit = transitions[2].exit_condition;
  delete transitions[2].exit_condition;
  const candidatePath = input(root, draft);
  const invalid = cli(root, 1, 'save');
  const check = (code: string, suffix: string, result = invalid) => assert.ok(
    result.diagnostics.some((diagnostic: Record<string, string>) => diagnostic.code === code &&
      diagnostic.target === flow && diagnostic.location === '/records/10/' + suffix), JSON.stringify(result),
  );
  check('INVALID_ENDPOINT', 'transitions/0/handoff');
  check('ILLEGAL_TRANSITION', 'transitions/1/from');
  assert.equal(readFileSync(candidatePath, 'utf8'), JSON.stringify(draft));
  assert.equal(readFileSync(path, 'utf8'), frozen);

  transitions[0].handoff = finance;
  transitions[1].from = posted;
  input(root, draft);
  check('MISSING_EXIT_CONDITION', 'transitions/1', cli(root, 1, 'save'));

  transitions[2].exit_condition = exit;
  transitions[2].to = posted;
  input(root, draft);
  check('NO_TERMINAL_PATH', 'states/0', cli(root, 1, 'save'));

  transitions[2].to = closed;
  input(root, draft);
  const repaired = cli(root, 0, 'save');
  const read = cli(root, 0, 'read', flow);
  assert.equal(repaired.revision, 2);
  assert.equal(read.digest, repaired.digest);
  assert.deepEqual(read.workflow, {
    states: [pending, posted, closed],
    transitions: ['approve', 'withdraw', 'confirm'],
    terminal_states: [closed],
  });
  assert.equal(readFileSync(path, 'utf8'), frozen);
});
