import { readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { validatePackage } from '../../schema/index.ts';
import { buildSite, type AudienceOptions } from './site.ts';

import { publicationDirectory, safePublicationPath } from './common.ts';
export { publicationDirectory, safePublicationPath } from './common.ts';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export type CjkFontResult = { status: 'ready'; family: string; file: string; sha256: string; source: 'explicit' | 'fontconfig' | 'system'; strategy: 'font-face' | 'fontconfig' | 'system' }
  | { status: 'missing'; reason: string };

async function fontconfigMatch(pattern: string) {
  const { stdout } = await promisify(execFile)('fc-match', ['-f', '%{file}\n%{family}\n', pattern], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  const [file, family] = stdout.trim().split('\n');
  return file && family ? { file, family: family.split(',')[0] } : undefined;
}

/** 只有 fontconfig 实际选择同一字体文件及相同字节时才复用系统加载路径。 */
async function explicitFontconfig(file: string, expectedHash: string) {
  if (process.platform !== 'linux') return undefined;
  const expected = await realpath(file);
  async function sameFile(match: { file: string; family: string } | undefined) {
    return match && await realpath(match.file) === expected && hash(await readFile(match.file)) === expectedHash ? match : undefined;
  }
  try {
    const selected = await sameFile(await fontconfigMatch(':lang=zh-cn'));
    if (selected) return selected;
  } catch { /* 默认字体未选择该文件时，继续按其真实 family 查找。 */ }
  try {
    const { stdout } = await promisify(execFile)('fc-query', ['-f', '%{family}\n', file], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const family = stdout.trim().split('\n')[0]?.split(',')[0];
    if (family) return await sameFile(await fontconfigMatch(`${family}:lang=zh-cn`));
  } catch { /* 未注册的显式字体仍需通过浏览器 FontFace 验证，不能假定系统可用。 */ }
  return undefined;
}

/** 读取 SFNT/TTC 的 Unicode cmap，避免把仅含拉丁字母的字体误报成中文能力。 */
function containsChinese(font: Buffer) {
  try {
    const face = font.subarray(0, 4).toString() === 'ttcf' ? font.readUInt32BE(12) : 0;
    const count = font.readUInt16BE(face + 4);
    let cmap = -1;
    for (let i = 0; i < count; i++) {
      const table = face + 12 + i * 16;
      if (font.subarray(table, table + 4).toString() === 'cmap') cmap = font.readUInt32BE(table + 8);
    }
    if (cmap < 0) return false;
    const tables: number[] = [];
    for (let i = 0; i < font.readUInt16BE(cmap + 2); i++) {
      const record = cmap + 4 + i * 8;
      const platform = font.readUInt16BE(record), encoding = font.readUInt16BE(record + 2);
      if (platform === 0 || platform === 3 && [1, 10].includes(encoding)) tables.push(cmap + font.readUInt32BE(record + 4));
    }
    return [...'中文申请采购待审批'].every(character => {
      const code = character.codePointAt(0)!;
      return tables.some(table => {
        const format = font.readUInt16BE(table);
        if (format === 12) {
          for (let i = 0; i < font.readUInt32BE(table + 12); i++) {
            const group = table + 16 + i * 12;
            const start = font.readUInt32BE(group), end = font.readUInt32BE(group + 4);
            if (code >= start && code <= end) return font.readUInt32BE(group + 8) + code - start !== 0;
          }
        }
        if (format === 4 && code <= 0xffff) {
          const segments = font.readUInt16BE(table + 6) / 2;
          const endCodes = table + 14, startCodes = endCodes + segments * 2 + 2;
          const deltas = startCodes + segments * 2, offsets = deltas + segments * 2;
          for (let i = 0; i < segments; i++) {
            const start = font.readUInt16BE(startCodes + i * 2), end = font.readUInt16BE(endCodes + i * 2);
            if (code < start || code > end) continue;
            const delta = font.readInt16BE(deltas + i * 2), offset = font.readUInt16BE(offsets + i * 2);
            if (!offset) return ((code + delta) & 0xffff) !== 0;
            const glyph = font.readUInt16BE(offsets + i * 2 + offset + (code - start) * 2);
            return glyph !== 0 && ((glyph + delta) & 0xffff) !== 0;
          }
        }
        return false;
      });
    });
  } catch { return false; }
}

export async function detectCjkFont(): Promise<CjkFontResult> {
  const candidates: Array<{ file: string; family: string; source: 'explicit' | 'fontconfig' | 'system' }> = [];
  if (process.env.PDOCS_CJK_FONT) candidates.push({ file: process.env.PDOCS_CJK_FONT, family: 'ProductDocsExplicitCJK', source: 'explicit' });
  else {
    if (process.platform === 'win32') {
      candidates.push({ file: join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts/msyh.ttc'), family: 'Microsoft YaHei', source: 'system' });
      candidates.push({ file: join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts/simsun.ttc'), family: 'SimSun', source: 'system' });
    } else if (process.platform === 'darwin') candidates.push({ file: '/System/Library/Fonts/PingFang.ttc', family: 'PingFang SC', source: 'system' });
    else {
      try {
        const match = await fontconfigMatch(':lang=zh-cn');
        if (match) candidates.push({ ...match, source: 'fontconfig' });
      } catch { /* 无 fontconfig 时继续检查常见系统字体位置。 */ }
      if (!process.env.FONTCONFIG_FILE) candidates.push(
        { file: '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc', family: 'WenQuanYi Zen Hei', source: 'system' },
        { file: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', family: 'Noto Sans CJK SC', source: 'system' });
    }
  }
  for (const candidate of candidates) {
    try {
      const bytes = await readFile(candidate.file);
      if (containsChinese(bytes)) {
        const sha256 = hash(bytes);
        if (candidate.source === 'explicit') {
          const match = await explicitFontconfig(candidate.file, sha256);
          if (match) return { status: 'ready', ...candidate, family: match.family, sha256, strategy: 'fontconfig' };
          return { status: 'ready', ...candidate, sha256, strategy: 'font-face' };
        }
        return { status: 'ready', ...candidate, sha256, strategy: candidate.source === 'fontconfig' ? 'fontconfig' : 'system' };
      }
    } catch { /* 不可读或损坏的字体不能作为渲染前提。 */ }
  }
  return { status: 'missing', reason: '当前环境缺少可用中文字体，已停止 PDF 输出。请配置已有 CJK 字体或通过 PDOCS_CJK_FONT 指定字体文件，隔离 Linux 环境也可配置 FONTCONFIG_FILE。' };
}

export async function buildPdf(project: string, packageDirectory: string, htmlOutput?: string, options: AudienceOptions = {}) {
  const checked = await validatePackage(packageDirectory);
  if (!checked.valid) throw new Error(`资料校验未通过 ${JSON.stringify(checked.diagnostics)}`);
  const projectRecord = [...checked.entities.values()].find(entity => entity.kind === 'project')!.value;
  const needsCjk = /^zh(?:-|$)/i.test(String(projectRecord.language)) || /\p{Script=Han}/u.test(String(projectRecord.name))
    || [...checked.blocks.values()].some(block => /\p{Script=Han}/u.test(block.text));
  const detectedFont = await detectCjkFont();
  if (needsCjk && detectedFont.status !== 'ready') throw Object.assign(new Error(detectedFont.reason), { code: 'PDF_CJK_FONT_UNAVAILABLE' });
  const font = detectedFont.status === 'ready' ? detectedFont : undefined;
  const root = await realpath(packageDirectory);
  const site = htmlOutput ?? (await buildSite(project, root, 'html', options)).output;
  const siteRoot = await safePublicationPath(project, site);
  const input = JSON.parse(await readFile(join(siteRoot, 'publication.json'), 'utf8'));
  if (options.audience && (JSON.stringify([...(input.audience ?? [])].sort()) !== JSON.stringify([...options.audience].sort()))) throw new Error('现有网页的受众与 PDF 请求不一致，请重建对应网页。');
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  if (input.documentation_version !== manifest.documentation_version || !Array.isArray(input.input_files)) throw new Error('网页输入清单与当前资料版本不一致。');
  for (const file of input.input_files) {
    if (typeof file !== 'string' || isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new Error('网页输入清单含越界路径。');
    if (hash(await readFile(join(root, file))) !== input.input_hashes[file]) throw new Error('网页内容已过期，请重新构建 HTML。');
  }
  const output = await publicationDirectory(project, 'pdf');
  const browser = await chromium.launch({ headless: true });
  let checks;
  const html_input_hashes: Record<string, string> = {};
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, locale: 'zh-CN' });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.protocol === 'data:') { await route.continue(); return; }
      if (url.protocol !== 'file:') { await route.abort(); return; }
      const path = fileURLToPath(url);
      const within = relative(siteRoot, path);
      if (isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`)) { await route.abort(); return; }
      try {
        await safePublicationPath(project, path);
        html_input_hashes[within.split(sep).join('/')] = hash(await readFile(path));
        await route.continue();
      } catch { await route.abort(); }
    });
    const page = await context.newPage();
    const sections: string[] = [];
    let head = '';
    for (const file of input.input_files.filter((file: string) => file.endsWith('.md'))) {
      const target = file === 'README.md' ? 'index.html' : file.replace(/\.md$/, '.html');
      const pageFile = await safePublicationPath(project, join(siteRoot, target));
      await page.goto(pathToFileURL(pageFile).href, { waitUntil: 'load' });
      const extracted = await page.evaluate(() => {
        const main = document.querySelector('[role=main]') ?? document.querySelector('main') ?? document.body;
        const copy = main.cloneNode(true) as HTMLElement;
        for (const image of copy.querySelectorAll('img')) image.src = new URL(image.getAttribute('src') ?? '', document.baseURI).href;
        for (const script of copy.querySelectorAll('script')) script.remove();
        const title = document.title;
        return { head: `<base href="${document.baseURI}">` + document.head.innerHTML, body: copy.innerHTML, title };
      });
      if (!head) head = extracted.head;
      sections.push(`<section class="print-chapter">${extracted.body}</section>`);
    }
    const embeddedFont = font?.strategy === 'font-face' ? `@font-face { font-family: ProductDocsExplicitCJK; src: url(data:font/ttf;base64,${(await readFile(font.file)).toString('base64')}); }` : '';
    await page.setContent(`<!doctype html><html lang="zh-CN"><head>${head}<style>
      ${embeddedFont}
      @page { size: A4; margin: 18mm 16mm; }
      body { font-family: ${JSON.stringify(font?.family ?? 'sans-serif')}, "Microsoft YaHei", "Noto Sans CJK SC", "WenQuanYi Zen Hei", sans-serif; font-size: 11pt; color: #111; background: white; }
      .print-chapter { break-before: page; } .print-chapter:first-child { break-before: auto; }
      img { max-width: 100%; max-height: 235mm; object-fit: contain; break-inside: avoid; }
      h1,h2,h3 { break-after: avoid; } pre,table { max-width: 100%; overflow-wrap: anywhere; }
      nav,.navbar,.bs-sidebar { display:none!important; } a { color: inherit; }
    </style></head><body>${sections.join('\n')}</body></html>`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    if (font?.strategy === 'font-face') {
      try { await page.evaluate(() => document.fonts.load('11pt ProductDocsExplicitCJK', '中文申请')); }
      catch { throw Object.assign(new Error('显式指定的中文字体无法由 Chromium 加载，请使用支持的 TTF/OTF 字体或将字体加入隔离 FONTCONFIG_FILE。'), { code: 'PDF_CJK_FONT_UNAVAILABLE' }); }
    }
    checks = await page.evaluate(() => ({ chapters: document.querySelectorAll('.print-chapter').length,
      images: [...document.images].map(image => ({ loaded: image.complete && image.naturalWidth > 0, width: image.naturalWidth, height: image.naturalHeight })),
      character_count: document.body.innerText.length, page_format: 'A4', manual_pagination_review: '待人工逐页检查孤行和表格跨页' }));
    if (checks.character_count === 0 || checks.images.some(image => !image.loaded)) throw new Error('打印正文为空或图片未加载。');
    await page.pdf({ path: join(output, 'manual.pdf'), format: 'A4', printBackground: true, preferCSSPageSize: true, tagged: true });
  } finally { await browser.close(); }
  const publication = { schema_version: '1.0', renderer: 'playwright-1.66.0', template_version: 'print-1.0', format: 'pdf',
    documentation_version: manifest.documentation_version, audience: input.audience, input_ids: input.input_ids, input_files: input.input_files, input_hashes: input.input_hashes,
    html_input_hashes,
    output_files: ['manual.pdf'], output_hashes: { 'manual.pdf': hash(await readFile(join(output, 'manual.pdf'))) },
    font: font ? { family: font.family, file_name: basename(font.file), sha256: font.sha256, source: font.source, strategy: font.strategy, cjk_required: needsCjk }
      : { family: 'sans-serif', source: 'system-default', cjk_required: false }, checks };
  await writeFile(join(output, 'publication.json'), JSON.stringify(publication, null, 2));
  return { status: 'completed', output, publication, message: 'PDF 已生成，自动检查了正文与图片，分页记录待人工复核。' };
}
