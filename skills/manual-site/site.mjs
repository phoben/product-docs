import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const resources = ['index.html', 'site.css', 'search.js', 'search-index.json', 'favicon.png'];
const favicon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAH0lEQVR4nGMQtTX5TwlmGDUA0wBCYNQLo14QHZQGAADNg8A4WvOrhgAAAABJRU5ErkJggg==', 'base64');
const escape = text => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const siteFileAllowed = path => resources.includes(path) || /^images\/[a-f0-9]{64}\.(?:png|jpg|webp)$/.test(path);

function readSections(material) {
  const pictures = new Map(material.images.map(image => [`${image.label}（${image.path}）`, image]));
  for (const image of material.images) pictures.set(`图片：${image.label}`, image);
  const used = new Set();
  const sections = [];
  let current = { title: '操作说明', content: [] };
  let hasHeading = false;
  for (const sourceLine of material.text.split(/\r?\n/)) {
    const line = sourceLine.trim();
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const picture = pictures.get(line);
    if (heading) {
      if (current.content.length || hasHeading) sections.push(current);
      current = { title: heading[1], content: [] };
      hasHeading = true;
    } else if (picture) {
      current.content.push({ picture });
      used.add(picture.path);
    } else if (line) {
      current.content.push({ text: line });
    }
  }
  if (current.content.length || hasHeading || !sections.length) sections.push(current);
  for (const picture of material.images) {
    if (!used.has(picture.path)) sections.at(-1).content.push({ picture });
  }
  return sections.map((section, index) => ({ ...section, id: `section-${index + 1}` }));
}

const css = `
:root { font: 100%/1.65 system-ui, sans-serif; color: #202a2a; background: #f4f6f2; }
* { box-sizing: border-box; }
body { margin: 0; overflow-wrap: anywhere; }
a { color: #175b49; }
:focus-visible, [tabindex="-1"]:focus { outline: 3px solid #ae5c12; outline-offset: 3px; }
.skip { position: absolute; inset: 0 auto auto 1rem; padding: .5rem 1rem; background: white; transform: translateY(-150%); }
.skip:focus { transform: none; z-index: 1; }
header { padding: 1.8rem max(1.25rem, calc((100% - 70rem) / 2)); background: #153d34; color: #fff; }
h1, h2 { margin: 0; line-height: 1.25; }
.layout { display: grid; grid-template-columns: minmax(12rem, 17rem) minmax(0, 1fr); gap: 2rem; margin: auto; max-width: 72.5rem; padding: 1.5rem 1.25rem; }
aside { min-width: 0; }
nav { padding-top: 1.25rem; margin-top: 1rem; border-top: 1px solid #ccd6cd; }
ul { padding-inline-start: 1.25rem; }
li + li { margin-top: .4rem; }
label, nav h2 { display: block; font-size: 1rem; font-weight: 700; margin-bottom: .5rem; }
input { display: block; width: 100%; min-width: 0; font: inherit; color: inherit; padding: .55rem .75rem; border: 1px solid #677a71; border-radius: .35rem; }
#search-status { font-size: .9rem; margin: .5rem 0; }
main { min-width: 0; }
section { background: #fff; border: 1px solid #dae2db; border-radius: .6rem; padding: clamp(1rem, 3vw, 2rem); scroll-margin-block: 1rem; }
section + section { margin-top: 1rem; }
figure { margin: 1.25rem 0 0; }
img { display: block; max-width: 100%; height: auto; border: 1px solid #dae2db; border-radius: .35rem; }
figcaption { margin-top: .5rem; color: #445550; }
@media (max-width: 45rem) { .layout { grid-template-columns: minmax(0, 1fr); gap: 1.25rem; } }
`;

const search = `
const input = document.querySelector('#query');
const status = document.querySelector('#search-status');
const list = document.querySelector('#search-results');
const normalize = text => text.normalize('NFKC').toLowerCase().trim();

// 目录和搜索共用锚点。使用键盘进入章节后，焦点跟随阅读位置。
function focusSection() {
  const section = document.getElementById(location.hash.slice(1));
  section?.focus({ preventScroll: true });
}
window.addEventListener('hashchange', focusSection);
document.addEventListener('click', event => {
  const link = event.target.closest('a[href^="#"]');
  if (link && link.hash === location.hash) focusSection();
});

let entries;
const index = fetch('search-index.json')
  .then(response => {
    if (!response.ok) throw new Error('无法载入索引');
    return response.json();
  })
  .then(data => { entries = data; update(); })
  .catch(() => { status.textContent = '搜索索引未能载入，请使用章节目录。'; });

function update() {
  if (!entries) return;
  const query = normalize(input.value);
  list.replaceChildren();
  if (!query) { status.textContent = ''; return; }
  const words = query.split(/\\s+/);
  const matches = entries.filter(entry => {
    const searchable = normalize(entry.title + ' ' + entry.text);
    return words.every(word => searchable.includes(word));
  });
  for (const entry of matches) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = '#' + entry.id;
    link.textContent = entry.title;
    item.append(link);
    list.append(item);
  }
  status.textContent = matches.length ? '找到 ' + matches.length + ' 个章节' : '没有找到匹配章节';
}
input.addEventListener('input', update);
document.querySelector('form').addEventListener('submit', async event => {
  event.preventDefault();
  await index;
  list.querySelector('a')?.click();
});
`;

export function renderSite(title, material) {
  const sections = readSections(material);
  const index = sections.map(({ id, title, content }) => ({
    id, title, text: content.map(item => item.picture?.label ?? item.text).join('\n'),
  }));
  const nav = sections.map(section => `<li><a href="#${section.id}">${escape(section.title)}</a></li>`);
  const body = sections.flatMap(({ id, title, content }) => [
    `<section id="${id}" tabindex="-1" aria-labelledby="${id}-title"><h2 id="${id}-title">${escape(title)}</h2>`,
    ...content.map(({ text, picture }) => picture
      ? `<figure><img src="${escape(picture.path)}" alt="${escape(picture.label)}"><figcaption>${escape(picture.label)}</figcaption></figure>`
      : `<p>${escape(text)}</p>`),
    '</section>',
  ]);
  const html = [
    '<!doctype html>', `<html lang="${escape(material.language ?? 'zh-CN')}">`, '<head>', '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'self\'; img-src \'self\'; connect-src \'self\'; base-uri \'none\'; form-action \'none\'">',
    `<title>${escape(title)}</title>`, '<link rel="icon" href="favicon.png" type="image/png">',
    '<link rel="stylesheet" href="site.css">', '<script src="search.js" defer></script>',
    '</head><body>', '<a class="skip" href="#content">跳到正文</a>', `<header><h1>${escape(title)}</h1></header>`,
    '<div class="layout"><aside>', '<form role="search"><label for="query">搜索章节</label>',
    '<input id="query" type="search" autocomplete="off" aria-describedby="search-status">',
    '<p id="search-status" role="status"></p><ul id="search-results"></ul></form>',
    '<nav aria-labelledby="chapters"><h2 id="chapters">章节目录</h2><ul>', ...nav, '</ul></nav></aside>',
    '<main id="content" tabindex="-1">', ...body, '</main></div></body></html>',
  ].join('\n') + '\n';
  return {
    entry: 'index.html', materialPage: 1,
    files: [
      ...Object.entries({ 'index.html': html, 'site.css': css, 'search.js': search, 'search-index.json': JSON.stringify(index, null, 2) + '\n' })
        .map(([path, text]) => ({ path, bytes: Buffer.from(text) })),
      { path: 'favicon.png', bytes: favicon },
      ...material.images.map(({ path, bytes }) => ({ path, bytes })),
    ],
  };
}

async function readMaterial(root, path) {
  if (typeof path !== 'string' || isAbsolute(path)) throw new Error('材料路径必须相对于清单');
  const target = await realpath(resolve(root, path));
  const rel = relative(root, target);
  const file = await lstat(target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !file.isFile() || file.size > 20 * 1024 * 1024) {
    throw new Error(`材料须为清单目录中的普通文件（最多 20 MiB）：${path}`);
  }
  return readFile(target);
}

function imageFormat(path, bytes) {
  const ext = extname(path).toLowerCase().replace(/^\.jpeg$/, '.jpg');
  if (ext === '.png' && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return ext;
  if (ext === '.jpg' && bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return ext;
  if (ext === '.webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return ext;
  throw new Error(`无法识别图片格式：${path}`);
}

const clean = (value, max) => typeof value === 'string' && value.trim().length && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const internal = /(?:product-docs|pdocs|ontowick)\s*:\s*(?:owner|begin|end)|(?:data-)?(?:generator|owner)\s*=\s*["']?(?:ontowick|product-docs|pdocs)|\.product-docs\b|(?:selection-grants|publication|maintenance|storyboard|receipt|internal-manifest)\.json\b|\b(?:artifact|claim|evidence)_[a-f0-9]{8}-/i;

async function build(manifestPath, directory) {
  const root = await realpath(dirname(resolve(manifestPath)));
  const manifest = JSON.parse(await readMaterial(root, basename(manifestPath)));
  if (!manifest || !clean(manifest.title, 240) || !clean(manifest.text, 240) ||
      manifest.language !== undefined && (typeof manifest.language !== 'string' || !/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(manifest.language))) {
    throw new Error('清单需要有效标题、正文路径及可选语言');
  }
  const { title, language, images: selected = [], restricted = [] } = manifest;
  if (!Array.isArray(selected) || selected.length > 50 || !selected.every(image => clean(image?.path, 240) && clean(image?.label, 240)) ||
      !Array.isArray(restricted) || !restricted.every(term => clean(term, 240))) throw new Error('图片清单或受限词格式无效');

  const text = new TextDecoder('utf-8', { fatal: true }).decode(await readMaterial(root, manifest.text));
  if (!text.trim()) throw new Error('正文为空');
  const images = new Map();
  for (const { path, label } of selected) {
    const bytes = await readMaterial(root, path);
    const location = 'images/' + createHash('sha256').update(bytes).digest('hex') + imageFormat(path, bytes);
    images.set(location, { path: location, label, bytes });
  }
  const terms = restricted.map(word => word.normalize('NFKC').toLowerCase().trim());
  for (const [path, data] of [[manifest.text, text], ['标题', title], ...selected.map(image => [image.path, image.label]),
    ...[...images.values()].map(image => [image.label, image.bytes.toString('utf8')])]) {
    if (internal.test(data) || terms.some(term => data.normalize('NFKC').toLowerCase().includes(term))) {
      throw new Error(`材料包含内部标记或受限词：${path}`);
    }
  }
  const work = renderSite(title, { text, language, images: [...images.values()] });
  const target = resolve(directory);
  // 先占用一个全新目录。失败时只清理本次写入，旧版不可被覆盖。
  await mkdir(target);
  const staging = await mkdtemp(join(dirname(target), '.site-')).catch(async error => {
    await rm(target, { recursive: true, force: true });
    throw error;
  });
  try {
    if (images.size) await mkdir(join(staging, 'images'));
    for (const file of work.files) await writeFile(join(staging, file.path), file.bytes, { flag: 'wx' });
    // 跨平台逐项提升，入口最后写入。
    for (const name of [...(images.size ? ['images'] : []), ...resources.slice(1), work.entry]) {
      await rename(join(staging, name), join(target, name));
    }
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(join(target, work.entry));
}

async function serve(directory, port = 0) {
  const root = await realpath(directory);
  const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
  const server = createServer(async (request, response) => {
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
    try {
      const path = new URL(request.url, 'http://localhost').pathname.slice(1) || 'index.html';
      if (!siteFileAllowed(path) || await realpath(join(root, path)) !== join(root, path)) throw new Error('资源不存在');
      const data = await readMaterial(root, path);
      response.writeHead(200, { 'content-type': mime[extname(path)], 'x-content-type-options': 'nosniff' });
      response.end(request.method === 'HEAD' ? undefined : data);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', ready); });
  console.log(`http://127.0.0.1:${server.address().port}/`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, first, second, ...rest] = process.argv.slice(2);
    if (command === 'build' && first && second && !rest.length) await build(first, second);
    else if (command === 'serve' && first && !rest.length && (second === undefined || /^\d{1,5}$/.test(second) && +second <= 65535)) {
      await serve(first, second === undefined ? 0 : Number(second));
    } else throw new Error('用法：node site.mjs build <材料清单.json> <新输出目录> 或 node site.mjs serve <网页目录> [端口]');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
