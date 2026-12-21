import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const versions = { playwright: '1.66.0', 'pdfjs-dist': '6.5.438', 'markdown-it': '15.0.3', '@napi-rs/canvas': '1.2.1' };
export const version = 'ontowick-print-1.0.0';
const fail = (code, message, diagnostics) => {
  throw Object.assign(new Error(message), { code, diagnostics });
};
const compact = text => text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const plain = value => typeof value === 'string' && value.trim() && value.length <= 240 && !/[\x00-\x1f\x7f]/.test(value);
const owner = /(?:product-docs|pdocs|ontowick)\s*:\s*(?:owner|begin|end)|(?:data-)?(?:generator|owner)\s*[:=]\s*["']?(?:ontowick|product-docs|pdocs)/i;
const internal = /\.product-docs(?:[\\/]|\b)|(?:selection-grants|publication|maintenance|storyboard|receipt|internal-manifest)\.json\b|\b(?:artifact|claim|evidence)_[a-f0-9]{8}-/i;

function checkText(text, restricted, file) {
  const normalized = text.normalize('NFKC');
  return [
    ...(owner.test(normalized) ? [{ code: 'OWNER_MARKER', file }] : []),
    ...(internal.test(normalized) || internal.test(normalized.replace(/\s+/gu, '')) ? [{ code: 'INTERNAL_MANIFEST', file }] : []),
    ...(restricted.some(term => compact(normalized).includes(compact(term))) ? [{ code: 'RESTRICTED_TERM', file }] : []),
  ];
}

function checkDependencies() {
  for (const [name, expected] of Object.entries(versions)) {
    let actual;
    try { actual = require(name + '/package.json').version; } catch { /* 缺失时统一给出准备入口。 */ }
    if (actual !== expected) fail('PRINT_RUNTIME_MISSING', '请在打印技能目录按锁文件准备依赖后重试。');
  }
}

async function launch() {
  checkDependencies();
  const { chromium } = await import('playwright');
  try { return await chromium.launch({ headless: true, timeout: 20_000 }); }
  catch (error) {
    if (/Executable doesn't exist/i.test(error.message)) fail('PRINT_BROWSER_MISSING', '打印浏览器缺失。已授权时执行 prepare --allow-download 后继续。');
    fail('PRINT_BROWSER_UNAVAILABLE', '打印浏览器已找到但无法启动，请检查当前运行环境。');
  }
}

async function prepare(allowDownload) {
  let prepared = false;
  let browser;
  try { browser = await launch(); }
  catch (error) {
    if (error.code !== 'PRINT_BROWSER_MISSING' || !allowDownload) throw error;
    const cli = join(require.resolve('playwright/package.json'), '..', 'cli.js');
    try {
      await execute(process.execPath, [cli, 'install', '--only-shell', 'chromium'], { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
    } catch {
      fail('PRINT_PREPARE_FAILED', '固定版本的打印浏览器下载失败。可保留本次请求并在网络恢复后重试。');
    }
    prepared = true;
    browser = await launch();
  }
  try { return { status: 'completed', prepared, chromium: browser.version(), versions }; }
  finally { await browser.close(); }
}

export async function inspectPdf(bytes, directory) {
  checkDependencies();
  const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: Uint8Array.from(bytes), isEvalSupported: false, enableXfa: false, stopAtErrors: true });
  try {
    const pdf = await task.promise;
    const pages = [];
    const headings = [];
    // Chromium 的书签可用于检查已输出的 PDF，不依赖打印前的 DOM。
    const outline = [...await pdf.getOutline() ?? []];
    for (const item of outline) {
      outline.push(...item.items);
      const destination = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
      const target = destination?.[0];
      if (target === undefined) continue;
      const number = typeof target === 'number' ? target + 1 : await pdf.getPageIndex(target) + 1;
      headings.push({ number, title: item.title });
    }
    if (pdf.numPages > 100) fail('PRINT_TOO_LONG', '单份 PDF 超过 100 页，请按业务章节拆分。');
    if (directory) await mkdir(directory, { recursive: true });
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('');
      const footer = number + ' / ' + pdf.numPages;
      const lines = text.split('\n');
      const footerPresent = lines.some(line => line.trim() === footer);
      const body = lines.filter(line => line.trim() !== footer).join('\n');
      const operators = await page.getOperatorList();
      const images = operators.fnArray.filter(op => [OPS.paintImageXObject, OPS.paintInlineImageXObject].includes(op)).length;
      const annotations = await page.getAnnotations();
      const orphanHeadings = headings.filter(heading => heading.number === number && compact(body).endsWith(compact(heading.title)))
        .map(heading => heading.title);
      pages.push({ number, text, body, footerPresent, images, orphanHeadings, links: annotations.filter(item => item.dest).length });
      if (directory) {
        const viewport = page.getViewport({ scale: 1.65 });
        const canvas = pdf.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
        try {
          await page.render({ canvas: canvas.canvas, canvasContext: canvas.context, viewport }).promise;
          await writeFile(join(directory, 'page-' + String(number).padStart(3, '0') + '.png'), canvas.canvas.toBuffer('image/png'), { flag: 'wx' });
        } finally { pdf.canvasFactory.destroy(canvas); }
      }
      page.cleanup();
    }
    return pages;
  } finally { await task.destroy(); }
}

export async function renderPdf(title, material, options) {
  const { restricted = [], version: sourceVersion, referenceTexts = [] } = options;
  const inputDiagnostics = checkText([title, sourceVersion, material.text, ...material.images.map(image => image.label)].join('\n'), restricted, '材料');
  if (inputDiagnostics.length) fail('READER_CHECK_FAILED', '打印材料含内部说明或受限内容。', inputDiagnostics);
  checkDependencies();
  const { layout } = await import('./layout.mjs');
  const { html, headings, contents } = layout(title, material, sourceVersion);
  const browser = await launch();
  let bytes;
  let visible;
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, locale: 'zh-CN', offline: true });
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 20_000 });
    await page.evaluate(() => document.fonts.ready);
    const missing = await page.evaluate(() => [...document.images].some(image => !image.complete || !image.naturalWidth));
    if (missing) fail('INVALID_IMAGE', '配图无法解码，请替换损坏文件后重试。');
    visible = await page.locator('body').innerText();
    bytes = await page.pdf({ preferCSSPageSize: true, printBackground: true, tagged: true, outline: true, timeout: 30_000 });
  } finally { await browser.close(); }
  const pages = await inspectPdf(bytes);
  const extracted = compact(pages.map(page => page.body).join('\n'));
  const han = new Set(visible.match(/\p{Script=Han}/gu) ?? []);
  if (!extracted.includes(compact(title)) || [...han].some(character => !extracted.includes(character))) {
    fail('PRINT_TEXT_UNAVAILABLE', 'PDF 未能提取完整中文，请检查可用的中文字体。');
  }
  const diagnostics = pages.flatMap(page => {
    const file = 'manual.pdf';
    const text = compact(page.body);
    const issues = checkText(page.body, restricted, file);
    if (!page.footerPresent || !text) issues.push({ code: 'PRINT_PAGE_INVALID', file });
    if (page.orphanHeadings.length || headings.some(heading => text.endsWith(compact(heading)))) issues.push({ code: 'PRINT_ORPHAN_HEADING', file });
    return issues.map(issue => ({ ...issue, page: page.number }));
  });
  if (contents && pages.reduce((count, page) => count + page.links, 0) === 0) diagnostics.push({ code: 'PRINT_CONTENTS_UNAVAILABLE', file: 'manual.pdf' });
  if (material.images.length && !pages.some(page => page.images)) diagnostics.push({ code: 'PRINT_IMAGES_UNAVAILABLE', file: 'manual.pdf' });
  if (diagnostics.length) fail('READER_CHECK_FAILED', 'PDF 页面检查未通过，请按页复核。', diagnostics);
  const materialPages = referenceTexts.map(text => {
    // 至少用篇首一段正文定位，排除目录中重复出现的标题。
    const lines = text.split(/\r?\n/).filter(line => line.trim() && !/^\s*#/.test(line));
    const anchor = compact(lines[0] ?? '').slice(0, 28);
    const matched = anchor && pages.filter(page => compact(page.body).includes(anchor));
    return matched && matched.length === 1 ? matched[0].number : null;
  });
  if (materialPages.includes(null)) fail('PRINT_REFERENCE_UNAVAILABLE', '选集正文无法定位到 PDF 页，请调整正文开头后重试。');
  return { bytes, materialPages, pages: pages.length, chromium: browser.version() };
}

async function readMaterial(root, path) {
  if (typeof path !== 'string' || isAbsolute(path)) fail('PRINT_INPUT_INVALID', '材料路径应相对于请求文件。');
  const target = await realpath(join(root, path));
  const child = relative(root, target);
  if (!child || isAbsolute(child) || child === '..' || child.startsWith('..' + sep)) fail('PRINT_INPUT_INVALID', '材料路径超出请求目录。');
  const info = await lstat(target);
  if (!info.isFile() || info.size > 20 * 1024 * 1024) fail('PRINT_INPUT_INVALID', '材料应为不超过 20 MiB 的普通文件。');
  return readFile(target);
}

async function make(input, output) {
  const requestPath = await realpath(input);
  const root = resolve(requestPath, '..');
  const request = JSON.parse(await readFile(requestPath, 'utf8'));
  const { title, version: sourceVersion, text, images = [], restricted = [] } = request;
  if (!plain(title) || !plain(sourceVersion) || !Array.isArray(restricted) || !restricted.every(plain) ||
      !Array.isArray(images) || images.length > 50 || !images.every(item => item && plain(item.label))) {
    fail('PRINT_INPUT_INVALID', '需要读者标题、材料版本、受限词及最多 50 个配图。');
  }
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(await readMaterial(root, text));
  if (!decoded.trim()) fail('PRINT_INPUT_INVALID', '打印材料正文为空。');
  const pictures = await Promise.all(images.map(async ({ path, label }) => ({
    path, label, bytes: await readMaterial(root, path),
  })));
  const result = await renderPdf(title, { text: decoded, images: pictures }, { restricted, version: sourceVersion });
  await writeFile(output, result.bytes, { flag: 'wx' });
  return { status: 'completed', entry: output, pages: result.pages, version, chromium: result.chromium,
    sha256: createHash('sha256').update(result.bytes).digest('hex') };
}

async function main([action, ...args]) {
  if (action === 'prepare' && (args.length === 0 || args.length === 1 && args[0] === '--allow-download')) return prepare(args.length === 1);
  if (action === 'make' && args.length === 2 && /\.pdf$/i.test(args[1])) return make(...args);
  if (action === 'inspect' && (args.length === 1 || args.length === 2)) {
    return { status: 'completed', pages: await inspectPdf(await readFile(args[0]), args[1]) };
  }
  fail('PRINT_USAGE', '使用 prepare [--allow-download]、make 请求.json 输出.pdf 或 inspect 输出.pdf [逐页图片目录]。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
  catch (error) {
    console.log(JSON.stringify({ status: 'blocked', code: error.code ?? 'PRINT_FAILED',
      message: error.code?.startsWith('PRINT_') || error.diagnostics ? error.message : '请检查材料、输出位置和打印环境。',
      diagnostics: error.diagnostics }));
    process.exitCode = 1;
  }
}
