import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { canonicalPath, canonicalProjectPath } from './paths.ts';
import { normalizedDirectories } from '../adapters/sources/selection.ts';
import { object } from '../schema/knowledge.ts';
import { readOptional } from './knowledge/transaction.ts';

export async function deliverySummaryPreference(root: string) {
  try {
    const config: unknown = JSON.parse(await readOptional(root, 'product-docs.config.json') ?? '{}');
    if (object(config) && (config.delivery_summary === 'risks' || config.delivery_summary === 'off')) return config.delivery_summary;
    if (object(config) && (config.delivery_summary === undefined || config.delivery_summary === 'helpful')) return 'helpful';
  } catch {
    // 项目偏好暂不可读时保留主答复的缺口提示。
  }
  return 'off';
}

export async function documentationDirectory(project: string) {
  const root = await canonicalPath(project);
  let configured = 'docs/product';
  try {
    const value = JSON.parse(await readFile(await canonicalProjectPath(root, 'product-docs.config.json'), 'utf8'));
    if (value.schema_version !== '1.0' || typeof value.docs_dir !== 'string' || !value.docs_dir) throw new Error('项目配置的版本或资料位置无效');
    configured = value.docs_dir;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return canonicalProjectPath(root, configured);
}

export function knowledgeRevisionDirectories(project: string) {
  return ['docs/knowledge/revisions', 'docs/knowledge/scope-reports', 'docs/knowledge/content', 'docs/knowledge/reliability']
    .map(path => resolve(project, path));
}

/** 来源可以在项目外部，配置中的相对路径始终相对于项目根目录解析。 */
export async function configuredSources(project: string): Promise<string[]> {
  return (await sourceSettings(project)).map(source => source.path);
}

export async function sourceSettings(project: string) {
  const root = await canonicalPath(project);
  let sources: Array<{ path: string; include_directories?: string[] }> = [{ path: '.' }];
  try {
    const value = JSON.parse(await readFile(await canonicalProjectPath(root, 'product-docs.config.json'), 'utf8'));
    if (value.schema_version !== '1.0') throw new Error('项目配置版本不受支持');
    if (value.sources !== undefined) {
      if (!Array.isArray(value.sources) || !value.sources.length
        || value.sources.some((source: { path?: unknown } | null) => !source || typeof source.path !== 'string' || !source.path)) throw new Error('项目来源配置须为非空本地路径列表');
      sources = value.sources;
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return Promise.all(sources.map(async source => ({
    path: await canonicalPath(resolve(root, source.path)),
    includeDirectories: normalizedDirectories(source.include_directories ?? []),
  })));
}
