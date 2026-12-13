import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

/** 先检查原路径的各级链接，再展开现有祖先，保留尚未创建的路径尾部。 */
export async function canonicalPath(candidate: string): Promise<string> {
  const absolute = resolve(candidate);
  let current = parse(absolute).root;
  const parts = relative(current, absolute).split(sep).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    const next = join(current, part);
    try {
      const info = await lstat(next);
      if (info.isSymbolicLink()) throw new Error('项目路径不能经过符号链接');
      current = next;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return resolve(await realpath(current), ...parts.slice(index));
    }
  }
  return realpath(current);
}

/** 短文件名、长文件名和大小写别名先统一到物理路径，再判定项目归属。 */
export async function canonicalProjectPath(project: string, candidate: string): Promise<string> {
  const root = await canonicalPath(project);
  const requested = isAbsolute(candidate) ? candidate : resolve(root, candidate);
  for (let attempt = 0; attempt < 3; attempt++) {
    const target = await canonicalPath(requested);
    if (containsPath(root, target)) return target;

    // NTFS 可能把正在删除的句柄报告为卷根下的内部路径。重新检查原路径，不使用该内部路径。
    const deleted = process.platform === 'win32' && (containsPath(root, requested) || containsPath(resolve(project), requested)) &&
      /^\$Extend\\\$Deleted\\[0-9a-f]{24}(?:\\|$)/i.test(relative(parse(root).root, target));
    if (!deleted) throw new Error('目标路径须位于项目内');
  }
  throw Object.assign(new Error('项目路径正在删除，请重试'), { code: 'ENOENT' });
}

function containsPath(root: string, target: string) {
  const nested = relative(root, target);
  return nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested);
}
