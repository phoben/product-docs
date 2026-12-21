import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { reviewImages } from './helpers/image-review.ts';

const core = process.env.OW36_CORE_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const skill = fileURLToPath(new URL('../renderers/manual-site/', import.meta.url));
const screenshot = fileURLToPath(new URL('../fixtures/ow-22/receipt.png', import.meta.url));

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '离线手册 验收-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('仅复制网页技能即可用普通文本和截图构建导航与双语索引', t => {
  const root = temp(t);
  cpSync(skill, join(root, '技能'), { recursive: true });
  writeFileSync(join(root, '操作.txt'), '## 核对采购单\n在 Receiving 页面核对采购单号。\n\n## 确认入库\n核对数量后提交。');
  copyFileSync(screenshot, join(root, '收货.png'));
  writeFileSync(join(root, '内部.txt'), '主管审计密语');
  writeFileSync(join(root, '手册.json'), JSON.stringify({
    title: '仓管员操作手册', text: '操作.txt', images: [{ path: '收货.png', label: '采购入库页' }],
  }));
  const args = [join(root, '技能', 'site.mjs'), 'build', '手册.json', '读者'];
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const html = readFileSync(join(root, '读者', 'index.html'), 'utf8');
  assert.match(html, /<a href="#section-1">核对采购单<\/a>/);
  assert.match(html, /<img [^>]*alt="采购入库页"/);
  const index = JSON.parse(readFileSync(join(root, '读者', 'search-index.json'), 'utf8'));
  assert.equal(index[0].id, 'section-1');
  assert.equal(index[0].title, '核对采购单');
  assert.match(index[0].text, /Receiving/);
  assert.match(index[1].title, /确认入库/);
  assert.doesNotMatch(html + JSON.stringify(index), /主管审计密语|内部\.txt/);
  assert.deepEqual(readdirSync(join(root, '读者')).sort(), ['favicon.png', 'images', 'index.html', 'search-index.json', 'search.js', 'site.css']);
  assert.deepEqual(readFileSync(join(root, '读者', 'images', readdirSync(join(root, '读者', 'images'))[0])), readFileSync(screenshot));
  assert.equal(spawnSync(process.execPath, args, { cwd: root }).status, 1);
  assert.equal(readFileSync(join(root, '读者', 'index.html'), 'utf8'), html);
  writeFileSync(join(root, '手册.json'), JSON.stringify({
    title: '仓管员操作手册', text: '内部.txt', restricted: ['主管审计密语'],
  }));
  const restricted = spawnSync(process.execPath, [...args.slice(0, -1), '受阻版'], { cwd: root, encoding: 'utf8' });
  assert.match(restricted.stderr, /材料包含内部标记或受限词：内部.txt/);
  assert.ok(!readdirSync(root).includes('受阻版'));
});

test('选集按授权制作并发布网页，索引和归档仅含读者材料', t => {
  const setup = fileURLToPath(new URL('../fixtures/ow-22/prepare.mjs', import.meta.url));
  const { project } = JSON.parse(execFileSync(process.execPath, [setup, core, screenshot], { encoding: 'utf8' }));
  t.after(() => rmSync(dirname(project), { recursive: true, force: true }));
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [core, ...args, '--json'], { cwd: project, encoding: 'utf8' }));
  mkdirSync(join(project, '.product-docs', 'inputs', 'production'), { recursive: true });
  const request = (id: string, title: string) => writeFileSync(join(project, '.product-docs', 'inputs', 'production', id + '.json'),
    JSON.stringify({ format: 'site', title, source: { type: 'selection' }, restricted: ['仅主管可见', '本轮实测'] }));
  assert.ok(cli('produce', 'install').formats.includes('site'));
  request('guide', '普通仓采购入库');
  const preview = cli('produce', 'preview', 'guide');
  assert.equal(preview.status, 'completed');
  const unreviewed = spawnSync(process.execPath, [core, 'produce', 'publish', 'guide', '--json'], { cwd: project, encoding: 'utf8' });
  assert.equal(JSON.parse(unreviewed.stdout).code, 'IMAGE_REVIEW_REQUIRED', unreviewed.stdout);
  assert.throws(() => readdirSync(join(project, 'build/product-docs/works/guide')), { code: 'ENOENT' });
  assert.equal(preview.image_review.role, '仓管员');
  assert.equal(preview.image_review.purpose, 'training');
  assert.equal(preview.image_review.images[0].sha256, createHash('sha256').update(readFileSync(screenshot)).digest('hex'));
  const attempt = (id = 'guide') => JSON.parse(spawnSync(process.execPath,
    [core, 'produce', 'publish', id, '--json'], { cwd: project, encoding: 'utf8' }).stdout);
  reviewImages(project, 'guide', preview, 'rejected');
  assert.equal(attempt().code, 'IMAGE_REVIEW_REJECTED');
  writeFileSync(join(project, '.product-docs/inputs/production/guide.image-review.json'), '{');
  assert.equal(attempt().code, 'IMAGE_REVIEW_REQUIRED');
  reviewImages(project, 'guide', preview);
  const sourceImage = join(project, 'docs/knowledge/media/receipt.png');
  const originalImage = readFileSync(sourceImage);
  writeFileSync(sourceImage, Buffer.concat([originalImage, Buffer.from('替换')]));
  assert.equal(attempt().code, 'INPUT_CHANGED');
  writeFileSync(sourceImage, originalImage);
  const selectFile = join(project, '.product-docs', 'inputs', 'select.json');
  const original = readFileSync(selectFile, 'utf8');
  writeFileSync(selectFile, JSON.stringify({ ...JSON.parse(original), role: '未经授权的岗位' }));
  const denied = spawnSync(process.execPath, [core, 'produce', 'publish', 'guide', '--json'], { cwd: project, encoding: 'utf8' });
  assert.equal(JSON.parse(denied.stdout).code, 'INPUT_CHANGED');
  assert.equal(JSON.parse(denied.stdout).preview, preview.entry);
  assert.match(readFileSync(join(project, preview.entry), 'utf8'), /最多超收 5%/);
  writeFileSync(selectFile, original);
  const grantsFile = join(project, '.product-docs/selection-grants.json');
  const originalGrant = readFileSync(grantsFile, 'utf8');
  writeFileSync(grantsFile, '{"grants":[]}');
  assert.equal(attempt().code, 'INPUT_CHANGED');
  const otherGrant = JSON.parse(originalGrant);
  otherGrant.grants[0].role = '审核员';
  writeFileSync(grantsFile, JSON.stringify(otherGrant));
  writeFileSync(selectFile, JSON.stringify({ ...JSON.parse(original), role: '审核员' }));
  assert.equal(attempt().code, 'INPUT_CHANGED');
  request('auditor', '普通仓采购入库');
  const auditor = cli('produce', 'preview', 'auditor');
  assert.equal(auditor.image_review.role, '审核员');
  reviewImages(project, 'auditor', { image_review: { ...auditor.image_review, role: preview.image_review.role } });
  assert.equal(attempt('auditor').code, 'IMAGE_REVIEW_REQUIRED');
  reviewImages(project, 'auditor', { image_review: { ...auditor.image_review, purpose: 'operations' } });
  assert.equal(attempt('auditor').code, 'IMAGE_REVIEW_REQUIRED');
  reviewImages(project, 'auditor', auditor);
  otherGrant.grants[0].items[0].questions.push('新增别名');
  writeFileSync(grantsFile, JSON.stringify(otherGrant));
  assert.equal(attempt('auditor').code, 'IMAGE_REVIEW_REQUIRED');
  writeFileSync(selectFile, original);
  writeFileSync(grantsFile, originalGrant);
  const result = cli('produce', 'publish', 'guide');
  assert.equal(result.status, 'completed', JSON.stringify(result));
  const archive = join(project, result.archive);
  const files = execFileSync('tar', ['-tzf', '-'], { encoding: 'utf8', input: readFileSync(archive) }).trim().split(/\r?\n/).sort();
  assert.deepEqual([files[0], ...files.slice(2)], ['favicon.png', 'index.html', 'search-index.json', 'search.js', 'site.css']);
  assert.match(files[1], /^images\/[a-f0-9]{64}\.png$/);
  const expanded = temp(t);
  execFileSync('tar', ['-xzf', '-'], { cwd: expanded, input: readFileSync(archive) });
  for (const file of files) {
    const bytes = readFileSync(join(expanded, file));
    assert.doesNotMatch(bytes.toString('utf8'), /仅主管可见|本轮实测|\.product-docs|agreement\.md|claim_|artifact_/);
  }
  const index = JSON.parse(readFileSync(join(expanded, 'search-index.json'), 'utf8'));
  assert.match(index[0].text, /最多超收 5%/);
  assert.deepEqual(readFileSync(join(expanded, files[1])), readFileSync(screenshot));
  const receipt = cli('artifact', 'decide', 'guide', 'approve', 'work').items[0].receipt;
  assert.equal(receipt.references[0].page, 1);
  request('unsafe', '仅主管可见');
  const blocked = spawnSync(process.execPath, [core, 'produce', 'preview', 'unsafe', '--json'], { cwd: project, encoding: 'utf8' });
  const diagnostics = JSON.parse(blocked.stdout).diagnostics;
  assert.ok(diagnostics.some((item: { code: string; file: string }) => item.code === 'RESTRICTED_TERM' && item.file === 'index.html'));
});
