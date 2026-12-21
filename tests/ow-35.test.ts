import assert from 'node:assert/strict';
import { reviewImages } from './helpers/image-review.ts';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const skill = fileURLToPath(new URL('../renderers/ontowick-markdown/', import.meta.url));
const image = fileURLToPath(new URL('../fixtures/ow-22/receipt.png', import.meta.url));
const core = fileURLToPath(new URL('../src/index.ts', import.meta.url));

function workspace(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), '手册 移交-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function invoke(cwd: string, script: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', timeout: 25_000 });
  assert.match(result.stdout, /^\{/, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test('只安装 Markdown 技能即可制作和搬移带图原文，原稿保留供增量维护', t => {
  const cwd = workspace(t);
  const installed = join(cwd, 'skills', 'ontowick-markdown');
  cpSync(skill, installed, { recursive: true });
  mkdirSync(join(cwd, '图片'));
  cpSync(image, join(cwd, '图片', '收货 示意.png'));
  const source = join(cwd, '原稿.md');
  const original = [
    '# 采购入库', '', '<!-- product-docs:begin submit -->', '## 提交入库单',
    '填写数量并提交，单据进入待审核。', '![提交结果](<图片/收货 示意.png>)', '<!-- product-docs:end submit -->',
    '', '<!-- reader:begin 仓管补充 -->', '交班时记下订单号。', '',
    '```html', '<input name="订单号" value="PO-123">', '```', '<!-- reader:end 仓管补充 -->',
    '', '<!-- reader:omit-begin 制作记录 -->', '本轮实测待补，见 .product-docs/receipt.json。', '<!-- reader:omit-end 制作记录 -->',
    '', '等待判读的旧段落。', '',
  ].join('\n');
  writeFileSync(source, original);
  writeFileSync(join(cwd, '制作.json'), JSON.stringify({ version: 'v1', text: '原稿.md', output: '发给仓管员',
    images: [{ path: '图片/收货 示意.png', label: '提交结果' }], restricted: ['主管专办入口'] }));
  const run = () => invoke(cwd, join(installed, 'build.mjs'), '制作.json');
  const pending = run();
  assert.equal(pending.code, 'READER_CHECK_FAILED', JSON.stringify(pending));
  assert.ok(pending.diagnostics.some((item: { code: string }) => item.code === 'UNCLASSIFIED_CONTENT'));
  assert.equal(readFileSync(source, 'utf8'), original);
  assert.ok(!readdirSync(cwd).includes('发给仓管员'));
  writeFileSync(source, original.replace('等待判读的旧段落。', ''));
  const result = run();
  assert.equal(result.status, 'completed', JSON.stringify(result));
  renameSync(join(cwd, '发给仓管员'), join(cwd, '接收目录'));
  const markdown = readFileSync(join(cwd, '接收目录', 'README.md'), 'utf8');
  assert.match(markdown, /交班时记下订单号/);
  assert.match(markdown, /<input name="订单号" value="PO-123">/);
  assert.doesNotMatch(markdown, /product-docs|reader:|本轮实测|等待判读/);
  const path = markdown.match(/!\[提交结果\]\((images\/[^)]+)\)/)?.[1];
  assert.ok(path);
  assert.deepEqual(readFileSync(join(cwd, '接收目录', path)), readFileSync(image));
  const revised = readFileSync(source, 'utf8').replace('填写数量并提交', '填写实收数量并提交');
  writeFileSync(source, revised);
  assert.equal(run().status, 'completed');
  assert.match(readFileSync(join(cwd, '发给仓管员', 'README.md'), 'utf8'), /填写实收数量并提交/);
  assert.match(readFileSync(join(cwd, '发给仓管员', 'README.md'), 'utf8'), /交班时记下订单号/);
  assert.equal(readFileSync(source, 'utf8'), revised);
  assert.match(readFileSync(join(cwd, '接收目录', 'README.md'), 'utf8'), /填写数量并提交/);
});

test('从固定版本岗位选集交付 Markdown，登记实际章节并在恢复授权后续跑', t => {
  const prepare = fileURLToPath(new URL('../fixtures/ow-22/prepare.mjs', import.meta.url));
  const setup = spawnSync(process.execPath, [prepare, core, image], { encoding: 'utf8', timeout: 25_000 });
  assert.match(setup.stdout, /^\{/, setup.stderr);
  const { project } = JSON.parse(setup.stdout);
  t.after(() => rmSync(dirname(project), { recursive: true, force: true }));
  const run = (...args: string[]) => invoke(project, core, ...args, '--json');
  const input = join(project, '.product-docs/inputs/production');
  mkdirSync(input, { recursive: true });
  writeFileSync(join(input, 'receiving.json'), JSON.stringify({
    format: 'markdown', title: '仓管员收货手册', source: { type: 'selection' }, restricted: ['主管专办入口'],
  }));
  assert.ok(run('produce', 'install').formats.includes('markdown'));
  const preview = run('produce', 'preview', 'receiving');
  assert.equal(preview.status, 'completed', JSON.stringify(preview));
  const grantsPath = join(project, '.product-docs/selection-grants.json');
  const grants = readFileSync(grantsPath);
  writeFileSync(grantsPath, '{"grants":[]}');
  assert.equal(run('produce', 'publish', 'receiving').code, 'INPUT_CHANGED');
  writeFileSync(grantsPath, grants);
  const selectionPath = join(project, '.product-docs/inputs/select.json');
  const selection = readFileSync(selectionPath, 'utf8');
  for (const changed of [{ product_version: '2026.11' }, { role: '仓库主管' }]) {
    writeFileSync(selectionPath, JSON.stringify({ ...JSON.parse(selection), ...changed }));
    assert.equal(run('produce', 'publish', 'receiving').code, 'INPUT_CHANGED');
  }
  writeFileSync(selectionPath, selection);
  reviewImages(project, 'receiving', preview);
  const published = run('produce', 'publish', 'receiving');
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const markdown = readFileSync(join(project, published.entry), 'utf8');
  assert.match(markdown, /按订单累计数量验收，最多超收 5%，按件向下取整/);
  assert.match(markdown, /!\[[^\]]+\]\(images\//);
  assert.doesNotMatch(markdown, /本轮实测|\.product-docs|主管专办入口|claim_|agreement\.md/);
  const receipt = run('artifact', 'decide', 'receiving', 'approve', 'work').items[0].receipt;
  assert.equal(receipt.references[0].knowledge_revision, 1);
  assert.ok(receipt.references[0].chapter);
  assert.ok(markdown.split('\n').includes('## ' + receipt.references[0].chapter));
});

test('读者检查拦截内部链接、制作说明、坏图及渲染后拼出的受限词', t => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, '制作.json'), JSON.stringify({
    version: 'v1', text: '原稿.md', output: '外发', restricted: ['主管专办入口'],
  }));
  const build = join(skill, 'build.mjs');
  for (const [text, code] of [
    ['详见 [生产文件](../private.md)。', 'REFERENCE_REVIEW_REQUIRED'],
    ['![收货图](图片/缺失.png)', 'IMAGE_MISSING'],
    ['本轮实测用的是备用账套。', 'MAINTENANCE_CONTENT'],
    ['前往主管**专办**入口。', 'RESTRICTED_TERM'],
    ['前往主管专办&#20837;口。', 'REFERENCE_REVIEW_REQUIRED'],
    ['\\`[内部](secret.md)`', 'REFERENCE_REVIEW_REQUIRED'],
  ]) {
    writeFileSync(join(cwd, '原稿.md'), '# 收货\n\n' + text);
    const result = invoke(cwd, build, '制作.json');
    assert.equal(result.code, 'READER_CHECK_FAILED', text + JSON.stringify(result));
    assert.ok(result.diagnostics.some((item: { code: string }) => item.code === code), JSON.stringify(result));
    assert.equal(readFileSync(join(cwd, '原稿.md'), 'utf8'), '# 收货\n\n' + text);
    assert.ok(!readdirSync(cwd).includes('外发'));
  }
});

test('授权选集中的原稿也保留正文块边界并提示作者复核块外文字', t => {
  const cwd = workspace(t);
  const original = '# 收货\n<!-- product-docs:begin receiving -->\n先核对订单号。\n<!-- product-docs:end receiving -->\n\n这段交给作者复核。\n';
  const source = join(cwd, '原稿.md');
  writeFileSync(source, original);
  const prepare = fileURLToPath(new URL('../fixtures/ow-22/prepare.mjs', import.meta.url));
  const setup = spawnSync(process.execPath, [prepare, core, image, source], { encoding: 'utf8', timeout: 25_000 });
  assert.match(setup.stdout, /^\{/, setup.stderr);
  const { project } = JSON.parse(setup.stdout);
  t.after(() => rmSync(dirname(project), { recursive: true, force: true }));
  const run = (...args: string[]) => invoke(project, core, ...args, '--json');
  const input = join(project, '.product-docs/inputs/production');
  mkdirSync(input, { recursive: true });
  writeFileSync(join(input, 'review.json'), JSON.stringify({
    format: 'markdown', title: '收货手册', source: { type: 'selection' },
  }));
  run('produce', 'install');
  const pending = run('produce', 'preview', 'review');
  assert.equal(pending.code, 'READER_CHECK_FAILED', JSON.stringify(pending));
  assert.deepEqual(pending.diagnostics, [{ code: 'UNCLASSIFIED_CONTENT', file: 'source', line: 6, section: 1 }]);
  assert.equal(readFileSync(source, 'utf8'), original);
});

test('项目原稿在对应步骤保留授权配图及人工补充', t => {
  const cwd = workspace(t);
  const source = join(cwd, '原稿.md');
  writeFileSync(source, [
    '# 收货', '<!-- product-docs:begin receiving -->', '先核对订单号。',
    '![订单界面](docs/knowledge/media/receipt.png)', '<!-- product-docs:end receiving -->',
    '', '<!-- reader:begin 工位补充 -->', '交班时记下订单号。', '<!-- reader:end 工位补充 -->',
  ].join('\n'));
  const prepare = fileURLToPath(new URL('../fixtures/ow-22/prepare.mjs', import.meta.url));
  const setup = spawnSync(process.execPath, [prepare, core, image, source], { encoding: 'utf8', timeout: 25_000 });
  assert.match(setup.stdout, /^\{/, setup.stderr);
  const { project } = JSON.parse(setup.stdout);
  t.after(() => rmSync(dirname(project), { recursive: true, force: true }));
  const run = (...args: string[]) => invoke(project, core, ...args, '--json');
  const input = join(project, '.product-docs/inputs/production');
  mkdirSync(input, { recursive: true });
  writeFileSync(join(input, 'manual.json'), JSON.stringify({
    format: 'markdown', title: '收货手册', source: { type: 'selection' },
  }));
  run('produce', 'install');
  const preview = run('produce', 'preview', 'manual');
  assert.equal(preview.status, 'completed', JSON.stringify(preview));
  const markdown = readFileSync(join(project, preview.entry), 'utf8');
  assert.match(markdown, /先核对订单号。\n!\[订单界面\]\(images\/[^)]+\)/);
  assert.match(markdown, /交班时记下订单号/);
  assert.doesNotMatch(markdown, /product-docs|reader:|docs\/knowledge/);
});
