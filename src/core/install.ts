import { mkdir, readFile, writeFile, rename, rm, lstat } from 'node:fs/promises';
import { resolve, join, isAbsolute, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { hosts, probeHost, convertRole, knowledgeRules, type HostName } from '../adapters/hosts/index.ts';
import { assertCheckpointSettled } from './checkpoint.ts';
import { inspectEnvironment } from '../dependencies/environments.ts';
import { sitePython } from '../dependencies/site.ts';
import { probeDependencies } from '../dependencies/catalog.ts';
import { detectEgo } from '../dependencies/ego.ts';
import { parseProjectDependencyLock, readProjectDependencyLock, optionalDependencyFile, withProjectDependencyLock, dependencyHash, portableRuntimeLock } from '../dependencies/project-lock.ts';
import { hookAssetPlans } from '../adapters/hosts/hook-install.ts';

const begin = '<!-- product-docs:begin -->';
const end = '<!-- product-docs:end -->';
const skillNames = ['manual-generate', 'manual-site', 'manual-update', 'manual-audit', 'manual-pdf', 'manual-slides', 'manual-video'];
const skillPath = (host: HostName, skill: string, file = 'SKILL.md') => `${hosts[host].skills_directory}/${skill}/${file}`;
const siteScriptPath = (host: HostName) => skillPath(host, 'manual-site', 'site.mjs');
const videoSupport = ['make-video.mjs', 'storyboard.example.json', 'review.md'];
const rolePath = (host: HostName) => `${hosts[host].roles_directory}/feature-discovery.${host === 'claude' ? 'md' : 'toml'}`;
export const managedFiles = ['product-docs.config.json', 'product-docs.lock.json', '.product-docs/checkpoint-guide.md', '.product-docs/inputs/README.md', ...Object.values(hosts).flatMap(host => [
  ...skillNames.map(name => skillPath(host.name, name)),
  siteScriptPath(host.name),
  ...videoSupport.map(file => skillPath(host.name, 'manual-video', file)),
  rolePath(host.name),
])];
const hookFiles = ['.codex/hooks.json', '.claude/settings.json', '.product-docs/codex-hooks.json', '.product-docs/claude-hooks.json'];
const hookRecoveryFiles = ['codex', 'claude'].flatMap(name => [`.product-docs/${name}-hooks-journal.json`, `.product-docs/${name}-hooks.lock`]);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
interface Owned { path: string; hash: string }
interface Manifest { schema_version: string; files: Owned[]; block_hash: string; rules_hashes?: Record<string, string>; hosts?: HostName[] }
interface Journal { schema_version: '1.0'; status: 'prepared' | 'committed'; changes: { path: string; original: string | null; intended: string | null }[]; backup: string }
export interface InitializeOptions { host?: HostName; hosts?: HostName[]; docsDir?: string; language?: string; defaultLanguage?: 'zh-CN' | 'en'; sources?: string[]; hooks?: boolean; artifactSkills?: boolean; cliEntry?: string }
function platformList(value: unknown): HostName[] {
  if (!Array.isArray(value) || !value.length || value.some(host => typeof host !== 'string' || !Object.hasOwn(hosts, host)) || new Set(value).size !== value.length) throw new Error('请选择至少一个有效平台，且不能重复');
  return value;
}
function manifestHosts(manifest: Manifest): HostName[] {
  return platformList(manifest.hosts ?? (manifest.rules_hashes ? Object.keys(manifest.rules_hashes).map(file => file === 'CLAUDE.md' ? 'claude' : 'codex') : ['codex']));
}
export async function registeredPlatforms(directory: string): Promise<HostName[]> {
  const raw = await optionalDependencyFile(directory, '.product-docs/install-manifest.json');
  if (raw === null) return [];
  const value = JSON.parse(raw) as Manifest;
  if (value.schema_version !== '1.0' || !Array.isArray(value.files) || typeof value.block_hash !== 'string') throw new Error('安装归属记录无效，不能推断已注册平台');
  return manifestHosts(value);
}
async function text(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
async function safe(root: string, relative: string) {
  if (isAbsolute(relative) || relative.split(/[\\/]/).some(part => part === '..' || !part)) throw new Error('安装路径必须是项目内的相对路径');
  if ((await lstat(root)).isSymbolicLink()) throw new Error('项目根目录是符号链接，停止写入');
  let current = root;
  for (const part of relative.split('/')) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error(`路径是符号链接，停止写入 ${relative}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return current;
}

async function ownerActive(lock: string): Promise<boolean | undefined> {
  try { if ((await lstat(join(lock, 'owner.json'))).isSymbolicLink()) return undefined; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  const contents = await text(join(lock, 'owner.json'));
  if (!contents) return undefined;
  let pid: number;
  try { pid = JSON.parse(contents).pid; } catch { return undefined; }
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? false : true;
  }
}

async function atomicText(target: string, contents: string, expected?: string | null) {
  await mkdir(dirname(target), { recursive: true });
  const temporary = target + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, contents, { flag: 'wx' });
  try {
    if (expected !== undefined && (await text(target) ?? null) !== expected) throw new Error('文件在计划后发生变化，保留用户内容并停止写入');
    await rename(temporary, target);
  } finally { await rm(temporary, { force: true }); }
}

async function assertOriginals(root: string, changes: Journal['changes']) {
  for (const change of changes) {
    if ((await text(await safe(root, change.path)) ?? null) !== change.original) throw new Error(`文件在计划后发生变化，停止覆盖 ${change.path}`);
  }
}

async function applyChange(root: string, change: Journal['changes'][number]) {
  const target = await safe(root, change.path);
  if ((await text(target) ?? null) !== change.original) throw new Error(`文件在计划后发生变化，停止覆盖 ${change.path}`);
  if (change.intended === change.original) return;
  if (change.intended === null) await rm(target, { force: true });
  else await atomicText(target, change.intended, change.original);
}

async function loadJournal(root: string): Promise<Journal | undefined> {
  const contents = await text(await safe(root, '.product-docs/install-journal.json'));
  if (!contents) return undefined;
  const journal = JSON.parse(contents) as Journal;
  const allowed = ['AGENTS.md', 'CLAUDE.md', ...managedFiles, ...hookFiles, ...hookRecoveryFiles, '.product-docs/install-manifest.json'];
  if (journal.schema_version !== '1.0' || !['prepared', 'committed'].includes(journal.status) || !Array.isArray(journal.changes)
    || journal.changes.length < 1 || journal.changes.length > allowed.length || new Set(journal.changes.map(item => item.path)).size !== journal.changes.length
    || journal.changes.some(item => !allowed.includes(item.path) || !(item.original === null || typeof item.original === 'string') || !(item.intended === null || typeof item.intended === 'string'))) {
    throw new Error('安装恢复日志无效，请保留日志并核实备份');
  }
  return journal;
}

async function restoreJournal(root: string, journal: Journal, checkBudget?: () => void) {
  // 先检查全部目标，发现用户修改时不执行部分回滚。
  for (const item of journal.changes) {
    checkBudget?.();
    const current = await text(await safe(root, item.path)) ?? null;
    if (current !== item.original && current !== item.intended) throw new Error(`恢复冲突，文件已有用户修改 ${item.path}`);
  }
  checkBudget?.();
  if (journal.status === 'committed') {
    for (const item of journal.changes) {
      if ((await text(await safe(root, item.path)) ?? null) !== item.intended) throw new Error(`已提交安装的文件不一致 ${item.path}`);
    }
  } else {
    for (const item of [...journal.changes].reverse()) {
      const target = await safe(root, item.path);
      const current = await text(target) ?? null;
      if (current === item.original) continue;
      if (current !== item.intended) throw new Error(`恢复冲突，文件已有用户修改 ${item.path}`);
      if (item.original === null) await rm(target);
      else await atomicText(target, item.original, current);
    }
  }
  await rm(await safe(root, '.product-docs/install-journal.json'));
}
async function commitAssetPlan(root: string, changes: Journal['changes']) {
  const backup = join(root, '.product-docs/backups', randomUUID());
  await mkdir(backup, { recursive: true });
  await writeFile(join(backup, 'originals.json'), JSON.stringify(Object.fromEntries(changes.map(item => [item.path, item.original])), null, 2));
  const journal: Journal = { schema_version: '1.0', status: 'prepared', backup, changes };
  const file = await safe(root, '.product-docs/install-journal.json');
  if (await text(file) !== undefined) throw new Error('存在未完成安装事务，请先运行 pdocs recover');
  await assertOriginals(root, changes);
  await atomicText(file, JSON.stringify(journal, null, 2), null);
  try {
    for (const change of changes) await applyChange(root, change);
    journal.status = 'committed';
    await atomicText(file, JSON.stringify(journal, null, 2));
    await rm(file);
  } catch (error) { await restoreJournal(root, journal); throw error; }
  return backup;
}

async function confirmInstallationBackup(root: string, journal: Journal) {
  const backupName = typeof journal.backup === 'string' ? basename(journal.backup) : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(backupName)) {
    throw new Error('安装事务缺少可核对的项目内备份');
  }
  const backup = await safe(root, `.product-docs/backups/${backupName}/originals.json`);
  const file = await lstat(backup);
  if (!file.isFile() || file.size > 4 * 1024 * 1024) throw new Error('安装备份无法在自动恢复预算内核对');
  const originals = JSON.parse(await readFile(backup, 'utf8')) as Record<string, unknown>;
  if (!originals || Object.keys(originals).length !== journal.changes.length ||
      journal.changes.some(item => !Object.hasOwn(originals, item.path) || originals[item.path] !== item.original)) {
    throw new Error('安装备份与事务记录不符');
  }
}

async function recoverInstallationFiles(directory: string, checkBudget?: () => void) {
  const root = resolve(directory);
  const lock = await safe(root, '.product-docs/install.lock');
  const recoveryLock = await safe(root, '.product-docs/recovery.lock');
  await mkdir(recoveryLock);
  let ownsLock = false;
  try {
    try {
      await lstat(lock);
      const active = await ownerActive(lock);
      if (active !== false) throw new Error(active ? '安装进程仍在运行，不能恢复' : '无法确认安装锁归属，请核实 owner.json');
      ownsLock = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(lock);
      ownsLock = true;
    }
    await writeFile(await safe(root, '.product-docs/install.lock/owner.json'), JSON.stringify({ pid: process.pid }));
    const journal = await loadJournal(root);
    if (journal) {
      if (checkBudget) await confirmInstallationBackup(root, journal);
      await restoreJournal(root, journal, checkBudget);
    }
    return { status: 'completed', message: journal?.status === 'committed' ? '已确认安装提交并清理中断记录。' : '已恢复安装前状态。' };
  } finally {
    if (ownsLock) await rm(lock, { recursive: true });
    await rm(recoveryLock, { recursive: true });
  }
}
export function managedRuleBlock(value: string) {
  const first = value.indexOf(begin), last = value.indexOf(end);
  if (first < 0 && last < 0) return undefined;
  if (first < 0 || last < first || value.indexOf(begin, first + begin.length) >= 0 || value.indexOf(end, last + end.length) >= 0)
    throw new Error('受管规则标记不完整或重复，请先处理 AGENTS.md');
  return { start: first, end: last + end.length, value: value.slice(first, last + end.length) };
}
async function initializeFiles(directory: string, options: InitializeOptions = {}) {
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  await safe(root, '.product-docs');
  const local = join(root, '.product-docs');
  await mkdir(local, { recursive: true });
  const lock = await safe(root, '.product-docs/install.lock');
  await mkdir(lock);
  try {
    await writeFile(await safe(root, '.product-docs/install.lock/owner.json'), JSON.stringify({ pid: process.pid }));
    if (await loadJournal(root)) throw new Error('存在未完成安装，请先运行 pdocs recover');
    const manifestPath = await safe(root, '.product-docs/install-manifest.json');
    const saved = await text(manifestPath);
    const manifest: Manifest | undefined = saved ? JSON.parse(saved) : undefined;
    const existingConfig = await text(await safe(root, 'product-docs.config.json'));
    const configured = existingConfig ? JSON.parse(existingConfig) : {};
    const selected = platformList(options.hosts ?? [options.host ?? configured.host ?? 'codex']);
    const installedHosts = [...new Set<HostName>([...(manifest ? manifestHosts(manifest) : []), ...selected])];
    const ruleHashes = manifest?.rules_hashes ?? (manifest ? { 'AGENTS.md': manifest.block_hash } : {});
    if (options.docsDir !== undefined && (!options.docsDir.trim() || isAbsolute(options.docsDir) || options.docsDir.split(/[\\/]/).includes('..'))) throw new Error('资料目录必须是当前项目内的相对位置');
    if (options.sources !== undefined && (!Array.isArray(options.sources) || !options.sources.length || options.sources.some(path => typeof path !== 'string' || !path.trim()))) throw new Error('至少配置一个有效来源');
    if (options.language !== undefined && !['zh-CN', 'en'].includes(options.language)) throw new Error('语言支持 zh-CN 或 en');
    const config = JSON.stringify({ schema_version: '1.0', sources: [{ path: '.' }], docs_dir: 'docs/product', language: options.defaultLanguage ?? 'zh-CN', ...configured,
      ...(options.docsDir !== undefined ? { docs_dir: options.docsDir } : {}), ...(options.language ? { language: options.language } : {}),
      ...(options.sources ? { sources: options.sources.map(path => ({ path })) } : {}), host: installedHosts[0], hosts: installedHosts }, null, 2) + '\n';
    const lockContent = JSON.stringify({ schema_version: '1.0', capabilities: [], dependencies: [] }, null, 2) + '\n';
    const changes = new Map<string, string>();
    const originals = new Map<string, string | undefined>([['.product-docs/install-manifest.json', saved]]);
    const owned = new Map<string, Owned>((manifest?.files ?? []).map(item => [item.path, item]));
    // 项目共享锁是可移交数据，版本更新不视为用户接管，也不随宿主入口卸载。
    owned.delete('product-docs.lock.json');
    const inputs = [['product-docs.config.json', config], ['product-docs.lock.json', lockContent]];
    inputs.push(['.product-docs/checkpoint-guide.md', await readFile(fileURLToPath(new URL('../../docs/会话检查点.md', import.meta.url)), 'utf8')]);
    inputs.push(['.product-docs/inputs/README.md', await readFile(fileURLToPath(new URL('../../docs/CLI输入约定.md', import.meta.url)), 'utf8')]);
    const hookChanges: Journal['changes'] = [];
    const review: HostName[] = [];
    for (const name of selected) {
      const rules = knowledgeRules(name);
      const originalAgents = await text(await safe(root, rules.path));
      const agents = originalAgents ?? '', managed = managedRuleBlock(agents);
      if (managed && (!manifest || hash(managed.value) !== ruleHashes[rules.path])) throw new Error('受管规则已被修改或归属未知，请保留现有内容后处理冲突');
      const entry = `${begin}\n${rules.content}${end}`;
      changes.set(rules.path, managed ? agents.slice(0, managed.start) + entry + agents.slice(managed.end) : agents + (agents.endsWith('\n') || !agents ? '' : '\n') + entry + '\n');
      originals.set(rules.path, originalAgents); ruleHashes[rules.path] = hash(entry);
      for (const skill of skillNames) {
        const path = skillPath(name, skill);
        if (options.artifactSkills || owned.has(path)) {
          for (const file of skill === 'manual-video' ? ['SKILL.md', ...videoSupport] : ['SKILL.md']) {
            inputs.push([skillPath(name, skill, file), await readFile(new URL(`../../skills/${skill}/${file}`, import.meta.url), 'utf8')]);
          }
        }
      }
      if (options.artifactSkills || owned.has(skillPath(name, 'manual-site'))) {
        inputs.push([siteScriptPath(name), await readFile(new URL('../../skills/manual-site/site.mjs', import.meta.url), 'utf8')]);
      }
      if (options.artifactSkills || owned.has(rolePath(name))) {
        const role = convertRole(name, { name: 'feature-discovery', description: '从固定来源发现用户功能并返回有依据的资料', instructions: await readFile(new URL('../../agents/feature-discovery.md', import.meta.url), 'utf8') });
        inputs.push([role.path, role.content]);
      }
      if (options.hooks || await optionalDependencyFile(root, `.product-docs/${name}-hooks.json`) !== null) {
        const planned = await hookAssetPlans[name].install(root, { cli_entry: options.cliEntry ?? fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../index.ts' : '../index.js', import.meta.url)) });
        hookChanges.push(...planned);
        if (planned[0]?.original !== planned[0]?.intended) review.push(name);
      }
    }
    for (const [relative, contents] of inputs) {
      const target = await safe(root, relative!);
      const original = await text(target);
      if (relative === 'product-docs.config.json' && original !== existingConfig) throw new Error('项目配置在计划期间发生变化，停止覆盖');
      const ownership = manifest?.files.find(item => item.path === relative);
      if (relative === 'product-docs.lock.json') parseProjectDependencyLock(original ?? null);
      else if (original !== undefined && (!ownership || hash(original) !== ownership.hash))
        throw new Error(`配置已有用户内容，停止覆盖 ${relative}`);
      const next = relative === 'product-docs.lock.json' ? original ?? contents! : contents!;
      changes.set(relative!, next);
      originals.set(relative!, original);
      if (relative !== 'product-docs.lock.json') owned.set(relative!, { path: relative!, hash: hash(next) });
    }
    changes.set('.product-docs/install-manifest.json', JSON.stringify({ schema_version: '1.0', files: [...owned.values()], block_hash: ruleHashes['AGENTS.md'] ?? Object.values(ruleHashes)[0], rules_hashes: ruleHashes, hosts: installedHosts }, null, 2) + '\n');
    for (const change of hookChanges) { changes.set(change.path, change.intended!); originals.set(change.path, change.original ?? undefined); }
    const backup = await commitAssetPlan(root, [...changes].map(([path, intended]) => ({ path, intended, original: originals.get(path) ?? null })));
    return { status: 'completed', registered_platforms: installedHosts, updated_platforms: selected, hooks_review_required: review, artifacts: [...changes.keys()], backup, message: '已更新所选平台的项目资产。Hook 定义变化需按宿主原生规则审核，未修改信任记录。' };
  } finally { await rm(lock, { recursive: true }); }
}

async function uninstallFiles(directory: string, selected?: HostName[]) {
  const root = resolve(directory);
  const manifestPath = await safe(root, '.product-docs/install-manifest.json');
  const retainedExternal = ['本机 Node.js 和 Python 环境', '共享浏览器、官方技能及其他外部依赖', '.product-docs 中的工具缓存、锁定依赖和历史备份'];
  const local = await safe(root, '.product-docs');
  await mkdir(local, { recursive: true });
  const lock = await safe(root, '.product-docs/install.lock');
  await mkdir(lock);
  try {
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
    if (await loadJournal(root)) throw new Error('存在未完成事务，请先运行 recover');
    const saved = await text(manifestPath);
    if (!saved) return { status: 'completed', registered_platforms: [], retained: [], retained_external: retainedExternal, message: '没有本工具的安装归属记录，未删除任何文件。' };
    const manifest = JSON.parse(saved) as Manifest;
    if (manifest.schema_version !== '1.0' || !Array.isArray(manifest.files)) throw new Error('安装清单格式不受支持');
    const installed = manifestHosts(manifest), removing = platformList(selected ?? installed);
    if (removing.some(name => !installed.includes(name))) throw new Error('只能卸载已登记的平台');
    const remaining = installed.filter(name => !removing.includes(name));
    if (!remaining.length) for (const name of Object.keys(hosts) as HostName[]) {
      if (!installed.includes(name) && await optionalDependencyFile(root, `.product-docs/${name}-hooks.json`) !== null) throw new Error(`存在未登记的 ${name} Hook 资产；请先运行 init 纳入该平台，或 hooks remove 清理回调，保留项目配置`);
    }
    const belongsTo = (file: string, name: HostName) => file.startsWith(hosts[name].skills_directory + '/') || file.startsWith(hosts[name].roles_directory + '/');
    const changes: Journal['changes'] = [], retained: string[] = [];
    const owned: Owned[] = [];
    const retainedVideoSupport = new Set<string>();
    for (const name of removing) {
      const path = skillPath(name, 'manual-video');
      const previous = manifest.files.find(file => file.path === path);
      const current = previous && await text(await safe(root, path));
      if (current !== undefined && previous && hash(current) !== previous.hash) {
        for (const file of videoSupport) retainedVideoSupport.add(skillPath(name, 'manual-video', file));
      }
    }
    for (const name of removing) changes.push(...await hookAssetPlans[name].remove(root));
    for (const file of manifest.files) {
      if (!managedFiles.includes(file.path)) throw new Error('归属清单含未知文件，停止卸载');
      if (file.path === 'product-docs.lock.json') { retained.push(file.path); continue; }
      const platformAsset = installed.find(name => belongsTo(file.path, name));
      if (remaining.length && (!platformAsset || remaining.includes(platformAsset))) { owned.push(file); continue; }
      const current = await text(await safe(root, file.path));
      if (current === undefined) continue;
      if (hash(current) !== file.hash || retainedVideoSupport.has(file.path)) { retained.push(file.path); continue; }
      changes.push({ path: file.path, original: current, intended: null });
    }
    for (const [path, expected] of Object.entries(manifest.rules_hashes ?? { 'AGENTS.md': manifest.block_hash })) {
      if (path !== 'AGENTS.md' && path !== 'CLAUDE.md') throw new Error('规则归属未知');
      if (!removing.some(name => hosts[name].rules === path)) continue;
      const current = await text(await safe(root, path));
      if (!current) continue;
      const managed = managedRuleBlock(current);
      if (!managed || hash(managed.value) !== expected) { retained.push(path); continue; }
      changes.push({ path, original: current, intended: current.slice(0, managed.start) + current.slice(managed.end) });
    }
    if (remaining.length) {
      const configFile = 'product-docs.config.json', original = await text(await safe(root, configFile));
      const previous = manifest.files.find(file => file.path === configFile);
      if (!original || !previous || hash(original) !== previous.hash) throw new Error('项目配置已被用户修改，停止部分卸载，保留平台登记');
      const config = JSON.stringify({ ...JSON.parse(original), host: remaining[0], hosts: remaining }, null, 2) + '\n';
      changes.push({ path: configFile, original, intended: config });
      const ruleHashes = Object.fromEntries(Object.entries(manifest.rules_hashes ?? { 'AGENTS.md': manifest.block_hash }).filter(([file]) => remaining.some(name => hosts[name].rules === file)));
      const next = { ...manifest, hosts: remaining, files: owned.map(file => file.path === configFile ? { ...file, hash: hash(config) } : file), rules_hashes: ruleHashes, block_hash: ruleHashes['AGENTS.md'] ?? Object.values(ruleHashes)[0] };
      changes.push({ path: '.product-docs/install-manifest.json', original: saved, intended: JSON.stringify(next, null, 2) + '\n' });
    } else changes.push({ path: '.product-docs/install-manifest.json', original: saved, intended: null });
    await commitAssetPlan(root, changes);
    return { status: 'completed', removed_platforms: removing, registered_platforms: remaining, retained, retained_external: retainedExternal, message: '已移除所选平台未被接管的资产及其受管 Hook，保留其他平台、产品资料、成品和外部依赖。' };
  } finally { await rm(lock, { recursive: true }); }
}

async function installWithDependencyLock<T>(directory: string, operation: () => Promise<T>, recover = false) {
  return withProjectDependencyLock(directory, async () => {
    await assertCheckpointSettled(directory);
    if (await optionalDependencyFile(directory, '.product-docs/dependencies/runtime-journal.json') !== null) throw new Error('共享依赖存在未恢复事务，请先执行 deps recover');
    for (const host of ['codex', 'claude']) if (await optionalDependencyFile(directory, `.product-docs/${host}-hooks-journal.json`) !== null)
      throw new Error(`存在未完成的 ${host} Hook 事务，请在当前目录执行 pdocs hooks recover`);
    return operation();
  }, recover);
}
export async function initialize(directory: string, options: InitializeOptions = {}) {
  return installWithDependencyLock(directory, () => initializeFiles(directory, options));
}
export async function uninstall(directory: string, options: { hosts?: HostName[] } = {}) {
  return installWithDependencyLock(directory, async () => {
    return uninstallFiles(directory, options.hosts);
  });
}
export async function recoverInstallation(directory: string) { return installWithDependencyLock(directory, () => recoverInstallationFiles(directory), true); }

export async function recoverInterruptedInstallation(directory: string) {
  const deadline = performance.now() + 2_000;
  const checkBudget = () => {
    if (performance.now() >= deadline) throw new Error('项目接入恢复预算已耗尽');
  };
  try {
    const file = await safe(directory, '.product-docs/install-journal.json');
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > 4 * 1024 * 1024) return 'deferred' as const;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'deferred' as const;
  }
  try {
    const journal = await loadJournal(directory);
    if (!journal) return;
    await confirmInstallationBackup(directory, journal);
    checkBudget();
    await installWithDependencyLock(directory, () => recoverInstallationFiles(directory, checkBudget), true);
    return 'recovered' as const;
  } catch { return 'deferred' as const; }
}

/** 独立 Hook 入口也先统一预检，再复用项目资产事务提交，不按平台逐个落盘。 */
export async function manageProjectHooks(directory: string, operation: 'install' | 'remove' | 'recover', cliEntry?: string) {
  const action = async () => {
    const root = resolve(directory);
    await assertCheckpointSettled(root);
    if (await optionalDependencyFile(root, '.product-docs/dependencies/runtime-journal.json') !== null) throw new Error('共享依赖存在未恢复事务，请先执行 deps recover');
    if (operation === 'recover') await recoverInstallationFiles(root);
    else {
      for (const file of ['.product-docs/install.lock', '.product-docs/recovery.lock']) {
        try { await lstat(await safe(root, file)); throw new Error('存在安装或恢复锁，请先运行 pdocs recover'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    }
    const registered = await registeredPlatforms(root);
    const selected = operation === 'recover' ? Object.keys(hosts) as HostName[] : [...registered];
    if (operation === 'remove') for (const name of Object.keys(hosts) as HostName[]) {
      if (!selected.includes(name) && await optionalDependencyFile(root, `.product-docs/${name}-hooks.json`) !== null) selected.push(name);
    }
    if (!selected.length && operation === 'install') throw new Error('当前项目尚未初始化，请先运行 pdocs init');
    const changes: Journal['changes'] = [], review: HostName[] = [];
    for (const name of selected) {
      const planned = operation === 'install' ? await hookAssetPlans[name].install(root, { cli_entry: cliEntry ?? fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../index.ts' : '../index.js', import.meta.url)) })
        : operation === 'remove' ? await hookAssetPlans[name].remove(root) : await hookAssetPlans[name].recover(root);
      changes.push(...planned);
      if (operation === 'install' && planned[0]?.original !== planned[0]?.intended) review.push(name);
    }
    if (changes.length) await commitAssetPlan(root, changes);
    return { status: 'completed', platforms: selected, hooks_review_required: review, native_verification: 'not_verified', message: operation === 'recover' ? '已统一恢复当前项目的受管 Hook 事务；备份和用户内容保留。' : '已统一处理当前项目的平台 Hook，未修改原生信任记录。' };
  };
  return operation === 'recover' ? withProjectDependencyLock(directory, action, true) : installWithDependencyLock(directory, action);
}

/** 项目入口升级沿用同一受管归属、备份和恢复事务，不接管外部运行环境。 */
export async function upgrade(directory: string, options: { host?: HostName; cliEntry?: string } = {}) {
  const result = await installWithDependencyLock(directory, async () => {
    const selected = await registeredPlatforms(directory);
    if (!selected.length) throw new Error('当前目录尚未初始化，请先运行 pdocs init');
    return initializeFiles(directory, { hosts: selected, cliEntry: options.cliEntry });
  });
  return { ...result, message: '已按当前工具版本更新受管入口，外部依赖保持原归属，实际宿主加载仍需核验。' };
}

export async function doctor(directory: string, options: { host?: HostName } = {}) {
  const root = resolve(directory);
  const config = await text(await safe(root, 'product-docs.config.json'));
  const manifest = await text(await safe(root, '.product-docs/install-manifest.json'));
  const issues: string[] = [];
  const skills: string[] = [];
  let selected: HostName = options.host ?? 'codex';
  if (!config) issues.push('尚未初始化项目'); else {
    try {
      const parsed = JSON.parse(config);
      if (parsed.schema_version !== '1.0') issues.push('配置版本不受支持');
      if (!Object.hasOwn(hosts, options.host ?? parsed.host ?? 'codex')) issues.push('宿主配置无效');
      else selected = options.host ?? parsed.host ?? 'codex';
    }
    catch { issues.push('配置不是有效 JSON'); }
  }
  if (!manifest) issues.push('缺少本机安装归属记录');
  else {
    try {
      const ownership = JSON.parse(manifest) as Manifest;
      if (ownership.schema_version !== '1.0' || !Array.isArray(ownership.files) || typeof ownership.block_hash !== 'string') throw new Error('格式错误');
      for (const item of ownership.files) {
        if (!managedFiles.includes(item.path)) throw new Error('归属路径未知');
        if (item.path === 'product-docs.lock.json') continue;
        if (hash(await text(await safe(root, item.path)) ?? '') !== item.hash) issues.push(`受管文件已变化 ${item.path}`);
        else {
          const skill = skillNames.find(name => skillPath(selected, name) === item.path);
          if (skill) skills.push(skill);
        }
      }
      for (const [file, expected] of Object.entries(ownership.rules_hashes ?? { 'AGENTS.md': ownership.block_hash })) {
        if (!['AGENTS.md', 'CLAUDE.md'].includes(file)) throw new Error('规则归属路径未知');
        const managed = managedRuleBlock(await text(await safe(root, file)) ?? '');
        if (!managed || hash(managed.value) !== expected) issues.push(`受管规则已变化或缺失 ${file}`);
      }
    } catch { issues.push('安装归属记录无效'); }
  }
  const local = await safe(root, '.product-docs');
  try {
    if (await loadJournal(root)) issues.push('存在中断安装，请运行 pdocs recover');
    try {
      await lstat(await safe(root, '.product-docs/install.lock'));
      const active = await ownerActive(join(local, 'install.lock'));
      issues.push(active ? '安装进程正在运行' : active === false ? '存在中断安装锁，请运行 pdocs recover' : '安装锁归属未知');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  } catch (error) { issues.push(`无法诊断安装恢复状态：${(error as Error).message}`); }
  const host = probeHost(selected);
  const siteEnvironment = await inspectEnvironment(root, 'site');
  const selectedPython = siteEnvironment.current && siteEnvironment.status !== 'blocked' ? sitePython(siteEnvironment.current.project_root)
    : !siteEnvironment.registered ? sitePython(root) : undefined;
  let python: string | undefined;
  try { if (selectedPython) { await lstat(selectedPython); python = selectedPython; } }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const remotionEnvironment = await inspectEnvironment(root, 'remotion');
  const remotionProject = remotionEnvironment.current && remotionEnvironment.status !== 'blocked' ? remotionEnvironment.current.project_root
    : !remotionEnvironment.registered ? root : undefined;
  const dependencies = await probeDependencies({ python,
    remotionRuntime: remotionProject ? join(remotionProject, '.product-docs/tools/remotion') : undefined,
    skillPaths: remotionProject ? { 'remotion-skill': join(remotionProject, '.product-docs/remotion-host/.agents/skills/remotion-best-practices/SKILL.md') } : undefined });
  const ego = await detectEgo();
  let sharedLock: unknown;
  try {
    const { value } = await readProjectDependencyLock(root);
    sharedLock = Object.fromEntries(Object.entries(value.runtime_locks ?? {}).map(([key, pin]) => [key, { version: pin.version, sha256: pin.sha256 }]));
    if (await optionalDependencyFile(root, '.product-docs/dependencies/runtime-journal.json') !== null) issues.push('共享依赖存在未恢复事务，请执行 deps recover');
    for (const [id, selected] of [['site', siteEnvironment], ['remotion', remotionEnvironment]] as const) {
      const pin = value.runtime_locks?.[id];
      if (pin && selected.current) {
        const file = id === 'site' ? '.product-docs/tools/site-requirements.txt' : '.product-docs/tools/remotion/package-lock.json';
        if (selected.current.version !== pin.version || dependencyHash(portableRuntimeLock(id, await readFile(join(selected.current.project_root, file), 'utf8'))) !== pin.sha256) issues.push(`${id} 本机环境与共享版本锁不一致`);
      }
    }
  } catch (error) { issues.push(`共享依赖锁诊断失败：${(error as Error).message}`); }
  if (Number(process.versions.node.split('.')[0]) !== 24) issues.push('当前仅验证 Node.js 24');
  return { status: issues.length ? 'blocked' : 'completed', node: process.version, host, skills, dependencies, ego, shared_lock: sharedLock, site_environment: siteEnvironment, remotion_environment: remotionEnvironment,
    capabilities: { generation: 'needs_agent', browser: 'probe_with_runner', site: 'prepare_with_deps' }, issues,
    message: '已分项探测依赖与当前宿主的受管技能文件。实际加载技能或启动浏览器须另行验证。' };
}
