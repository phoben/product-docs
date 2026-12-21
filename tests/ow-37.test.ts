import assert from 'node:assert/strict';
import { reviewImages } from './helpers/image-review.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { detectCjkFont } from '../src/adapters/renderers/pdf.ts';

const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const skill = process.env.OW37_PRINT_ENTRY ?? file('../renderers/ontowick-print/print.mjs');
const entry = process.env.OW37_CORE_ENTRY ?? file('../src/index.ts');
const evidence = process.env.OW37_EVIDENCE_DIR;
const hasChineseFont = (await detectCjkFont()).status === 'ready';
const chinese = { skip: hasChineseFont ? false : '当前环境缺少中文字体' };

function run(cwd: string, script: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  assert.ok(result.stdout.startsWith('{'), result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

function clean(t: TestContext, path: string) {
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

function retain(cwd: string, source: string, name: string) {
  if (!evidence) return;
  mkdirSync(evidence, { recursive: true });
  const pdf = join(evidence, name + '.pdf');
  copyFileSync(join(cwd, source), pdf);
  const result = run(evidence, skill, 'inspect', name + '.pdf', name);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  writeFileSync(join(evidence, name + '.json'), JSON.stringify(result, null, 2));
}

test('依赖检查在空缓存中报告缺失，保留安装授权给调用者', t => {
  const cwd = clean(t, mkdtempSync(join(tmpdir(), '打印 空缓存-')));
  const result = spawnSync(process.execPath, [skill, 'prepare'], {
    cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: join(cwd, '浏览器') },
  });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).code, 'PRINT_BROWSER_MISSING');
  assert.equal(existsSync(join(cwd, '浏览器')), false);
});

test('独立中文速查单能输出可提取的 PDF，检测到受限内容时保留既有文件', chinese, t => {
  const cwd = clean(t, mkdtempSync(join(tmpdir(), '工位 速查-')));
  writeFileSync(join(cwd, '工位.md'), [
    '## 核对采购单', '到货后核对采购单号、物料和本次实收数量。',
    '## 判断是否可以确认', '普通 A 仓按订单累计验收，最多超收 5%，按件向下取整。',
    '订单订购 100 件，此前已收 60 件，本次到货 46 件，合计 106 件。超过 105 件上限，暂缓确认并联系仓库主管。',
    '## 交接', '交接时说明采购单号、此前已收数量、本次到货数量和超限原因。',
  ].join('\n\n'));
  const request = { title: '到货工位速查', version: 'v1', text: '工位.md', restricted: ['主管专用码'] };
  writeFileSync(join(cwd, '请求.json'), JSON.stringify(request));
  const printed = run(cwd, skill, 'make', '请求.json', '工位.pdf');
  assert.equal(printed.status, 'completed', JSON.stringify(printed));
  const result = run(cwd, skill, 'inspect', '工位.pdf');
  assert.equal(result.pages.length, 1);
  assert.match(result.pages[0].text, /核对采购单号/);
  assert.match(result.pages[0].text, /1 \/ 1/);
  assert.equal(existsSync(join(cwd, '.product-docs')), false);
  retain(cwd, '工位.pdf', 'workstation');
  const previous = readFileSync(join(cwd, '工位.pdf'));
  writeFileSync(join(cwd, '工位.md'), '主管专用码归档于 publication.json');
  const rejected = run(cwd, skill, 'make', '请求.json', '工位.pdf');
  assert.equal(rejected.code, 'READER_CHECK_FAILED');
  assert.deepEqual(new Set(rejected.diagnostics.map((item: { code: string }) => item.code)),
    new Set(['INTERNAL_MANIFEST', 'RESTRICTED_TERM']));
  assert.deepEqual(readFileSync(join(cwd, '工位.pdf')), previous);
});

test('项目选集 PDF 交付前复查授权，读者归档只包含 PDF', chinese, t => {
  const { project } = JSON.parse(execFileSync(process.execPath, [file('../fixtures/ow-22/prepare.mjs'), entry,
    file('../fixtures/ow-22/receipt.png')], { encoding: 'utf8' }));
  clean(t, dirname(project));
  const cli = (...args: string[]) => run(project, entry, ...args, '--json');
  const request = join(project, '.product-docs/inputs/production/print.json');
  mkdirSync(dirname(request), { recursive: true });
  writeFileSync(request, JSON.stringify({ format: 'pdf', title: '采购入库打印手册', source: { type: 'selection' } }));
  assert.equal(cli('produce', 'install').status, 'completed');
  const preview = cli('produce', 'preview', 'print');
  assert.equal(preview.status, 'completed', JSON.stringify(preview));
  const previewPath = join(project, preview.entry);
  const printed = readFileSync(previewPath);
  writeFileSync(previewPath, '预览已被替换');
  assert.equal(cli('produce', 'publish', 'print').code, 'PREVIEW_CHANGED');
  writeFileSync(previewPath, printed);
  const grants = join(project, '.product-docs/selection-grants.json');
  const original = readFileSync(grants);
  writeFileSync(grants, '{"grants":[]}');
  assert.equal(cli('produce', 'publish', 'print').code, 'INPUT_CHANGED');
  writeFileSync(grants, original);
  reviewImages(project, 'print', preview);
  const published = cli('produce', 'publish', 'print');
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const pages = run(project, skill, 'inspect', published.entry).pages;
  assert.match(pages.map((page: { text: string }) => page.text).join('\n'), /最多超收\s*5%/);
  assert.ok(pages.some((page: { images: number }) => page.images > 0));
  assert.doesNotMatch(pages.map((page: { text: string }) => page.text).join('\n'), /claim_|agreement\.md|\.product-docs/);
  assert.equal(execFileSync('tar', ['-tzf', '-'], { encoding: 'utf8', input: readFileSync(join(project, published.archive)) }).trim(), 'manual.pdf');
  assert.equal(cli('artifact', 'decide', 'print', 'approve', 'work').items[0].receipt.references[0].page, 1);
  retain(project, published.entry, 'selection');
});

test('长表格、目录和配图可逐页预览，并能定位故意拆开的标题', chinese, async t => {
  const cwd = clean(t, mkdtempSync(join(tmpdir(), '打印 手册-')));
  const title = '收货班组工位手册：从采购单定位、装卸约定、分批验收到异常上报的核对顺序与交接说明';
  const heading = '确认记录与交接处理';
  const outcome = '交接人核对已经保存的待审核记录。';
  const paragraphs = ['核对采购单与货物', '逐条记录实收数量', '核对到货凭据', heading];
  const rows = Array.from({ length: 74 }, (_, index) =>
    '| 核对项 ' + String(index + 1).padStart(2, '0') + ' | 按采购单号匹配商品，并核对本次到货实收数量和采购订单累计验收数量。 |');
  const text = ['## ' + paragraphs[0], '', '核对货物外包装和批次后再卸货。', '', '## ' + paragraphs[1], '',
    '| 收货核对项 | 核验动作 |', '| --- | --- |', ...rows, '', '## ' + paragraphs[2], '',
    '示意图对应已选订单页面。', '', '[图片：采购订单凭据]', '', '## ' + heading, '', outcome].join('\n');
  writeFileSync(join(cwd, '手册.md'), text);
  copyFileSync(file('../fixtures/ow-22/receipt.png'), join(cwd, '凭据.png'));
  writeFileSync(join(cwd, '请求.json'), JSON.stringify({ title, version: '2026.12', text: '手册.md',
    images: [{ path: '凭据.png', label: '采购订单凭据' }] }));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<meta charset="utf-8"><h2>' + heading + '</h2><p style="break-before:page">' + outcome + '</p>');
    await page.pdf({ path: join(cwd, '孤立标题.pdf'), outline: true, tagged: true });
  } finally { await browser.close(); }
  const broken = run(cwd, skill, 'inspect', '孤立标题.pdf');
  assert.deepEqual(broken.pages[0].orphanHeadings, [heading]);
  retain(cwd, '孤立标题.pdf', 'orphan');
  const fixed = run(cwd, skill, 'make', '请求.json', '打印手册.pdf');
  assert.equal(fixed.status, 'completed', JSON.stringify(fixed));
  const { pages } = run(cwd, skill, 'inspect', '打印手册.pdf', '逐页');
  assert.ok(pages.length >= 3);
  assert.equal(readdirSync(join(cwd, '逐页')).length, pages.length);
  assert.match(pages[0].text, /目录/);
  assert.equal(pages[0].links, 4);
  assert.ok(pages.filter((page: { text: string }) => page.text.includes('收货核对项')).length >= 2);
  const imagePage = pages.find((page: { images: number }) => page.images);
  const lastTablePage = pages.find((page: { text: string }) => page.text.includes('核对项 74'));
  assert.ok(imagePage.number > lastTablePage.number);
  assert.match(imagePage.text, /示意图对应已选订单页面。/);
  assert.match(imagePage.text, /采购订单凭据/);
  assert.ok(pages.some((page: { text: string }) => page.text.includes(heading) && page.text.includes(outcome)));
  assert.ok(pages.every((page: { footerPresent: boolean; orphanHeadings: string[] }) => page.footerPresent && page.orphanHeadings.length === 0));
  retain(cwd, '打印手册.pdf', 'manual');
});
