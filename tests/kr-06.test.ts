import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseReliability, type CheckItem, type CheckRelation, type Phase } from '../src/schema/reliability.ts';
import type { Claim } from '../src/schema/knowledge.ts';

const { expandRequiredRelations }: typeof import('../src/core/knowledge/relation-expansion.ts') = await import(
  new URL(process.env.KR06_COMPILED ? '../dist/core/knowledge/relation-expansion.js'
    : '../src/core/knowledge/relation-expansion.ts', import.meta.url).href);

const action = 'select-location';
const scope = 'ordinary-receipt';
const phase = (id: string): Phase => ({ id, scope, domain: 'warehouse', name: id });
const check = (id: string, phase: string, conditions = {}): CheckItem => ({
  id, phase, action, name: id, risk: 'inventory-write', template_version: '1',
  conditions, evidence_types: ['implemented'], leads: [{ id: 'synthetic-source', revision: 1 }],
});
const edge = (id: string, type: CheckRelation['type'], from: string, to: string, conditions = {}): CheckRelation => ({
  id, type, from, to, conditions, revision: 1, evidence: ['synthetic-source'],
});
const rule = (id: string, conditions = {}) => ({ id, revision: 1, conditions });
const input = { action, phase: 'candidate', conditions: { warehouse: 'A' } };
const expected = ['origin', 'identity', 'storage', 'stock', 'reservation', 'locked'].map(id => ({ id, conditions: {} }));

function warehouseGraph() {
  return {
    phases: [phase('candidate'), phase('display'), phase('confirm'), { ...phase('resume'), scope: 'resume' }],
    checks: [check('origin', 'candidate'), check('identity', 'display'), check('storage', 'confirm'),
      check('stock', 'confirm'), check('reservation', 'confirm'), check('locked', 'confirm'), check('coordinate', 'resume')],
    relations: [
      edge('candidate-display', 'phase_successor', 'candidate', 'display'),
      edge('display-confirm', 'phase_successor', 'display', 'confirm'),
      edge('storage-stock', 'requires', 'storage', 'stock'),
      ...['origin', 'identity', 'storage', 'stock', 'reservation', 'locked', 'coordinate']
        .map(id => edge('checks-' + id, 'checks_rule', id, 'rule-' + id)),
    ],
    rules: ['origin', 'identity', 'storage', 'stock', 'reservation', 'locked', 'coordinate'].map(id => rule('rule-' + id)),
  };
}

test('V02 从候选沿回显和整单确认找全拒绝规则，续交受控坐标留在自己的范围', () => {
  const result = expandRequiredRelations(warehouseGraph(), { ...input, expected });
  assert.equal(result.status, 'resolved');
  assert.deepEqual(result.checks.map(row => row.id).sort(), ['identity', 'locked', 'origin', 'reservation', 'stock', 'storage']);
  assert.deepEqual(result.rules.map(row => row.id).sort(),
    ['rule-identity', 'rule-locked', 'rule-origin', 'rule-reservation', 'rule-stock', 'rule-storage']);
  assert.deepEqual(result.relations.filter(row => row.type === 'phase_successor').map(row => row.id),
    ['candidate-display', 'display-confirm']);
  assert.deepEqual(result.unresolved, []);
});

test('关系环闭合，等价路径合并，例外、冲突和共享写入分别保留，普通关联只取一跳', () => {
  const graph = warehouseGraph();
  for (const id of ['exception-slot', 'other-writer', 'opposing-rule', 'related-note', 'distant-note']) {
    graph.checks.push(check(id, 'confirm'));
    graph.rules.push(rule('rule-' + id));
    graph.relations.push(edge('checks-' + id, 'checks_rule', id, 'rule-' + id));
  }
  // 附加项仅能从边到达，不进入整单确认阶段的直接清单。
  graph.phases.push(phase('linked'));
  for (const item of graph.checks.slice(-5)) item.phase = 'linked';
  graph.relations.push(
    edge('confirm-candidate', 'phase_successor', 'confirm', 'candidate'),
    edge('stock-storage', 'requires', 'stock', 'storage'),
    edge('storage-lock-a', 'requires', 'storage', 'locked', { warehouse: 'A' }),
    edge('stock-lock-a', 'requires', 'stock', 'locked', { warehouse: 'A' }),
    edge('physical-exception', 'exception', 'storage', 'exception-slot', { location: 'physical' }),
    edge('same-write', 'co_impact', 'other-writer', 'reservation'),
    edge('conflicting', 'conflict', 'opposing-rule', 'stock'),
    edge('reference', 'related', 'storage', 'related-note'),
    edge('related-chain', 'related', 'related-note', 'distant-note'),
  );
  const result = expandRequiredRelations(graph, { ...input, expected, conditions: { warehouse: 'A', location: 'physical' } });
  assert.equal(result.status, 'resolved');
  const lock = result.rules.filter(row => row.id === 'rule-locked');
  assert.deepEqual(lock.map(row => row.conditions), [{}, { warehouse: 'A' }]);
  assert.deepEqual(result.relations.filter(row => ['exception', 'co_impact', 'conflict'].includes(row.type)).map(row => row.id).sort(),
    ['conflicting', 'physical-exception', 'same-write']);
  assert.deepEqual(result.related.map(row => row.id), ['reference']);
  assert.ok(result.rules.some(row => row.id === 'rule-exception-slot' && row.conditions.location === 'physical'));
  assert.ok(result.rules.some(row => row.id === 'rule-opposing-rule'));
  assert.ok(result.rules.some(row => row.id === 'rule-other-writer'));
  assert.ok(result.rules.every(row => !row.id.endsWith('-note')));

  const unknown = expandRequiredRelations(graph, { ...input, expected });
  assert.equal(unknown.status, 'partial');
  assert.deepEqual(unknown.unresolved.filter(row => row.reason === 'UNKNOWN_CONDITION').map(row => [row.relation, row.keys]),
    [['physical-exception', ['location']]]);
  assert.ok(unknown.rules.every(row => row.id !== 'rule-exception-slot'));
  const excluded = expandRequiredRelations(graph, { ...input, expected, conditions: { warehouse: 'A', location: 'controlled' } });
  assert.equal(excluded.status, 'resolved');
  assert.ok(excluded.rules.every(row => row.id !== 'rule-exception-slot'));
});

test('V03 删除最后一条规则关系或整个确认入口，独立应检项仍要求补查，恢复原图可重现结果', () => {
  const graph = warehouseGraph();
  const query = { ...input, expected };
  const complete = expandRequiredRelations(graph, query);
  const without = (id: string) => expandRequiredRelations({
    ...graph, relations: graph.relations.filter(row => row.id !== id),
  }, query);

  const missingRule = without('checks-reservation');
  assert.equal(missingRule.status, 'partial');
  assert.deepEqual(missingRule.unresolved.map(row => [row.id, row.reason]), [['reservation', 'MISSING_RULE_PATH']]);
  assert.equal(missingRule.expected_count, 6);
  assert.ok(missingRule.checks.some(row => row.id === 'reservation'));
  assert.ok(missingRule.rules.every(row => row.id !== 'rule-reservation'));

  const missingStage = without('display-confirm');
  assert.equal(missingStage.status, 'partial');
  assert.equal(missingStage.expected_count, 6);
  assert.deepEqual(missingStage.unresolved.map(row => [row.id, row.reason]).sort(),
    ['locked', 'reservation', 'stock', 'storage'].map(id => [id, 'MISSING_CHECK_PATH']));
  assert.deepEqual(expandRequiredRelations(graph, query), complete);
  assert.equal(expandRequiredRelations(graph, { ...query, expected: [] }).status, 'partial');
});

test('预算耗尽返回未遍历的边界和已读取结果，提高预算后闭合', () => {
  const graph = warehouseGraph();
  const query = { ...input, expected };
  const zero = expandRequiredRelations(graph, { ...query, max_steps: 0 });
  assert.equal(zero.status, 'partial');
  assert.equal(zero.expected_count, 6);
  assert.deepEqual(zero.boundary?.next, { id: 'origin' });
  assert.deepEqual(zero.boundary?.at, { kind: 'phase', id: 'candidate', conditions: {} });
  assert.ok(zero.unresolved.every(row => !row.reason.startsWith('MISSING_')));
  const limited = expandRequiredRelations(graph, { ...query, max_steps: 4 });
  assert.equal(limited.status, 'partial');
  assert.equal(limited.boundary?.steps, 4);
  assert.ok(limited.rules.some(row => row.id === 'rule-origin'));
  assert.ok(limited.rules.every(row => row.id !== 'rule-stock'));
  const restored = expandRequiredRelations(graph, { ...query, max_steps: 100 });
  assert.deepEqual(restored, expandRequiredRelations(graph, query));
  assert.equal(restored.boundary, undefined);
  const timed = expandRequiredRelations(graph, { ...query, max_milliseconds: 0 });
  assert.equal(timed.boundary?.reason, 'TIME_LIMIT');
  assert.deepEqual(timed.boundary?.next, zero.boundary?.next);
});

test('不相交的条件不会产生待查，同阶段其他动作的规则不会成为选位入口', () => {
  const graph = warehouseGraph();
  graph.phases.push(phase('linked'));
  graph.checks.push(check('outside', 'linked', { warehouse: 'B' }));
  graph.relations.push(edge('impossible', 'conflict', 'stock', 'outside', { warehouse: 'A' }));
  assert.equal(expandRequiredRelations(graph, { ...input, expected, conditions: {} }).status, 'resolved');
  const noStart = expandRequiredRelations(graph, { ...input, expected, action: 'another-action' });
  assert.equal(noStart.status, 'partial');
  assert.deepEqual(noStart.rules, []);
});

test('沿最后一条直接依赖找到拒绝项，删除依赖或删除目标时分别报告缺口', () => {
  const graph = warehouseGraph();
  graph.phases.push(phase('linked'));
  graph.checks.find(row => row.id === 'reservation')!.phase = 'linked';
  graph.relations.push(edge('requires-reservation', 'requires', 'locked', 'reservation'));
  assert.equal(expandRequiredRelations(graph, { ...input, expected }).status, 'resolved');
  const noRelation = expandRequiredRelations({
    ...graph, relations: graph.relations.filter(row => row.id !== 'requires-reservation'),
  }, { ...input, expected });
  assert.deepEqual(noRelation.unresolved.map(row => [row.id, row.reason]), [['reservation', 'MISSING_CHECK_PATH']]);
  const noEndpoint = expandRequiredRelations({ ...graph, checks: graph.checks.filter(row => row.id !== 'reservation') },
    { ...input, expected });
  assert.deepEqual(noEndpoint.unresolved.map(row => [row.id, row.relation, row.reason]),
    [['reservation', 'requires-reservation', 'MISSING_ENDPOINT'], ['reservation', undefined, 'MISSING_CHECK_PATH']]);
});

test('读取已签封的 v1 关系和 2.0 知识样例，沿确认检查及写库存后继展开', async () => {
  const example = new URL('../examples/knowledge-reliability/', import.meta.url);
  const parse = (name: string) => JSON.parse(readFileSync(new URL(name, example), 'utf8'));
  const result = await parseReliability(parse('reliability.json'), 'reliability.json');
  assert.ok('bundle' in result, JSON.stringify(result));
  const rules: Claim[] = parse('knowledge.json').records.filter((row: Claim) => row.kind === 'claim');
  const reply = expandRequiredRelations({ ...result.bundle, rules }, {
    action: 'action_03dd3207-61ea-4af9-b21d-73f31538435d', phase: 'confirm',
    conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: 'fixture' },
    expected: [{ id: 'confirm-limit', conditions: {} }],
  });
  assert.equal(reply.status, 'resolved');
  assert.deepEqual(reply.relations.map(row => row.id), ['confirm-before-persist', 'limit-rule']);
  assert.deepEqual(reply.rules.map(({ id, revision }) => [id, revision]), [['claim_eb128569-8afa-4d77-8fea-d6f47126a08f', 1]]);
});
