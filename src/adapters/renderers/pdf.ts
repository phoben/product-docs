import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { validatePackage } from '../../schema/index.ts';
import { buildSite } from './site.ts';

/** 只允许访问项目 build/product-docs 下的真实目录，逐级拒绝符号链接。 */
export async function safePublicationPath(project: string, candidate: string): Promise<string> {
  const root = await realpath(project);
  const absolute = resolve(root, candidate);
  const path = relative(root, absolute);
  if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)
    || !(path === join('build', 'product-docs') || path.startsWith(join('build', 'product-docs') + sep))) throw new Error('成品位置必须在项目 build/product-docs 内。');
  let current = root;
  for (const part of path.split(sep)) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('成品路径不能经过符号链接。'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return absolute;
}
export async function publicationDirectory(project: string, format: string) {
  const path = await safePublicationPath(project, join('build/product-docs', format, randomUUID()));
  await mkdir(path, { recursive: true });
  return path;
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export async function buildPdf(project: string, packageDirectory: string, htmlOutput?: string) {
  const checked = await validatePackage(packageDirectory);
  if (!checked.valid) throw new Error(`资料校验未通过 ${JSON.stringify(checked.diagnostics)}`);
  const root = await realpath(packageDirectory);
  const site = htmlOutput ?? (await buildSite(project, root)).output;
  const siteRoot = await safePublicationPath(project, site);
  const input = JSON.parse(await readFile(join(siteRoot, 'publication.json'), 'utf8'));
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
    await page.setContent(`<!doctype html><html lang="zh-CN"><head>${head}<style>
      @page { size: A4; margin: 18mm 16mm; }
      body { font-family: "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; font-size: 11pt; color: #111; background: white; }
      .print-chapter { break-before: page; } .print-chapter:first-child { break-before: auto; }
      img { max-width: 100%; max-height: 235mm; object-fit: contain; break-inside: avoid; }
      h1,h2,h3 { break-after: avoid; } pre,table { max-width: 100%; overflow-wrap: anywhere; }
      nav,.navbar,.bs-sidebar { display:none!important; } a { color: inherit; }
    </style></head><body>${sections.join('\n')}</body></html>`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    checks = await page.evaluate(() => ({ chapters: document.querySelectorAll('.print-chapter').length,
      images: [...document.images].map(image => ({ loaded: image.complete && image.naturalWidth > 0, width: image.naturalWidth, height: image.naturalHeight })),
      character_count: document.body.innerText.length, page_format: 'A4', manual_pagination_review: '待人工逐页检查孤行和表格跨页' }));
    if (checks.character_count === 0 || checks.images.some(image => !image.loaded)) throw new Error('打印正文为空或图片未加载。');
    await page.pdf({ path: join(output, 'manual.pdf'), format: 'A4', printBackground: true, preferCSSPageSize: true, tagged: true });
  } finally { await browser.close(); }
  const publication = { schema_version: '1.0', renderer: 'playwright-1.66.0', template_version: 'print-1.0', format: 'pdf',
    documentation_version: manifest.documentation_version, input_ids: input.input_ids, input_files: input.input_files, input_hashes: input.input_hashes,
    html_input_hashes,
    output_files: ['manual.pdf'], output_hashes: { 'manual.pdf': hash(await readFile(join(output, 'manual.pdf'))) }, checks };
  await writeFile(join(output, 'publication.json'), JSON.stringify(publication, null, 2));
  return { status: 'completed', output, publication, message: 'PDF 已生成，自动检查了正文与图片，分页记录待人工复核。' };
}
