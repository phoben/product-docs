import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import { canonicalPath, canonicalProjectPath } from '../../core/paths.ts';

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
