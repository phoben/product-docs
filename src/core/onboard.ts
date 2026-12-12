import { lstat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, relative } from 'node:path';
import { currentHost, hosts, type HostName } from '../adapters/hosts/index.ts';
import { optionalDependencyFile } from '../dependencies/project-lock.ts';
import { documentationDirectory, sourceSettings } from './config.ts';
import { initialize, managedRuleBlock, registeredPlatforms } from './install.ts';
import { canonicalPath, canonicalProjectPath } from './paths.ts';
import { orchestrateTask } from './orchestration/task.ts';
import { discoveryAuthorization } from '../adapters/hosts/discovery.ts';
import { migrationLock } from './migration/apply.ts';

const configFile = 'product-docs.config.json';
const knowledgePath = 'docs/knowledge/revisions';

async function exists(root: string, file: string) {
  try {
    await lstat(await canonicalProjectPath(root, file));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** 只沿当前目录的祖先查找，不枚举同级项目。Git 工作树的 .git 可以是文件。 */
export async function projectDirectory(directory: string) {
  const original = await canonicalPath(directory);
  const containers = [homedir(), tmpdir()];
  let declared: string | undefined;
  for (let root = original; dirname(root) !== root; root = dirname(root)) {
    if (containers.some(container => relative(container, root) === '')) break;
    for (const marker of ['.git', configFile, 'ontowick.config.json', '.product-docs/install-manifest.json',
      knowledgePath, 'docs/product/manifest.json', '.product-docs/install-journal.json']) {
      if (await exists(root, marker)) return { root, identified: true };
    }
    if (!declared) {
      for (const marker of ['package.json', 'pyproject.toml', 'pom.xml', 'Cargo.toml', 'go.mod']) {
        if (await exists(root, marker)) { declared = root; break; }
      }
    }
  }
  return { root: declared ?? original, identified: Boolean(declared) };
}

function defaultLanguage(goal?: string): 'en' | 'zh-CN' {
  if (goal && /\p{Script=Han}/u.test(goal)) return 'zh-CN';
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG ||
    Intl.DateTimeFormat().resolvedOptions().locale;
  return /^en(?:[_.-]|$)/i.test(locale) ? 'en' : 'zh-CN';
}

export async function onboard(directory: string, options: { goal?: string; host?: HostName; yes: boolean; language?: 'zh-CN' | 'en' }) {
  const { root, identified } = await projectDirectory(directory);
  const project_root = root;
  const configText = await optionalDependencyFile(root, configFile);
  const config = configText === null ? undefined : JSON.parse(configText);
  const registered = await registeredPlatforms(root);
  const host = options.host ?? currentHost() ?? (registered.length === 1 ? registered[0] : undefined);
  if (!host) return { status: 'needs_user', code: 'HOST_UNRESOLVED', project_root, message: '请确定当前使用的宿主。' };
  const installed = registered.includes(host);
  if (!installed && !options.yes && !await discoveryAuthorization(host, root, identified))
    return { status: 'needs_user', code: 'PROJECT_AUTHORIZATION_REQUIRED', project_root, host };
  if (await exists(root, '.product-docs/install-journal.json') || await exists(root, '.product-docs/install.lock')) {
    return { status: 'blocked', code: 'INSTALL_RECOVERY_REQUIRED', project_root, host, next: 'recover' };
  }
  if (await exists(root, migrationLock)) {
    return { status: 'blocked', code: 'MIGRATION_INCOMPLETE', project_root, host, next: 'migrate recover',
      message: '发现旧资料切换事务，请核对计划和写入者状态后恢复。' };
  }
  const settings = await sourceSettings(root);
  const legacyDocs = await documentationDirectory(root);
  const legacyManifest = (await optionalDependencyFile(legacyDocs, 'manifest.json')) ?? (legacyDocs === root ? null : await optionalDependencyFile(root, 'manifest.json'));
  const hasKnowledge = await exists(root, knowledgePath);
  const existingRules = await Promise.all(registered.map(name => optionalDependencyFile(root, hosts[name].rules)));
  const hasCore = existingRules.some(rule => rule && managedRuleBlock(rule)?.value.includes('ontowick context'));
  if (await exists(root, 'ontowick.config.json') || !hasKnowledge && (legacyManifest !== null ||
    await exists(root, '.product-docs/migrations') || config && !hasCore)) {
    return { status: 'needs_user', code: 'MIGRATION_REVIEW_REQUIRED', project_root, host, next: 'migrate plan',
      message: '发现既有资料或接入配置，先预检，再按原有资料的接管与迁移流程处理。' };
  }
  const suggestedLanguage = options.language ?? defaultLanguage(options.goal);
  if (!installed) await initialize(root, { host, defaultLanguage: suggestedLanguage });
  const currentConfig = installed ? config : JSON.parse((await optionalDependencyFile(root, configFile))!);
  const packageText = await optionalDependencyFile(root, 'package.json');
  let project_name = basename(root);
  if (packageText) {
    try {
      const name: unknown = JSON.parse(packageText).name;
      if (typeof name === 'string' && name.trim()) project_name = name;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const context = await orchestrateTask(root, options.goal ? 'context' : 'prepare', options.goal ? [options.goal] : []);
  return { status: context.status, action: installed ? 'reused' : 'initialized', project_root, project_name, host,
    language: currentConfig?.language ?? suggestedLanguage,
    sources: settings.map(source => source.path), context };
}
