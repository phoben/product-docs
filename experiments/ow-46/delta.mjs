import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import sample from '../../fixtures/ow-03/warehouse.json' with { type: 'json' };

const [projectArg, entryArg = 'dist/index.js'] = process.argv.slice(2);
assert.ok(projectArg, '请指定尚未建立 OntoWick 知识的 ERPNext 隔离工作树');
const project = resolve(projectArg);
const entry = resolve(entryArg);
const sha = '835041c951e2b8e33c6c8c7362a16b704d6232ec';
const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), sha);
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
const dir = join(project, '.product-docs/inputs');
mkdirSync(dir, { recursive: true });
const hash = value => createHash('sha256').update(value).digest('hex');
const call = (...args) => {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], {
    cwd: project, encoding: 'utf8', maxBuffer: 192 * 1024 * 1024,
  });
  assert.equal(result.status, 0, String(result.error ?? (result.stderr || result.stdout)).slice(0, 1800));
  return JSON.parse(result.stdout);
};
const path = 'ow46-policy.md';
const draft = 'docs/product/ow46-guide.md';
const manual = '人工补充：异常收货须联系当班仓管并记录处理工单。';
const independent = '# 独立教材\n盘点时核对库存账和货位实物。\n';
const interval = { from: '2026-01-01T00:00:00Z', to: null };
const end = '2026-12-30T00:00:00Z';
const guidance = limit => '# 试验收货指引\n\n<!-- product-docs:begin limit -->\n普通收货上限 ' + limit + '%。\n<!-- product-docs:end limit -->\n';
const policy = (limit, warehouse, withdrawn = false) => [
  '# OW-46 隔离验收政策',
  '普通收货上限 ' + limit + '%',
  warehouse ? '供应商甲仓库 ' + warehouse + ' 上限 20%，截止 ' + end + (withdrawn ? '，已撤销' : '') : '',
].filter(Boolean).join('\n') + '\n';
const feature = (n, name) => ({ schema_version: '2.0', kind: 'feature',
  id: 'feature_00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
  domain: 'wms', name, revision: 1, lifecycle: 'active',
});
const owners = ['采购订单', '采购收货', '直接更新库存的采购发票', '收货教材', '财务金额', '独立教材',
  'A 仓例外集合', 'B 仓例外集合'].map((name, i) => feature(i + 1, name));
const [action, evidence, claim] = sample.records;
const exceptionId = 'claim_00000000-0000-4000-8000-000000000046';
const domains = structuredClone(sample.domains);
domains[0].predicates[0].qualifiers.warehouse.push('B');
domains[0].predicates[0].qualifiers.supplier.push('甲', '乙');
const pin = ({ id, revision }) => ({ id, revision });
const draftFile = join(project, draft);
mkdirSync(join(draftFile, '..'), { recursive: true });
writeFileSync(join(project, path), policy(5));
const run = call('run', 'create');
const sources = run.task.source_versions;
const scopes = ['A', 'B'].map(id => ({ id, inventory_revision: 'ow46-069cee7', sources,
  completeness: 'complete', pending: [],
}));
const collections = scopes.map(({ id }, i) => ({
  kind: 'collection', owner: pin(owners[6 + i]), scope_id: id,
  sources, object_kind: 'claim', conditions: { supplier: '甲', warehouse: id }, results: [],
  valid_time: interval, reason: '查对应仓的供应商甲例外',
}));
let baseDigest = null;
const publish = (revision, limit, location, withdrawn = false) => {
  const text = policy(limit, location, withdrawn);
  writeFileSync(join(project, path), text);
  const current = {
    ...claim, revision: Math.min(revision, 2), name: '隔离政策普通收货上限',
    value: { ...claim.value, amount: String(limit) },
    conditions: { ...claim.conditions, supplier: '乙' }, valid_time: interval,
    record_time: { from: '2026-12-0' + Math.min(revision, 2) + 'T00:00:00Z', to: null },
  };
  const exception = {
    ...claim, id: exceptionId, revision: revision - 1, key: 'supplier-a-exception',
    name: '隔离政策供应商甲超收例外', value: { ...claim.value, amount: '20' },
    conditions: { ...claim.conditions, warehouse: location, supplier: '甲' },
    valid_time: { ...interval, to: end }, lifecycle: withdrawn ? 'retired' : 'active',
    record_time: { from: '2026-12-0' + revision + 'T00:00:00Z', to: null },
  };
  const supports = [current.id, ...(location ? [exception.id] : [])];
  const basis = { ...evidence, revision, path, locator: 'OW-46 隔离验收政策',
    source_id: run.source.source_id, source_version: 'ow46-policy-' + revision,
    sha256: hash(text), supports, method: '隔离政策实验',
  };
  const inventory = [current, ...(location ? [exception] : [])].map(({ id, key, kind }) => ({ id, key, kind }));
  const documents = revision <= 2 ? [
    { id: 'guide', draft_path: revision === 1 ? null : draft, proposed: guidance(limit) },
    ...(revision === 1 ? [{ id: 'independent', draft_path: null, proposed: independent }] : []),
  ] : undefined;
  const data = { ...sample, domains, base_digest: baseDigest, submission_id: 'ow46-policy-' + revision,
    records: [action, basis, current, ...owners, ...(location ? [exception] : [])], inventory, scopes, documents,
    dependencies: [...collections, ...owners.slice(0, 4).map(owner => ({
      kind: 'direct', owner: pin(owner), target: pin(current), valid_time: interval, reason: '使用普通收货口径',
    }))],
  };
  writeFileSync(join(dir, 'knowledge.json'), JSON.stringify(data));
  const preview = call('knowledge', 'submit');
  assert.equal(preview.status, 'prepared');
  baseDigest = call('knowledge', 'publish', data.submission_id).digest;
  return preview.diff.impact?.causes ?? [];
};
publish(1, 5);
writeFileSync(draftFile, guidance(5) + '\n' + manual + '\n');
const before = readFileSync(draftFile);
const knownAt = '2026-12-05T12:00:00Z';
const beforeExpiry = '2026-12-29T23:59:59Z';
const replay = (at, known, conditions) => call('knowledge', 'replay', exceptionId, '--valid-at', at, '--known-at', known,
  ...(conditions ? ['--conditions', JSON.stringify(conditions)] : []));
const condition = (warehouse, supplier = '甲') => ({ warehouse, supplier, warehouse_type: 'ordinary', policy: 'allow_overage' });
const changed = publish(2, 10, 'A');
const addedA = replay(beforeExpiry, knownAt, condition('A'));
assert.equal(addedA.answer, 'known');
assert.equal(addedA.record.value.amount, '20');
const moved = publish(3, 10, 'B');
const removedA = replay(beforeExpiry, knownAt, condition('A'));
const otherSupplier = replay(beforeExpiry, knownAt, condition('B', '乙'));
assert.equal(removedA.reason, 'no_applicable_record');
assert.equal(otherSupplier.reason, 'no_applicable_record');
const active = replay(beforeExpiry, knownAt, condition('B'));
const expired = replay(end, knownAt);
assert.equal(active.answer, 'known');
assert.equal(active.record.conditions.warehouse, 'B');
assert.equal(expired.reason, 'no_applicable_record');
const withdrawn = publish(4, 10, 'B', true);
const revoked = replay(beforeExpiry, knownAt);
assert.equal(revoked.reason, 'no_applicable_record');

const scopeChanges = causes => [...new Set(causes.filter(cause => cause.changed === exceptionId && cause.kind === 'collection')
  .map(cause => cause.scope))].sort();
const compare = (actual, independent) => ({
  actual, independent, omitted: independent.filter(value => !actual.includes(value)),
  unrelated: actual.filter(value => !independent.includes(value)),
});
// 从公开调用点重查，分别复核收货单与更新库存的发票，不能从知识图读取预期调用方。
const candidates = git('grep', '-l', '-F', '"overflow_type": "receipt"', sha, '--', 'erpnext').split('\n');
const callers = candidates.filter(path => /"target_dt": "Purchase Order Item"[^{}]*"overflow_type": "receipt"/.test(git('show', path)));
assert.equal(callers.length, 2);
const expectedAreas = ['采购订单', '采购收货', '直接更新库存的采购发票', '收货教材'].sort();
const actualAreas = [...new Set(changed.filter(cause => cause.changed === claim.id && cause.kind === 'direct')
  .flatMap(cause => cause.affected.map(item => owners.find(owner => owner.id === item.id)?.name).filter(Boolean)))].sort();
const review = call('knowledge', 'read');
const guide = review.documents.find(item => item.id === 'guide').markdown;
assert.deepEqual(readFileSync(draftFile), before);
assert.equal(guide, guidance(10) + '\n' + manual + '\n');
assert.equal(review.documents.find(item => item.id === 'independent').markdown, independent);
const boundaries = [105, 106, 110, 111].map(qty => ({ qty, old: qty <= 105, new: qty <= 110 }));
const comparison = [
  compare(actualAreas, expectedAreas), compare(scopeChanges(changed), ['A']),
  compare(scopeChanges(moved), ['A', 'B']), compare(scopeChanges(withdrawn), ['B']),
];
console.log(JSON.stringify({ sha, snapshot: run.source.snapshot_id, candidates, callers, boundaries, comparison,
  replay: { addedA: addedA.answer, removedA: removedA.reason, otherSupplier: otherSupplier.reason,
    active: active.answer, expired: expired.reason, revoked: revoked.reason },
  humanDraftHash: hash(before), adoptedGuideHash: hash(guide), independentGuideHash: hash(independent) }, null, 2));
assert.ok(comparison.every(row => row.omitted.length === 0 && row.unrelated.length === 0));
