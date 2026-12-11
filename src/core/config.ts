import { readFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';

export async function documentationDirectory(project: string) {
  const root = resolve(project);
  let configured = 'docs/product';
  try {
    const value = JSON.parse(await readFile(resolve(root, 'product-docs.config.json'), 'utf8'));
    if (value.schema_version !== '1.0' || typeof value.docs_dir !== 'string' || !value.docs_dir) throw new Error('项目配置的版本或资料位置无效');
    configured = value.docs_dir;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const result = resolve(root, configured);
  const path = relative(root, result);
  if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) throw new Error('配置中的资料位置须位于目标项目内，外部资料请显式提供路径');
  return result;
}

/** 来源可以在项目外部，配置中的相对路径始终相对于项目根目录解析。 */
export async function configuredSources(project: string): Promise<string[]> {
  const root = resolve(project);
  let paths = ['.'];
  try {
    const value = JSON.parse(await readFile(resolve(root, 'product-docs.config.json'), 'utf8'));
    if (value.schema_version !== '1.0') throw new Error('项目配置版本不受支持');
    if (value.sources !== undefined) {
      if (!Array.isArray(value.sources) || !value.sources.length
        || value.sources.some((source: { path?: unknown } | null) => !source || typeof source.path !== 'string' || !source.path)) throw new Error('项目来源配置须为非空本地路径列表');
      paths = value.sources.map((source: { path: string }) => source.path);
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return paths.map(path => resolve(root, path));
}
