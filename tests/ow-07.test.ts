import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fixture from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const entry = process.env.OW07_ENTRY ? resolve(process.env.OW07_ENTRY) : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const claimId = fixture.records[2].id;
const firstDay = '2026-12-01T00:00:00+08:00';
const businessDay = '2026-12-03T12:00:00+08:00';
const correctionDay = '2026-12-08T09:00:00+08:00';

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '历史 回放-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url), join(root, 'agreement.md'));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  return root;
}

function cli(root: string, code: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, 'knowledge', ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, code, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function request(root: string, value: unknown) {
  writeFileSync(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(value));
}

function replay(root: string, knownAt: string, supplier?: string, validAt = businessDay, id = claimId) {
  const conditions = supplier ? ['--conditions', JSON.stringify({ warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier })] : [];
  return cli(root, 0, 'replay', id, '--valid-at', validAt, '--known-at', knownAt, ...conditions);
}

test('1 日生效，5 日补录，8 日仅保留甲的适用依据，旧结论仍可回放', t => {
  const root = project(t);
  const original = structuredClone(fixture);
  original.domains[0].predicates[0].qualifiers.supplier.push('甲', '乙');
  request(root, original);
  const first = cli(root, 0, 'save');
  assert.equal(replay(root, businessDay, '乙').answer, 'unknown');
  const december6 = '2026-12-06T09:00:00+08:00';
  assert.equal(replay(root, december6, '乙').record.value.amount, '5');

  const correction = structuredClone(original);
  const previous = correction.records[2];
  const correctionText = '自 12 月 1 日起，普通 A 仓仅供应商甲的订单沿用 5% 超收上限。\n';
  writeFileSync(join(root, 'correction.md'), correctionText);
  correction.records[1] = { ...correction.records[1], revision: 2, name: '收货约定 v3', source_version: '3', path: 'correction.md',
    sha256: createHash('sha256').update(correctionText).digest('hex'), collected_at: correctionDay } as typeof correction.records[number];
  correction.records[2] = { ...previous, revision: 2, conditions: { ...previous.conditions!, supplier: '甲' },
    record_time: { from: correctionDay, to: null } } as typeof previous;
  request(root, { ...correction, base_digest: first.digest, submission_id: 'correct-supplier', dependencies: [], documents: [],
    scopes: [{ id: 'receipt', inventory_revision: 'inventory-1', sources: { agreement: '3' }, completeness: 'partial', pending: ['核对乙'] }] });
  assert.equal(cli(root, 0, 'submit').status, 'prepared');
  assert.equal(replay(root, correctionDay, '乙').record.value.amount, '5');
  const second = cli(root, 0, 'recover', 'correct-supplier', 'resume');
  assert.deepEqual(cli(root, 0, 'recover', 'correct-supplier', 'resume'), second);
  const old = replay(root, december6, '乙');
  assert.equal(old.digest, first.digest);
  assert.equal(old.record.revision, 1);
  assert.equal(old.record.record_time.to, correctionDay);
  assert.equal(old.evidence_trace.roots[0].source_version, '2');
  const corrected = replay(root, correctionDay, '甲');
  assert.equal(corrected.digest, second.digest);
  assert.equal(corrected.record.revision, 2);
  assert.equal(corrected.record.value.amount, '5');
  assert.equal(corrected.evidence_trace.roots[0].source_version, '3');
  assert.equal(replay(root, correctionDay, '乙').answer, 'unknown');
  assert.equal(replay(root, businessDay, '甲').answer, 'unknown');
});

test('按带时区时点比较半开区间，区分开放终点和未知有效期', t => {
  const root = project(t);
  const original = structuredClone(fixture);
  request(root, original);
  const first = cli(root, 0, 'save');
  const dec5 = '2026-12-05T01:00:00Z';
  assert.equal(replay(root, dec5, undefined, '2026-11-30T15:59:59.999Z').answer, 'unknown');
  assert.equal(replay(root, dec5, undefined, '2026-11-30T16:00:00Z').answer, 'known');
  assert.equal(replay(root, '2026-12-05T00:59:59.999Z').answer, 'unknown');
  assert.equal(replay(root, dec5, undefined, '2026-12-31T15:59:59.999Z').answer, 'known');
  assert.equal(replay(root, dec5, undefined, '2026-12-31T16:00:00Z').answer, 'unknown');
  assert.equal(cli(root, 1, 'replay', claimId, '--known-at', '2026-12-05T09:00:00').diagnostics[0].code, 'INVALID_TIME');
  assert.equal(cli(root, 1, 'replay', claimId, '--valid-at', '2026-02-30T09:00:00+08:00').diagnostics[0].code, 'INVALID_TIME');

  const open = structuredClone(original);
  const claim = open.records[2];
  open.records[2] = { ...claim, revision: 2, valid_time: { from: firstDay, to: null },
    record_time: { from: correctionDay, to: null } } as typeof claim;
  request(root, { ...open, base_digest: first.digest });
  const second = cli(root, 0, 'save');
  const future = '2028-12-01T09:00:00+08:00';
  assert.equal(replay(root, future, undefined, future).answer, 'known');

  const unknown = { ...open.records[2], revision: 3, valid_time: { state: 'unknown' },
    record_time: { from: '2026-12-09T09:00:00+08:00', to: null }, source_commit_at: firstDay, migrated_at: firstDay };
  request(root, { ...open, base_digest: second.digest, records: [...open.records.slice(0, 2), unknown] });
  cli(root, 0, 'save');
  assert.deepEqual(cli(root, 0, 'read', claimId).record.valid_time, { state: 'unknown' });
  assert.equal(replay(root, future, undefined, future).reason, 'valid_time_unknown');
  assert.equal(replay(root, future).reason, 'valid_time_unknown');
  assert.equal(replay(root, correctionDay).answer, 'known');
});

test('保留历史运行观察的构建和依据，修订缺口不能用草稿补齐', t => {
  const root = project(t);
  const original = structuredClone(fixture);
  const [action, agreement, rule] = original.records;
  const observationId = 'claim_91c35595-372a-4108-96cb-de520ba3b656';
  const receiptId = 'evidence_2c0b2906-d8cf-442f-b5d0-e6997201a7c8';
  const receiptFile = join(root, 'receipt.json');
  const receipt = JSON.stringify({ ordered: 100, received: 105, accepted: true, environment: 'fixture' });
  const fingerprint = createHash('sha256').update(receipt).digest('hex');
  writeFileSync(receiptFile, receipt);
  const run = { ...agreement, id: receiptId, source_id: 'sandbox-run', source_version: 'demo-build-1', path: 'receipt.json',
    locator: '/accepted', sha256: fingerprint, perspective: 'observed', supports: [observationId] };
  const observed = { ...rule, id: observationId, key: 'sample-receipt', predicate: 'wms:receipt_accepted',
    perspective: 'observed', value: true, evidence_ids: [receiptId] };
  const overage = original.domains[0].predicates[0];
  original.domains[0].predicates.push({ id: 'wms:receipt_accepted', subject_kind: 'action', range: 'boolean',
    cardinality: { min: 1, max: 1 }, qualifiers: overage.qualifiers } as typeof overage);
  original.inventory.push({ id: observationId, key: 'sample-receipt', kind: 'claim' });
  const firstRequest = { ...original, records: [action, agreement, rule, run, observed] };
  request(root, firstRequest);
  const first = cli(root, 0, 'save');
  const nextRule = { ...rule, revision: 2, name: '更新的收货约定', record_time: { from: correctionDay, to: null } };
  const secondRequest = { ...firstRequest, base_digest: first.digest, records: [action, agreement, nextRule, run, observed] };
  request(root, secondRequest);
  const second = cli(root, 0, 'save');
  request(root, { ...secondRequest, base_digest: second.digest });
  cli(root, 0, 'save');

  writeFileSync(receiptFile, JSON.stringify({ accepted: false, environment: 'current-draft' }));
  assert.equal(cli(root, 1, 'read', observationId).diagnostics[0].code, 'EVIDENCE_CHANGED');
  const result = replay(root, correctionDay, undefined, businessDay, observationId);
  assert.equal(result.answer, 'known');
  assert.equal(result.record.perspective, 'observed');
  assert.equal(result.record.value, true);
  assert.equal(result.digest, first.digest);
  const { source_version, locator, sha256 } = result.evidence_trace.roots[0];
  assert.deepEqual({ source_version, locator, sha256 }, { source_version: 'demo-build-1', locator: '/accepted', sha256: fingerprint });

  const middle = join(root, 'docs/knowledge/revisions/0000000000000002.json');
  renameSync(middle, middle + '.saved');
  const gap = replay(root, correctionDay);
  assert.equal(gap.reason, 'history_gap');
  assert.equal(gap.answer, 'unknown');
  assert.equal(gap.record, undefined);
  renameSync(middle + '.saved', middle);
  assert.equal(replay(root, correctionDay).digest, second.digest);
});
