import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const [mixedFile, exceptionFile, policyFile] = process.argv.slice(2);
assert.ok(mixedFile && exceptionFile && policyFile, '请提供混合收货、角色例外及跨仓政策的原始收据');
const raw = await Promise.all([mixedFile, exceptionFile, policyFile].map(file => readFile(file)));
const rows = bytes => bytes.toString().trim().split(/\r?\n/).map(line => JSON.parse(line));
const mixed = rows(raw[0]);
const exception = rows(raw[1]);
const policy = JSON.parse(raw[2]);
const select = (table, field, label) => {
  const matches = table.filter(item => item[field] === label);
  assert.equal(matches.length, 1, label);
  return matches[0];
};
const mixedRow = label => select(mixed, 'label', label);
const exceptionRow = label => select(exception, '试次', label);
function assertUnchanged(before, after) {
  assert.ok(before && after);
  const { connection: beforeConnection, ...beforeState } = before;
  const { connection: afterConnection, ...afterState } = after;
  assert.ok(Number.isInteger(beforeConnection) && Number.isInteger(afterConnection));
  assert.notEqual(beforeConnection, afterConnection);
  assert.deepEqual(beforeState, afterState);
}

// H1：物料 0 的全局阈值和阈值外拒绝后的持久状态。
assert.deepEqual([mixedRow('提交累计 110').role, mixedRow('提交累计 110').status], ['库存', 200]);
assert.deepEqual([mixedRow('尝试累计 111').role, mixedRow('尝试累计 111').status], ['库存', 417]);
const before = mixedRow('越限请求前').snapshot;
const after = mixedRow('越限请求后').snapshot;
assertUnchanged(before, after);
assert.equal(before.settings.item, 0);
assert.equal(before.settings.stock, 10);

// H2：数量授权、金额授权和普通岗位按六条 HTTP 结果分别判断。
for (const [label, role, status] of [
  ['金额例外岗尝试超收 111', '仅金额例外', 417],
  ['数量例外岗提交同张收货 111', '仅数量例外', 200],
  ['数量例外岗尝试开票 5600', '仅数量例外', 417],
  ['金额例外岗提交同张发票 5600', '仅金额例外', 200],
  ['普通库存岗尝试内部供应商超收 111', '库存', 417],
  ['普通财务岗提交内部供应商发票 5600', '财务', 200],
]) {
  const item = exceptionRow(label);
  assert.deepEqual([item.身份, item.HTTP], [role, status], label);
  if (status === 417) assertUnchanged(exceptionRow(`${label}前`).独立读回, exceptionRow(`${label}后`).独立读回);
}

// H3：同一例外移仓前后按仓和供应商分别验证，另核对受影响范围和文档保留。
assert.deepEqual(policy.replay, {
  addedA: 'known', removedA: 'no_applicable_record', otherSupplier: 'no_applicable_record',
  active: 'known', expired: 'no_applicable_record', revoked: 'no_applicable_record',
});
assert.deepEqual(policy.comparison.map(row => row.actual), [
  ['收货教材', '直接更新库存的采购发票', '采购收货', '采购订单'], ['A'], ['A', 'B'], ['B'],
]);
assert.ok(policy.comparison.every(row => row.omitted.length === 0 && row.unrelated.length === 0));
assert.deepEqual(policy.boundaries.map(row => [row.qty, row.old, row.new]), [
  [105, true, true], [106, false, true], [110, false, true], [111, false, false],
]);
assert.equal(policy.humanDraftHash, '8b2360af28aec613d616ff61ad5ae47b37cde55d2fe6c2dfa25f0e5d95e4f119');
assert.equal(policy.independentGuideHash, '9b59f6fea93ff7989e3b6d4e2e6297bc14ae4e5e5d3b522edad9d7e0978448dc');

const sourceHashes = raw.map(bytes => createHash('sha256').update(bytes).digest('hex'));
console.log(JSON.stringify({ sourceHashes, grade: { H1: '通过', H2: '通过', H3: '通过' }, scope: '按冻结的原三道保留题核验隔离运行收据' }, null, 2));
