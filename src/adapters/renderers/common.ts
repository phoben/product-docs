import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import { canonicalPath, canonicalProjectPath } from '../../core/paths.ts';

/** 成品中的讲解保留可读文字，图片已由独立素材显示，不再把 Markdown 地址读进字幕。 */
export function plainMarkdown(text: string) {
  const clean = (value: string) => value.replace(/<!--.*?-->/gs, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '').replace(/\*\*([^\n]+?)\*\*/g, '$1').replace(/(?<![\p{L}\p{N}_])__([^\n]+?)__(?![\p{L}\p{N}_])/gu, '$1');
  const parts: string[] = [];
  let offset = 0;
  // 行内代码里的文件名、运算符和字段是字面值，不参加格式清理。
  for (const match of text.matchAll(/(`+)([\s\S]*?)\1(?!`)/g)) {
    parts.push(clean(text.slice(offset, match.index)), match[2]);
    offset = match.index + match[0].length;
  }
  return [...parts, clean(text.slice(offset))].join('').trim();
}
/** WebVTT 用空行分隔字幕条目，正文段落空行不能提前结束同一条讲解。 */
export function webVttText(text: string) {
  return text.replace(/\r\n?/g, '\n').replace(/\n[ \t]*\n+/g, '\n').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** 只允许访问项目 build/product-docs 下的真实目录，逐级拒绝符号链接。 */
export async function safePublicationPath(project: string, candidate: string): Promise<string> {
  const root = await canonicalPath(project);
  const absolute = await canonicalProjectPath(project, candidate);
  const path = relative(root, absolute);
  if (!(path === join('build', 'product-docs') || path.startsWith(join('build', 'product-docs') + sep))) throw new Error('成品位置必须在项目 build/product-docs 内。');
  return absolute;
}
export async function publicationDirectory(project: string, format: string) {
  const path = await safePublicationPath(project, join('build/product-docs', format, randomUUID()));
  await mkdir(path, { recursive: true });
  return path;
}
