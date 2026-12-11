import { lstat, mkdir, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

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
