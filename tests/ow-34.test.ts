import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { production } from '../src/adapters/production/index.ts';
import { reviewImages } from './helpers/image-review.ts';

const entry = process.env.OW34_CORE_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1YAAAAASUVORK5CYII=', 'base64');
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function workspace(t: TestContext, project?: string, cleanup?: string) {
  const cwd = project ?? mkdtempSync(join(tmpdir(), '制品 工位-'));
  t.after(() => rmSync(cleanup ?? cwd, { force: true, recursive: true }));
  const write = (path: string, value: string | Buffer | object) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  const read = (path: string) => readFileSync(join(cwd, path), 'utf8');
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd, encoding: 'utf8', timeout: 15000 });
    assert.ok(result.stdout.startsWith('{'), result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  return { cwd, write, read, cli };
}

test('独立材料经过可选连接层生成并展开读者包，登记两端共享一个决定', t => {
  const { cwd, write, read, cli } = workspace(t);
  write('materials/工位.txt', '到货后先核对采购单号。');
  write('materials/示意.png', png);
  write('materials/内部清单.json', { owner: '内部数据' });
  write('.product-docs/inputs/production/receiving.json', {
    format: 'html', title: '到货确认', audience: { role: '仓管员', purpose: 'training' }, source: { type: 'materials', version: 'v1', text: 'materials/工位.txt',
      images: [{ path: 'materials/示意.png', label: '收货示意' }] },
  });
  assert.equal(cli('produce', 'preview', 'receiving').code, 'CONNECTOR_NOT_INSTALLED');
  assert.equal(cli('produce', 'install').status, 'completed');
  const preview = cli('produce', 'preview', 'receiving');
  assert.equal(preview.status, 'completed', JSON.stringify(preview));
  assert.match(read(preview.entry), /到货后先核对采购单号/);
  reviewImages(cwd, 'receiving', preview);
  const result = cli('produce', 'publish', 'receiving');
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(read(result.entry), /收货示意/);
  assert.deepEqual(readdirSync(join(cwd, dirname(result.entry))).sort(), ['images', 'index.html']);
  const files = execFileSync('tar', ['-tzf', '-'], { encoding: 'utf8', input: readFileSync(join(cwd, result.archive)) }).trim().split(/\r?\n/).sort();
  assert.deepEqual(files, ['images/' + sha(png) + '.png', 'index.html']);
  assert.equal(result.registration.question.items[0], 'work');
  assert.equal(cli('artifact', 'plan', 'receiving').question, null);
  assert.equal(cli('artifact', 'decide', 'receiving', 'approve', 'work').items[0].status, 'registered');
  assert.equal(cli('produce', 'publish', 'receiving').registration.items[0].status, 'registered');
  assert.doesNotMatch(read(result.entry), /内部数据|registered|artifact_/);
  const saved = readFileSync(join(cwd, result.archive));
  write(result.archive, '改写的归档');
  assert.equal(cli('produce', 'publish', 'receiving').code, 'DELIVERY_CHANGED');
  assert.equal(read(result.archive), '改写的归档');
  write(result.archive, saved);
  assert.equal(cli('produce', 'publish', 'receiving').registration.items[0].status, 'registered');
  assert.equal(cli('produce', 'uninstall').status, 'completed');
  assert.equal(cli('produce', 'publish', 'receiving').code, 'CONNECTOR_NOT_INSTALLED');
  assert.match(read(result.entry), /到货后先核对采购单号/);
  assert.equal(cli('artifact', 'list').artifacts.length, 1);
});

test('项目选集重查授权和业务依据，保留已经打开的旧版并按实际页登记', t => {
  const setup = fileURLToPath(new URL('../fixtures/ow-22/prepare.mjs', import.meta.url));
  const image = fileURLToPath(new URL('../fixtures/ow-22/receipt.png', import.meta.url));
  const { project } = JSON.parse(execFileSync(process.execPath, [setup, entry, image], { encoding: 'utf8' }));
  const { cli, read, write } = workspace(t, project, dirname(project));
  const create = (id: string, extra = {}) => write(`.product-docs/inputs/production/${id}.json`,
    { format: 'html', title: '新仓管员 · 采购到货确认', source: { type: 'selection' }, ...extra });
  cli('produce', 'install');
  create('training-v1');
  reviewImages(project, 'training-v1', cli('produce', 'preview', 'training-v1'));
  const published = cli('produce', 'publish', 'training-v1');
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const html = read(published.entry);
  assert.match(html, /按订单累计数量验收，最多超收 5%，按件向下取整/);
  assert.doesNotMatch(html, /agreement\.md|claim_|本轮实测|artifact_/);
  const receipt = cli('artifact', 'decide', 'training-v1', 'approve', 'work').items[0].receipt;
  assert.equal(receipt.references[0].page, 1);
  assert.equal(receipt.references[0].knowledge_revision, 1);
  create('training-v2', { artifact_id: receipt.id, title: '收货前的订单核对' });
  const preview = cli('produce', 'preview', 'training-v2');
  assert.equal(preview.status, 'completed');
  reviewImages(project, 'training-v2', preview);
  const grants = '.product-docs/selection-grants.json';
  const original = read(grants);
  write(grants, { grants: [] });
  const revoked = cli('produce', 'publish', 'training-v2');
  assert.equal(revoked.code, 'INPUT_CHANGED', JSON.stringify(revoked));
  assert.equal(revoked.cause.code, 'SELECTION_UNAVAILABLE_FOR_PRODUCTION');
  assert.equal(revoked.preview, preview.entry);
  assert.equal(read(published.entry), html);
  assert.equal(cli('artifact', 'history', receipt.id).revisions.length, 1);
  write(grants, original);
  const selectionFile = '.product-docs/inputs/select.json';
  const originalSelection = read(selectionFile);
  write(selectionFile, { ...JSON.parse(originalSelection), product_version: '2026.11' });
  assert.equal(cli('produce', 'publish', 'training-v2').code, 'INPUT_CHANGED');
  write(selectionFile, originalSelection);
  const agreement = read('agreement.md');
  write('agreement.md', agreement.replace('5%', '8%'));
  assert.equal(cli('produce', 'publish', 'training-v2').code, 'INPUT_CHANGED');
  write('agreement.md', agreement);
  const restored = cli('produce', 'publish', 'training-v2');
  assert.equal(restored.status, 'completed', JSON.stringify(restored));
  assert.equal(restored.registration.items[0].receipt.id, receipt.id);
  assert.equal(restored.registration.items[0].receipt.revision, 2);
  assert.equal(read(published.entry), html);
  cli('produce', 'uninstall');
  const selected = cli('select');
  assert.equal(selected.status, 'completed');
  assert.match(selected.reader.text, /最多超收 5%/);
  assert.equal(cli('media', 'receipt').status, 'completed');
  assert.equal(cli('overview').status, 'completed');
});

test('只登记一个新制作器即可交付测试格式，违规文件与断链可定位', async t => {
  const { cwd, write, read, cli } = workspace(t);
  const run = production([{
    format: 'worksheet', version: 'test-1', allow: path => path === 'work.txt',
    render(title, material) {
      return { entry: 'work.txt', files: [{ path: 'work.txt', bytes: Buffer.from(title + '\n' + material.text) }] };
    },
  }]);
  write('materials/reader.txt', '到货后先核对采购单号。');
  const prepare = (id: string, extra = {}) => write(`.product-docs/inputs/production/${id}.json`, {
    format: 'worksheet', title: '核对练习', restricted: ['仓库主管专用'], source: { type: 'materials', version: 'v1', text: 'materials/reader.txt' }, ...extra,
  });
  prepare('worksheet');
  assert.deepEqual(await run(cwd, ['install']), { status: 'completed', formats: ['worksheet'] });
  assert.equal((await run(cwd, ['preview', 'worksheet'])).status, 'completed');
  const final = await run(cwd, ['publish', 'worksheet']);
  assert.ok('entry' in final && final.entry);
  assert.equal(read(final.entry), '核对练习\n到货后先核对采购单号。');
  assert.equal(cli('artifact', 'decide', 'worksheet', 'skip', 'work').items[0].status, 'skipped');
  assert.deepEqual(cli('artifact', 'list').artifacts, []);
  write('materials/reader.txt', '工位流程已更新。');
  const changed = await run(cwd, ['publish', 'worksheet']);
  assert.ok('code' in changed && changed.code === 'INPUT_CHANGED');
  assert.equal(read(final.entry), '核对练习\n到货后先核对采购单号。');
  prepare('diagnostics');
  const bad = production([{
    format: 'worksheet', version: 'test-2', allow: path => path === 'index.html',
    render() {
      return { entry: 'index.html', files: [
        { path: 'index.html', bytes: Buffer.from('<meta name="generator" content="OntoWick">\n仓库主管专用\n<img src="lost.png"><a href="#old">打开</a>') },
        { path: 'publication.json', bytes: Buffer.from('{}') },
      ] };
    },
  }]);
  const rejected = await bad(cwd, ['preview', 'diagnostics']);
  assert.deepEqual('diagnostics' in rejected && rejected.diagnostics, [
    { code: 'OWNER_MARKER', file: 'index.html', line: 1 },
    { code: 'RESTRICTED_TERM', file: 'index.html', line: 2 },
    { code: 'IMAGE_MISSING', file: 'index.html', line: 3, reference: 'lost.png' },
    { code: 'REFERENCE_INVALID', file: 'index.html', line: 3, reference: '#old' },
    { code: 'FILE_NOT_ALLOWED', file: 'publication.json' },
    { code: 'INTERNAL_MANIFEST', file: 'publication.json' },
  ]);
  prepare('missing-image', { source: { type: 'materials', version: 'v1', text: 'materials/reader.txt',
    images: [{ path: 'materials/deleted.png', label: '订单图' }] } });
  assert.deepEqual(await run(cwd, ['preview', 'missing-image']), { status: 'blocked', code: 'MATERIAL_UNAVAILABLE',
    diagnostics: [{ code: 'IMAGE_MISSING', file: 'materials/deleted.png' }] });
});
