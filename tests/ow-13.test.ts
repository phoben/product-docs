import assert from 'node:assert/strict';
import test from 'node:test';
import { compareReceiptRules, evaluatePermission, evaluateReceipt, type Authorization, type HitPolicy, type ReceiptRule, type Scope } from '../src/core/knowledge/decisions.ts';

const start = '2026-12-01T00:00:00+08:00';
const expiry = '2026-12-13T00:00:00+08:00';
const scope: Scope = {
  warehouse: 'A', role: '收货员', configuration: '允许超收', supplier: ['甲', '乙'],
  time: { from: start, to: expiry },
};
const evidence = (id: string) => ({ id, revision: 1, source_id: 'ow-13-fixed-samples', source_version: '隔离样例-v1', locator: id });

function rule(id: string, amount: string, overrides: Partial<ReceiptRule> = {}): ReceiptRule {
  return {
    id, revision: 1, subject: '确认入库', predicate: 'wms:max_overage', definition: '1.2', perspective: 'required',
    scope, amount, unit: 'percent', basis: 'ordered_quantity', aggregation: 'order_cumulative',
    quantity_unit: 'piece', rounding: 'floor', comparison: '<=', evidence: [evidence(id)], ...overrides,
  };
}

test('A13/V04/V07：规则只在五个条件的实际交集内冲突，异仓和相邻有效期可并存', () => {
  const a = rule('上限 5%', '5');
  const b = rule('上限 10%', '10', { scope: {
    warehouse: ['A', 'B'], role: { mode: 'any' }, configuration: '允许超收', supplier: ['乙', '丙'],
    time: { from: '2026-12-05T00:00:00+08:00', to: null },
  } });
  const result = compareReceiptRules(a, b);
  assert.equal(result.status, 'conflict');
  assert.equal(result.code, 'RULE_CONFLICT');
  assert.deepEqual(result.intersection, {
    warehouse: ['A'], role: ['收货员'], configuration: ['允许超收'], supplier: ['乙'],
    time: { from: '2026-12-04T16:00:00.000Z', to: '2026-12-12T16:00:00.000Z' },
  });
  assert.deepEqual(result.refs, [a, b].map(({ id, revision, evidence }) => ({ id, revision, evidence })));
  assert.deepEqual(result.claims?.map(({ amount, unit }) => [amount, unit]), [['5', 'percent'], ['10', 'percent']]);
  for (const other of [
    { ...scope, warehouse: 'B' }, { ...scope, role: '审核员' }, { ...scope, configuration: '普通收货' },
    { ...scope, supplier: ['丙'] }, { ...scope, time: { from: expiry, to: null } },
  ]) {
    assert.equal(compareReceiptRules(a, { ...b, scope: other }).status, 'disjoint');
  }
  assert.equal(compareReceiptRules(a, { ...b, scope: { ...scope, supplier: undefined } }).status, 'unknown');
  assert.equal(compareReceiptRules(a, rule('比率', '0.05', { unit: 'ratio' })).status, 'equivalent');
  for (const dimension of ['basis', 'aggregation', 'quantity_unit', 'rounding', 'comparison'] as const) {
    const mismatch = compareReceiptRules(a, { ...b, [dimension]: undefined });
    assert.equal(mismatch.status, 'unknown');
    assert.deepEqual(mismatch.missing, [dimension]);
  }
  assert.equal(compareReceiptRules(a, { ...b, quantity_unit: 'box' }).status, 'unknown');
  assert.equal(compareReceiptRules(a, { ...b, perspective: 'implemented' }).status, 'deviation');
});

const receipt = {
  warehouse: 'A', role: '收货员', configuration: '允许超收', supplier: '乙', at: start,
  ordered: '100', received: '60', incoming: '50', unit: 'piece',
};
const policy = <T extends object>(detail: T) => ({ id: '命中策略', revision: 1, evidence: [evidence('决策表')], ...detail });

test('A13：四种命中策略均报告空档，重叠按明示策略裁决', () => {
  const a = rule('5%', '5'), b = rule('10%', '10');
  const unique = policy({ kind: 'Unique' } as const);
  const any = policy({ kind: 'Any' } as const);
  const first = policy({ kind: 'First', order: ['10%', '5%'] } as const);
  const collect = policy({ kind: 'Collect', aggregate: 'min' } as const);
  for (const strategy of [unique, any, first, collect] satisfies HitPolicy[]) {
    const gap = evaluateReceipt([a, b], strategy, { ...receipt, warehouse: 'B' });
    assert.equal(gap.status, 'unknown');
    assert.equal(gap.code, 'RULE_GAP');
  }
  assert.equal(evaluateReceipt([a, b], undefined, receipt).code, 'HIT_POLICY_MISSING');
  assert.equal(evaluateReceipt([a, b], unique, receipt).code, 'RULE_CONFLICT');
  assert.equal(evaluateReceipt([a, b], any, receipt).code, 'RULE_CONFLICT');
  assert.equal(evaluateReceipt([a, rule('比例', '0.05', { unit: 'ratio' })], any, receipt).status, 'rejected');
  const ordered = evaluateReceipt([a, b], first, receipt);
  assert.equal(ordered.status, 'allowed');
  assert.deepEqual(ordered.selected, ['10%']);
  assert.deepEqual(ordered.shadowed, ['5%']);
  const exception = { ...b, scope: { ...scope, supplier: '乙' } };
  assert.equal(evaluateReceipt([a, exception], first, receipt).status, 'allowed');
  assert.equal(evaluateReceipt([a, exception], first, { ...receipt, supplier: '甲' }).status, 'rejected');
  assert.equal(evaluateReceipt([a, b], { ...first, order: ['10%'] }, receipt).code, 'HIT_POLICY_INVALID');
  const aggregated = evaluateReceipt([a, b], collect, receipt);
  assert.equal(aggregated.status, 'rejected');
  assert.deepEqual(aggregated.selected, ['5%', '10%']);
  const collected = evaluateReceipt([a, b], { ...collect, aggregate: 'all' }, receipt);
  assert.equal(collected.status, 'collected');
  assert.deepEqual(collected.outcomes?.map(({ limit, status }) => [limit, status]), [['105', 'rejected'], ['110', 'allowed']]);
  const separateWarehouses = [a, { ...b, scope: { ...scope, warehouse: 'B' } }];
  assert.deepEqual(evaluateReceipt(separateWarehouses, unique, receipt).selected, ['5%']);
  assert.deepEqual(evaluateReceipt(separateWarehouses, unique, { ...receipt, warehouse: 'B' }).selected, ['10%']);
});

test('CQ-01/CQ-02：保留约定和实现的各自判断，累计以精确数量跨过边界', () => {
  const unique = policy({ kind: 'Unique' } as const);
  const required = rule('约定', '5');
  const implemented = rule('实现', '10', { perspective: 'implemented' });
  const probe = { ...receipt, received: '0', incoming: '106' };
  assert.equal(compareReceiptRules(required, implemented).status, 'deviation');
  assert.equal(evaluateReceipt([required], unique, probe).status, 'rejected');
  assert.equal(evaluateReceipt([implemented], unique, probe).status, 'allowed');
  const allowed = evaluateReceipt([implemented], unique, receipt);
  assert.equal(allowed.status, 'allowed');
  assert.deepEqual(allowed.outcomes, [{ id: '实现', limit: '110', counted: '110', status: 'allowed' }]);
  const denied = evaluateReceipt([implemented], unique, { ...receipt, incoming: '51' });
  assert.equal(denied.status, 'rejected');
  assert.deepEqual(denied.outcomes, [{ id: '实现', limit: '110', counted: '111', status: 'rejected' }]);
  assert.equal(evaluateReceipt([{ ...implemented, aggregation: undefined }], unique, receipt).status, 'unknown');
  assert.equal(evaluateReceipt([implemented], unique, { ...receipt, unit: 'box' }).status, 'unknown');
  assert.equal(evaluateReceipt([rule('小额', '10')], unique, { ...receipt, ordered: '19', received: '0', incoming: '20.5' }).status, 'rejected');
  assert.equal(evaluateReceipt([rule('小额', '10', { rounding: 'exact' })], unique,
    { ...receipt, ordered: '19', received: '0', incoming: '20.5' }).status, 'allowed');
});

test('CQ-03：只凭 A 仓临时授权无法判断 B 仓，完整且适用的默认拒绝才能判无权', () => {
  const person = { principal: '演示人员-01', action: '审核' };
  const reviewScope: Scope = { ...scope, role: '临时审核员', configuration: { mode: 'any' }, supplier: { mode: 'not_applicable' } };
  const grant = { ...person, id: 'A 仓临时授权', revision: 1, evidence: [evidence('授权单')], scope: reviewScope };
  const review = { ...person, warehouse: 'B', role: '临时审核员', configuration: '默认配置', supplier: { mode: 'not_applicable' } as const, at: start };
  const excerpt: Authorization = { listing_version: '授权清单-v1', grants: [grant] };
  const gap = evaluatePermission(excerpt, review);
  assert.equal(gap.status, 'unknown');
  assert.ok(gap.missing?.includes('coverage'));
  const verified = {
    ...person, scope: { ...reviewScope, warehouse: ['A', 'B'] }, revision: 1, evidence: [evidence('完整授权清单')],
  };
  const complete = {
    ...excerpt,
    coverage: { ...verified, id: '授权范围复核', listing_version: excerpt.listing_version, complete: true },
    default_deny: { ...verified, id: '无有效授权拒绝', evidence: [evidence('默认拒绝规则')] },
  };
  assert.equal(evaluatePermission({ ...complete, default_deny: undefined }, review).status, 'unknown');
  assert.equal(evaluatePermission({ ...complete, listing_version: '授权清单-v2' }, review).status, 'unknown');
  assert.equal(evaluatePermission({ ...complete, coverage: { ...complete.coverage, complete: false } }, review).status, 'unknown');
  assert.equal(evaluatePermission(complete, { ...review, warehouse: 'C' }).status, 'unknown');
  const denied = evaluatePermission(complete, review);
  assert.equal(denied.status, 'denied');
  assert.deepEqual(denied.refs.map(({ id }) => id), ['A 仓临时授权', '授权范围复核', '无有效授权拒绝']);
  assert.equal(evaluatePermission(excerpt, { ...review, warehouse: 'A' }).status, 'allowed');
  assert.equal(evaluatePermission(excerpt, { ...review, warehouse: 'A', principal: '演示人员-02' }).status, 'unknown');
  assert.equal(evaluatePermission(excerpt, { ...review, warehouse: 'A', at: expiry }).status, 'unknown');
  assert.equal(evaluatePermission({ ...complete, grants: [{ ...grant, scope: { ...reviewScope, warehouse: undefined } }] }, review).status, 'unknown');
  assert.deepEqual(evaluatePermission(complete, review), denied);
});
