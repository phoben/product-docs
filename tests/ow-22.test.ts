import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const cli = process.env.OW22_CORE_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1YAAAAASUVORK5CYII=', 'base64');
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const [action, evidence, claim] = warehouse.records;
const media = 'docs/knowledge/media/示意图/收货 单.png';
const document = '普通 A 仓按订单累计数量验收，最多超收 5%，按件向下取整。\n';
const independent = '到货后先核对采购单号。\n';
const retired = { ...action, id: 'action_00000000-0000-4000-8000-000000000031', lifecycle: 'retired' };
const request = { scope: 'receiving', role: '仓管员', purpose: 'training', language: 'zh-CN', product_version: '2026.12',
  revision: 1, valid_at: '2026-12-12T11:00:00Z', known_at: '2026-12-12T11:00:00Z', targets: [claim.id] };

function run(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(join(root, 'no-renderers.mjs')).href, cli, ...args, '--json'],
    { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.ok(result.stdout.startsWith('{'), result.stdout + result.stderr);
  return { exit: result.status, data: JSON.parse(result.stdout) };
}

function write(root: string, path: string, value: Buffer | string | object) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
}

function project(t: TestContext, scenario?: 'retired' | 'conflict') {
  const root = mkdtempSync(join(tmpdir(), '授权 选集-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, 'agreement.md', readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url)));
  write(root, media, png);
  write(root, 'no-renderers.mjs', `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) {
      if (['playwright', 'pptxgenjs', 'pdfjs-dist'].includes(name.split('/')[0])) throw Error('验收目录没有安装制作器依赖');
      return next(name, context);
    } });
  `);
  const conflict = { ...claim, id: 'claim_00000000-0000-4000-8000-000000000035', key: 'private-claim',
    name: '内部竞争规则', value: { ...claim.value, amount: '8' }, evidence_ids: ['evidence_00000000-0000-4000-8000-000000000035'] };
  const secret = { ...evidence, id: conflict.evidence_ids[0], path: 'private.md', locator: '私有定位',
    supports: [conflict.id], sha256: sha('内部材料') };
  if (scenario === 'conflict') write(root, secret.path, '内部材料');
  write(root, '.product-docs/inputs/knowledge.json', { ...warehouse, submission_id: 'receiving',
    records: [...warehouse.records, ...(scenario === 'retired' ? [retired] : scenario === 'conflict' ? [conflict, secret] : [])],
    inventory: [...warehouse.inventory, ...(scenario === 'conflict' ? [{ id: conflict.id, key: conflict.key, kind: 'claim' }] : [])],
    scopes: [{ id: request.scope, inventory_revision: 'v1', sources: { [evidence.source_id!]: evidence.source_version },
      completeness: 'complete', pending: [] }],
    dependencies: [{ kind: 'direct', owner: { id: claim.id, revision: 1 },
      target: { id: scenario === 'retired' ? retired.id : evidence.id, revision: 1 },
      reason: '上游依赖', valid_time: { from: request.valid_at, to: null } }],
    documents: [{ id: 'training', draft_path: null, proposed: document }, { id: 'order', draft_path: null, proposed: independent }],
  });
  assert.equal(run(root, 'knowledge', 'submit').data.status, 'prepared');
  const published = run(root, 'knowledge', 'publish', 'receiving');
  assert.equal(published.data.status, 'completed');
  const { targets: _targets, ...binding } = request;
  write(root, '.product-docs/selection-grants.json', { grants: [{ ...binding, digest: published.data.digest,
    records: [action, evidence, claim, ...(scenario === 'retired' ? [retired] : [])].map(({ id, revision }) => ({ id, revision })),
    items: [{ target: claim.id, questions: ['CQ-01'], document: 'training', sha256: sha(document),
      images: [{ id: 'receipt', path: media, sha256: sha(png), label: '收货示意图' }] },
    { target: action.id, document: 'order', sha256: sha(independent), images: [] }],
  }] });
  write(root, '.product-docs/inputs/select.json', request);
  return root;
}

test('纯核心按受众冻结正文和图片，导出目录可独立交给外部技能', t => {
  const root = project(t);
  const result = run(root, 'select', 'export');
  assert.equal(result.exit, 0, JSON.stringify(result.data));
  const { reader_directory, internal } = result.data;
  assert.equal(internal.revision, 1);
  assert.equal(internal.models.domains[0].version, '1.2');
  assert.equal(internal.items[0].sources[0].path, 'agreement.md');
  const reader = readFileSync(join(root, reader_directory, '材料.txt'), 'utf8');
  assert.match(reader, /按订单累计数量验收，最多超收 5%，按件向下取整/);
  assert.doesNotMatch(reader, /agreement\.md|claim_|2026\.12/);
  const image = reader.match(/images\/[0-9a-f]{64}\.png/)?.[0];
  assert.ok(image);
  assert.deepEqual(readFileSync(join(root, reader_directory, image)), png);
  assert.equal(run(root, 'media', 'receipt').data.image.path, image);
});

test('授权的问题号和对象号命中同一份材料', t => {
  const root = project(t);
  const byObject = run(root, 'select').data.reader;
  write(root, '.product-docs/inputs/select.json', { ...request, targets: ['CQ-01', claim.id] });
  const byQuestion = run(root, 'select').data;
  assert.equal(byQuestion.status, 'completed');
  assert.deepEqual(byQuestion.reader, byObject);
  assert.equal(byQuestion.internal.items.length, 1);
});

test('已停用的必需依赖阻断相关正文，其余材料仍可读取', t => {
  const root = project(t, 'retired');
  write(root, '.product-docs/inputs/select.json', { ...request, targets: [claim.id, action.id] });
  const { data } = run(root, 'select');
  assert.equal(data.status, 'partial');
  assert.equal(data.reader.text, independent);
  assert.deepEqual(data.reader.images, []);
  assert.deepEqual(data.internal.diagnostics, [{ target: claim.id, code: 'DEPENDENCY_UNAVAILABLE' }]);
  assert.ok(!JSON.stringify(data).includes(retired.id));
});

test('冲突材料或缺少授权的迁移范围不能进入成品，也不会返回内部定位', t => {
  const root = project(t, 'conflict');
  write(root, '.product-docs/inputs/select.json', { ...request, targets: [claim.id, action.id, '内部竞争规则'] });
  const { data } = run(root, 'select');
  assert.equal(data.status, 'partial');
  assert.equal(data.reader.text, independent);
  assert.deepEqual(data.internal.diagnostics, [
    { target: claim.id, code: 'DEPENDENCY_UNAVAILABLE' }, { code: 'CONTENT_UNAVAILABLE' },
  ]);
  assert.doesNotMatch(JSON.stringify(data), /private|私有定位|内部竞争规则/);
  assert.deepEqual(run(root, 'media', 'receipt').data, { status: 'blocked', code: 'MEDIA_UNAVAILABLE' });
});

test('换版本、语言、受众或范围不能沿用旧授权，缺素材和依据变化可定位并恢复', t => {
  const root = project(t);
  for (const patch of [{ role: '访客' }, { language: 'en' }, { product_version: '2026.11' }, { revision: 2 }, { scope: '另一个范围' }]) {
    write(root, '.product-docs/inputs/select.json', { ...request, ...patch });
    assert.deepEqual(run(root, 'select', 'export'), { exit: 1, data: { status: 'blocked', code: 'SELECTION_NOT_AUTHORIZED' } });
  }
  write(root, '.product-docs/inputs/select.json', { ...request, targets: [claim.id, action.id] });
  rmSync(join(root, media));
  const partial = run(root, 'select').data;
  assert.equal(partial.status, 'partial');
  assert.equal(partial.reader.text, independent);
  assert.deepEqual(partial.reader.images, []);
  assert.deepEqual(partial.internal.diagnostics, [{ target: claim.id, code: 'IMAGE_UNAVAILABLE', location: 'training/images/receipt' }]);
  write(root, media, png);
  assert.equal(run(root, 'select').data.status, 'completed');
  const grantsFile = '.product-docs/selection-grants.json';
  const originalGrant = readFileSync(join(root, grantsFile));
  const restricted = JSON.parse(originalGrant.toString());
  restricted.grants[0].records = restricted.grants[0].records.filter(({ id }: { id: string }) => id !== evidence.id);
  write(root, grantsFile, restricted);
  const unauthorized = run(root, 'select').data;
  assert.equal(unauthorized.reader.text, independent);
  assert.deepEqual(unauthorized.internal.diagnostics, [{ target: claim.id, code: 'DEPENDENCY_UNAVAILABLE' }]);
  assert.doesNotMatch(JSON.stringify(unauthorized), /agreement\.md|收货约定/);
  write(root, grantsFile, originalGrant);
  const original = readFileSync(join(root, 'agreement.md'));
  write(root, 'agreement.md', '待复核的新版本');
  const changed = run(root, 'select').data;
  assert.equal(changed.reader.text, independent);
  assert.deepEqual(changed.internal.diagnostics, [{ target: claim.id, code: 'EVIDENCE_CHANGED', location: 'agreement.md#普通 A 仓收货约定' }]);
  write(root, 'agreement.md', original);
  assert.equal(run(root, 'select').data.status, 'completed');
});
