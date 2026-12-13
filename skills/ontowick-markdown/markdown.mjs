import { createHash } from 'node:crypto';
import { posix } from 'node:path';

const entry = 'README.md';
const imageFile = /^images\/[a-f0-9]{64}\.(?:png|jpg|webp)$/;
const imageLink = /!\[((?:\\[^\n]|[^[\]\\])*)\]\((?:<([^<>\n]+)>|([^()\s]+))\)/g;
const boundary = /^ {0,3}<!--\s*(product-docs:(?:begin|end)|reader:(?:begin|end|omit-begin|omit-end))\s+([^<>]+?)\s*-->\s*$/;
const maintenanceMarkers = [
  /(?:product-docs|pdocs|ontowick)\s*:\s*(?:owner|begin|end)|(?:generator|owner)\s*[:=]\s*["']?(?:ontowick|product-docs|pdocs)/i,
  /\bname\s*=\s*["'](?:generator|owner)["'][^>]*\bcontent\s*=\s*["'](?:ontowick|product-docs|pdocs)/i,
  /\.product-docs\b|(?:selection-grants|maintenance|publication|internal-manifest|receipt)\.json\b|\b(?:claim|evidence|artifact)_[a-f0-9]{8}-/i,
  /本轮实测|制作说明|制作记录|测试收据|交接记录|待脱敏|生产环境待核验/,
];
const maintenance = text => maintenanceMarkers.some(marker => marker.test(text));
const normalized = text => text.normalize('NFKC').toLowerCase().trim();
const escape = text => text.replace(/[\\\x60*_{}[\]()<>#!|&~]/g, '\\$&');
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const allowMarkdown = path => path === entry || imageFile.test(path);

export function imageExtension(path, bytes) {
  const ext = posix.extname(path).toLowerCase().replace('.jpeg', '.jpg');
  if (ext === '.png' && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (ext === '.jpg' && bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpg';
  if (ext === '.webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
}

function linesOf(text) {
  let fence;
  return text.replace(/\r\n?/g, '\n').split('\n').map((text, index) => {
    const mark = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(text);
    const code = !!fence;
    if (fence && mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = undefined;
    else if (!fence && mark && (mark[1][0] !== '\x60' || !mark[2].includes('\x60'))) fence = mark[1];
    return { text, line: index + 1, code: code || !!fence, open: !!fence };
  });
}

function knownTerms(text, restricted) {
  const value = normalized(text);
  const plain = value.replace(/[\\*_~\x60\u200b-\u200f\u2060\ufeff]/g, '');
  return restricted.some(term => value.includes(term) || plain.includes(term));
}

function visibleMarkup(text) {
  // 只有成对且长度相同的行内代码标记可以遮掉标记里的 Markdown 语法。
  return text.replace(/(?<![\\\x60])(\x60+)(?!\x60).*?(?<!\x60)\1(?!\x60)/g, '');
}

export function inspectMarkdown(file, paths, restricted = []) {
  const diagnostics = [];
  if (file.path !== entry) {
    if (!imageFile.test(file.path) || !imageExtension(file.path, file.bytes)) diagnostics.push({ code: 'INVALID_IMAGE', file: file.path });
    if (maintenance(file.bytes.toString()) || knownTerms(file.bytes.toString(), restricted)) diagnostics.push({ code: 'IMAGE_REVIEW_REQUIRED', file: file.path });
    return diagnostics;
  }
  const lines = linesOf(file.bytes.toString());
  for (const { text, line, code } of lines) {
    const report = code => diagnostics.push({ code, file: file.path, line });
    if (maintenance(text) || !code && maintenance(text.replace(/[\\*_~\x60]/g, ''))) report('MAINTENANCE_CONTENT');
    if (knownTerms(text, restricted)) report('RESTRICTED_TERM');
    if (code) continue;
    const markup = visibleMarkup(text);
    for (const [, , angled, bare] of markup.matchAll(imageLink)) {
      if (!imageFile.test(angled ?? bare) || !paths.has(angled ?? bare)) report('IMAGE_MISSING');
    }
    const remaining = markup.replace(imageLink, '').replace(/^(?: {0,3}> ?)+/, '');
    // 读者包只需要正文和图片。其他链接、HTML 以及可能生成链接的语法交回作者复核。
    const unescaped = remaining.replace(/\\\\|\\[<>[\]&]/g, '');
    if (/[<>]|\[|&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);|\b(?:https?|file|data):|\bwww\.|(?:^|\s)(?:[a-z]:[\\/]|\\\\)/i.test(unescaped)) report('REFERENCE_REVIEW_REQUIRED');
    if (/^ {0,3}(?:>|(?:[-+*]|\d+[.)])\s+).*(?:\x60{2,}|~{3,})/.test(text)) report('MARKUP_REVIEW_REQUIRED');
  }
  if (lines.at(-1)?.open) diagnostics.push({ code: 'UNCLOSED_CODE_BLOCK', file: file.path, line: lines.length });
  return diagnostics;
}

function sourceLines(text, report) {
  const lines = linesOf(text);
  const marked = lines.some(line => !line.code && boundary.test(line.text));
  let block;
  const visible = [];
  for (const line of lines) {
    const mark = !line.code && boundary.exec(line.text);
    if (mark) {
      const [kind, action] = mark[1].split(':');
      const key = kind + ':' + action.replace(/(?:begin|end)$/, '') + mark[2];
      if (action.endsWith('begin') && !block) block = { key, omit: action.startsWith('omit'), line: line.line };
      else if (action.endsWith('end') && block?.key === key) block = undefined;
      else report('INVALID_SOURCE_BLOCK', line.line);
    } else if (!block?.omit) {
      if (!marked || block || !line.code && /^(?: {0,3}#{1,6}\s|\s*$)/.test(line.text)) visible.push(line);
      else if (line.text.trim()) report('UNCLASSIFIED_CONTENT', line.line);
    }
  }
  if (block) report('INVALID_SOURCE_BLOCK', block.line);
  if (lines.at(-1)?.open) report('UNCLOSED_CODE_BLOCK', lines.length);
  return { visible, marked };
}

export function buildMarkdown(title, material, restricted = []) {
  const diagnostics = [];
  const files = new Map();
  const byPath = new Map();
  const used = new Set();
  for (const image of material.images) {
    const ext = imageExtension(image.path, image.bytes);
    if (!ext) {
      diagnostics.push({ code: 'INVALID_IMAGE', file: image.path });
      continue;
    }
    const path = 'images/' + sha(image.bytes) + '.' + ext;
    const file = { path, bytes: image.bytes };
    files.set(path, file);
    byPath.set(path, path);
    if (!byPath.has(image.path)) byPath.set(image.path, path);
    if (image.sourcePath) byPath.set(image.sourcePath, path);
  }
  const chapterByMaterial = [];
  const sections = material.sections ?? [{ text: material.text }];
  const result = [];
  for (const [index, section] of sections.entries()) {
    const sectionImages = new Set();
    // 知识章节只接受本章节授权的图片及其原稿路径。
    const links = section.images ? new Map(section.images.flatMap(({ sourcePath, path }) => [
      [sourcePath, byPath.get(path)], [path, byPath.get(path)],
    ])) : byPath;
    const report = (code, line) => diagnostics.push({ code, file: 'source', line, ...(material.sections ? { section: index + 1 } : {}) });
    const { visible, marked } = sourceLines(section.text, report);
    const content = visible.map(({ text, line, code }) => {
      if (code) return text;
      return text.replace(imageLink, (link, alt, angled, bare) => {
        const reference = angled ?? bare;
        const path = links.get(reference) ?? links.get(reference.replace(/^\.\//, ''));
        if (!path) {
          report('IMAGE_MISSING', line);
          return link;
        }
        sectionImages.add(path);
        return '![' + alt + '](' + path + ')';
      });
    });
    if (material.sections) {
      const first = content.findIndex(line => line.trim());
      const heading = /^#{1,6}\s+(.+)$/.exec(content[first] ?? '');
      const chapter = (index + 1) + '. ' + escape(heading?.[1] ?? '操作要点');
      if (chapter.length > 240) report('CHAPTER_TITLE_TOO_LONG', visible[first]?.line ?? 1);
      if (heading) content.splice(first, 1);
      chapterByMaterial.push(chapter);
      result.push('## ' + chapter, '');
    }
    result.push(...content, '');
    const attachments = section.images ?? (!marked && !material.sections ? material.images : []);
    for (const { path: source } of attachments) {
      const path = byPath.get(source);
      const image = material.images.find(image => image.path === source);
      if (path && image && !sectionImages.has(path)) {
        result.push('![' + escape(image.label) + '](' + path + ')', '');
        sectionImages.add(path);
      }
    }
    for (const path of sectionImages) used.add(path);
  }
  const body = result.join('\n').trim();
  if (!body) diagnostics.push({ code: 'READER_CONTENT_MISSING', file: 'source' });
  const firstHeading = /^#\s/.test(body);
  const markdown = (firstHeading ? '' : '# ' + escape(title) + '\n\n') + body + '\n';
  const readerFiles = [{ path: entry, bytes: Buffer.from(markdown) }, ...[...files.values()].filter(file => used.has(file.path))];
  const paths = new Set(readerFiles.map(file => file.path));
  for (const file of readerFiles) diagnostics.push(...inspectMarkdown(file, paths, restricted));
  return { entry, files: readerFiles, chapterByMaterial, diagnostics };
}
