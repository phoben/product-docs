import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import warehouseFixture from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const agreement = new URL('../fixtures/ow-03/agreement.md', import.meta.url);
const id = 'claim_eb128569-8afa-4d77-8fea-d6f47126a08f';

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '规则 项目-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyFileSync(agreement, join(root, 'agreement.md'));
  return root;
}

function cli(root: string, status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, 'knowledge', ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function writeRequest(root: string, value: unknown) {
  const dir = join(root, '.product-docs/inputs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.json'), JSON.stringify(value));
}

function warehouse() {
  return { ...structuredClone(warehouseFixture), base_digest: null as string | null };
}

test('V01 通过 CLI 保存并按编号读回可追溯的普通 A 仓 5% 约定', t => {
  const root = project(t);
  writeRequest(root, warehouse());
  const saved = cli(root, 0, 'save');
  assert.equal(saved.schema_version, '2.0');
  assert.equal(saved.revision, 1);
  assert.match(saved.digest, /^[a-f0-9]{64}$/);
  const read = cli(root, 0, 'read', id);
  assert.equal(saved.digest, read.digest);
  assert.equal(read.models.core.version, '1.0');
  assert.equal(read.models.domains[0].version, '1.2');
  assert.match(read.models.core.digest, /^[a-f0-9]{64}$/);
  assert.match(read.models.domains[0].digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(read.record.conditions, { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: { mode: 'any' } });
  assert.deepEqual(read.normalized, { amount: '0.05', unit: 'ratio', base: 'ordered_quantity' });
  assert.equal(read.record.calculation.aggregation, 'order_cumulative');
  assert.equal(read.evidence[0].source_version, '2');
  assert.equal(read.evidence[0].path, 'agreement.md');
});

test('V02、V05 及无效候选定位对象并保留已采纳修订和输入', t => {
  const root = project(t);
  writeRequest(root, warehouse());
  const first = cli(root, 0, 'save');
  const frozen = readFileSync(join(root, 'docs/knowledge/revisions/0000000000000001.json'));
  const matrix: [string, string, (draft: ReturnType<typeof warehouse>) => void][] = [
    ['MISSING_BASIS', 'warehouse-A-overage', draft => { delete (draft.records[2] as any).value.base; }],
    ['MISSING_TYPE', 'warehouse-A-overage', draft => {
      delete (draft.records[2] as any).kind;
      delete (draft.records[2] as any).value.base;
      draft.records.splice(1, 1);
    }],
    ['INVALID_UNIT', 'warehouse-A-overage', draft => { (draft.records[2] as any).value.unit = 'piece'; }],
    ['DUPLICATE_ID', 'warehouse-A-overage', draft => { draft.records.push(draft.records[2]); }],
    ['UNKNOWN_PREDICATE', 'warehouse-A-overage', draft => { (draft.records[2] as any).predicate = 'wms:unknown'; }],
    ['EXTENSION_CONFLICT', 'wms:max_overage', draft => { draft.domains[0].predicates.push(draft.domains[0].predicates[0]); }],
    ['MODEL_REDEFINED', 'wms', draft => { draft.domains[0].predicates[0].qualifiers.warehouse.push('B'); }],
    ['EVIDENCE_MISSING', 'warehouse-A-overage', draft => { draft.records.splice(1, 1); }],
    ['MISSING_TARGET', 'warehouse-A-overage', draft => { draft.records.pop(); }],
  ];
  for (const [code, target, mutate] of matrix) {
    const draft = warehouse();
    draft.base_digest = first.digest;
    mutate(draft);
    writeRequest(root, draft);
    const rejected = cli(root, 1, 'save');
    assert.ok(rejected.diagnostics.some((item: { code: string; target: string }) => item.code === code && item.target === target), JSON.stringify(rejected));
    assert.equal(readFileSync(join(root, '.product-docs/inputs/knowledge.json'), 'utf8'), JSON.stringify(draft));
    assert.deepEqual(readFileSync(join(root, 'docs/knowledge/revisions/0000000000000001.json')), frozen);
  }
  assert.equal(cli(root, 0, 'read', id).digest, first.digest);
});

test('改名和同基数比率读回使用原编号，旧候选或换号不能覆盖', t => {
  const root = project(t);
  const draft = warehouse();
  writeRequest(root, draft);
  const first = cli(root, 0, 'save');
  const initial = cli(root, 0, 'read', id);

  const claim = draft.records[2] as ReturnType<typeof warehouse>['records'][number] & { value: { amount: string; unit: string } };
  draft.base_digest = first.digest;
  claim.name = 'A 仓累计超收限额';
  claim.revision = 2;
  claim.value.amount = '0.05';
  claim.value.unit = 'ratio';
  writeRequest(root, draft);
  const second = cli(root, 0, 'save');
  const current = cli(root, 0, 'read', id);
  assert.equal(second.revision, 2);
  assert.equal(current.record.id, initial.record.id);
  assert.equal(current.record.name, 'A 仓累计超收限额');
  assert.deepEqual(current.normalized, initial.normalized);
  assert.deepEqual(current.models, initial.models);
  assert.notEqual(current.digest, initial.digest);
  assert.equal(cli(root, 1, 'save').diagnostics[0].code, 'BASE_CHANGED');

  const replacement = 'claim_803d48dc-2b13-4d83-aec3-29598dfc8e73';
  draft.base_digest = second.digest;
  claim.id = replacement;
  draft.inventory[0].id = replacement;
  (draft.records[1] as any).supports = [replacement];
  writeRequest(root, draft);
  assert.equal(cli(root, 1, 'save').diagnostics[0].code, 'IDENTITY_CHANGED');
  assert.equal(cli(root, 0, 'read', id).digest, second.digest);
});

test('同一 CLI 可读旧资料，也可保存和读取没有仓储概念的项目', t => {
  const root = project(t);
  const legacy = join(root, 'legacy');
  const directory = join(legacy, 'docs/product');
  mkdirSync(directory, { recursive: true });
  // 使用经过基线验收的旧版真实资料结构。
  cpSync(new URL('../examples/generated-web/', import.meta.url), directory, { recursive: true });
  const before = readFileSync(join(directory, 'manifest.json'));
  const old = cli(legacy, 0, 'read');
  assert.equal(old.schema_version, '1.0');
  assert.ok(old.records.length > 0);
  assert.deepEqual(readFileSync(join(directory, 'manifest.json')), before);

  const second = warehouse();
  second.project_id = 'project_487f5405-eda6-4df1-8bf0-e89a720990e0';
  writeRequest(root, {
    ...second,
    domains: [{
      namespace: 'service', version: '1.0', requires: { core: '1.0' },
      predicates: [{ id: 'service:requires_review', subject_kind: 'action', range: 'boolean', cardinality: { min: 1, max: 1 }, qualifiers: { channel: ['web'] } }],
    }],
    inventory: [{ key: 'service-review', kind: 'claim', id }],
    records: [
      { ...second.records[0], name: '提交服务申请' },
      { ...second.records[1], name: '服务申请约定', source_id: 'service-agreement', path: 'service.md', locator: '网页申请', sha256: createHash('sha256').update('网页申请提交后必须审核。').digest('hex') },
      { ...second.records[2], name: '网页申请必须审核', key: 'service-review', predicate: 'service:requires_review', model_versions: { core: '1.0', service: '1.0' }, value: true, conditions: { channel: 'web' }, calculation: undefined },
    ],
  });
  writeFileSync(join(root, 'service.md'), '网页申请提交后必须审核。');
  cli(root, 0, 'save');
  const read = cli(root, 0, 'read', id);
  assert.deepEqual(read.models.domains.map((model: { namespace: string }) => model.namespace), ['service']);
  assert.equal(read.record.value, true);
  assert.equal(read.record.predicate, 'service:requires_review');
});

test('并发采纳只有一位写者成功，未发布文件和依据修复均不改已采纳修订', async t => {
  const root = project(t);
  const draft = warehouse();
  writeRequest(root, draft);
  const first = cli(root, 0, 'save');
  draft.base_digest = first.digest;
  writeRequest(root, draft);
  const execute = promisify(execFile);
  const save = () => execute(process.execPath, [entry, 'knowledge', 'save', '--json'], { cwd: root });
  const concurrent = await Promise.allSettled([save(), save()]);
  const winner = concurrent.find(result => result.status === 'fulfilled');
  const loser = concurrent.find(result => result.status === 'rejected');
  assert.equal(winner?.status, 'fulfilled');
  assert.equal(loser?.status, 'rejected');
  assert.equal(JSON.parse(loser.reason.stdout).diagnostics[0].code, 'BASE_CHANGED');
  const saved = JSON.parse(winner.value.stdout);
  assert.equal(saved.revision, 2);

  const folder = join(root, 'docs/knowledge/revisions');
  const published = join(folder, '0000000000000002.json');
  const orphan = join(folder, 'interrupted.tmp');
  writeFileSync(orphan, '{"schema_version":');
  const original = readFileSync(published);
  assert.equal(cli(root, 0, 'read', id).digest, saved.digest);

  writeFileSync(join(root, 'agreement.md'), '变更后的来源正文');
  assert.equal(cli(root, 1, 'read', id).diagnostics[0].code, 'EVIDENCE_CHANGED');
  copyFileSync(agreement, join(root, 'agreement.md'));
  assert.equal(cli(root, 0, 'read', id).digest, saved.digest);

  writeFileSync(published, original.toString().replace('普通 A 仓超收上限', '损坏的修订'));
  assert.equal(cli(root, 1, 'read', id).diagnostics[0].code, 'DIGEST_MISMATCH');
  assert.match(readFileSync(published, 'utf8'), /损坏的修订/);
  writeFileSync(published, original);
  assert.equal(cli(root, 0, 'read', id).digest, saved.digest);
  assert.equal(readFileSync(orphan, 'utf8'), '{"schema_version":');
});
