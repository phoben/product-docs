import { mkdir, readFile, writeFile, rename, rm, lstat } from 'node:fs/promises';
import { resolve, join, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { hosts, probeHost, convertRole, completionRules, type HostName } from '../adapters/hosts/index.ts';

const begin = '<!-- product-docs:begin -->';
const end = '<!-- product-docs:end -->';
const skillNames = ['manual-generate', 'manual-site', 'manual-update'];
const managedFiles = ['product-docs.config.json', 'product-docs.lock.json', ...Object.values(hosts).flatMap(host => [
  ...skillNames.map(name => `${host.skills_directory}/${name}/SKILL.md`),
  `${host.roles_directory}/feature-discovery.${host.name === 'claude' ? 'md' : 'toml'}`,
])];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
interface Owned { path: string; hash: string }
interface Manifest { schema_version: string; files: Owned[]; block_hash: string; rules_hashes?: Record<string, string>; hosts?: HostName[] }
interface Journal { schema_version: '1.0'; status: 'prepared' | 'committed'; changes: { path: string; original: string | null; intended: string }[]; backup: string }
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

async function atomicText(target: string, contents: string) {
  await mkdir(dirname(target), { recursive: true });
  const temporary = target + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, contents, { flag: 'wx' });
  try { await rename(temporary, target); } finally { await rm(temporary, { force: true }); }
}

async function loadJournal(root: string): Promise<Journal | undefined> {
  const contents = await text(await safe(root, '.product-docs/install-journal.json'));
  if (!contents) return undefined;
  const journal = JSON.parse(contents) as Journal;
  const allowed = ['AGENTS.md', 'CLAUDE.md', ...managedFiles, '.product-docs/install-manifest.json'];
  if (journal.schema_version !== '1.0' || !['prepared', 'committed'].includes(journal.status) || !Array.isArray(journal.changes)
    || journal.changes.length < 4 || journal.changes.length > allowed.length || new Set(journal.changes.map(item => item.path)).size !== journal.changes.length
    || journal.changes.some(item => !allowed.includes(item.path) || !(item.original === null || typeof item.original === 'string') || typeof item.intended !== 'string')) {
    throw new Error('安装恢复日志无效，请保留日志并核实备份');
  }
  return journal;
}

async function restoreJournal(root: string, journal: Journal) {
  // 先检查全部目标，发现用户修改时不执行部分回滚。
  for (const item of journal.changes) {
    const current = await text(await safe(root, item.path)) ?? null;
    if (current !== item.original && current !== item.intended) throw new Error(`恢复冲突，文件已有用户修改 ${item.path}`);
  }
  if (journal.status === 'committed') {
    for (const item of journal.changes) {
      if (await text(await safe(root, item.path)) !== item.intended) throw new Error(`已提交安装的文件不一致 ${item.path}`);
    }
  } else {
    for (const item of [...journal.changes].reverse()) {
      const target = await safe(root, item.path);
      if (item.original === null) await rm(target, { force: true });
      else await atomicText(target, item.original);
    }
  }
  await rm(await safe(root, '.product-docs/install-journal.json'));
}

export async function recoverInstallation(directory: string) {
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
    if (journal) await restoreJournal(root, journal);
    return { status: 'completed', message: journal?.status === 'committed' ? '已确认安装提交并清理中断记录。' : '已恢复安装前状态。' };
  } finally {
    if (ownsLock) await rm(lock, { recursive: true });
    await rm(recoveryLock, { recursive: true });
  }
}
function block(value: string) {
  const first = value.indexOf(begin), last = value.indexOf(end);
  if (first < 0 && last < 0) return undefined;
  if (first < 0 || last < first || value.indexOf(begin, first + begin.length) >= 0 || value.indexOf(end, last + end.length) >= 0)
    throw new Error('受管规则标记不完整或重复，请先处理 AGENTS.md');
  return { start: first, end: last + end.length, value: value.slice(first, last + end.length) };
}
export async function initialize(directory: string, options: { host?: HostName } = {}) {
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
    const selected = options.host ?? configured.host ?? 'codex';
    if (!Object.hasOwn(hosts, selected)) throw new Error('未知宿主');
    const host = hosts[selected as HostName];
    const installedHosts = [...new Set<HostName>([...(manifest?.hosts ?? (manifest ? ['codex' as HostName] : [])), selected])];
    const ruleHashes = manifest?.rules_hashes ?? (manifest ? { 'AGENTS.md': manifest.block_hash } : {});
    const selectedEntry = `${begin}\n产品资料由 Product Docs 管理。生成资料使用 manual-generate，维护使用 manual-update，网页使用 manual-site。实际加载状态通过宿主核验。\n${completionRules(host.name).content}${end}`;
    const agentsPath = await safe(root, host.rules);
    const agents = await text(agentsPath) ?? '';
    const managed = block(agents);
    if (managed && (!manifest || hash(managed.value) !== ruleHashes[host.rules]))
      throw new Error('受管规则已被修改或归属未知，请保留现有内容后处理冲突');
    const config = JSON.stringify({ schema_version: '1.0', sources: [{ path: '.' }], docs_dir: 'docs/product', language: 'zh-CN', ...configured, host: selected, hosts: installedHosts }, null, 2) + '\n';
    const lockContent = JSON.stringify({ schema_version: '1.0', capabilities: [], dependencies: [] }, null, 2) + '\n';
    const changes = new Map<string, string>();
    const owned = new Map<string, Owned>((manifest?.files ?? []).map(item => [item.path, item]));
    const inputs = [['product-docs.config.json', config], ['product-docs.lock.json', lockContent]];
    for (const name of skillNames) inputs.push([`${host.skills_directory}/${name}/SKILL.md`, await readFile(fileURLToPath(new URL(`../../skills/${name}/SKILL.md`, import.meta.url)), 'utf8')]);
    const role = convertRole(host.name, { name: 'feature-discovery', description: '从固定来源发现用户功能并返回有依据的资料', instructions: await readFile(fileURLToPath(new URL('../../agents/feature-discovery.md', import.meta.url)), 'utf8') });
    inputs.push([role.path, role.content]);
    for (const [relative, contents] of inputs) {
      const target = await safe(root, relative!);
      const original = await text(target);
      const ownership = manifest?.files.find(item => item.path === relative);
      if (original !== undefined && (!ownership || hash(original) !== ownership.hash))
        throw new Error(`配置已有用户内容，停止覆盖 ${relative}`);
      const next = relative === 'product-docs.lock.json' ? original ?? contents! : contents!;
      changes.set(relative!, next);
      owned.set(relative!, { path: relative!, hash: hash(next) });
    }
    changes.set(host.rules, managed ? agents.slice(0, managed.start) + selectedEntry + agents.slice(managed.end) : agents + (agents.endsWith('\n') || !agents ? '' : '\n') + selectedEntry + '\n');
    ruleHashes[host.rules] = hash(selectedEntry);
    changes.set('.product-docs/install-manifest.json', JSON.stringify({ schema_version: '1.0', files: [...owned.values()], block_hash: ruleHashes['AGENTS.md'] ?? hash(selectedEntry), rules_hashes: ruleHashes, hosts: installedHosts }, null, 2) + '\n');
    const originals = new Map<string, string | undefined>();
    // 完整保留恢复信息，失败时按相反顺序还原已写入文件。
    const backup = join(local, 'backups', randomUUID());
    await mkdir(backup, { recursive: true });
    for (const [relative] of changes) originals.set(relative, await text(await safe(root, relative)));
    await writeFile(join(backup, 'originals.json'), JSON.stringify(Object.fromEntries(originals.entries()), (_key, value) => value === undefined ? null : value, 2));
    const journal: Journal = { schema_version: '1.0', status: 'prepared', backup,
      changes: [...changes].map(([path, intended]) => ({ path, intended, original: originals.get(path) ?? null })) };
    const journalPath = await safe(root, '.product-docs/install-journal.json');
    await atomicText(journalPath, JSON.stringify(journal, null, 2));
    try {
      for (const [relative, contents] of changes) {
        const target = await safe(root, relative);
        if (originals.get(relative) === contents) continue;
        await atomicText(target, contents);
      }
      journal.status = 'committed';
      await atomicText(journalPath, JSON.stringify(journal, null, 2));
      await rm(journalPath);
    } catch (error) {
      await restoreJournal(root, journal);
      throw error;
    }
    return { status: 'completed', artifacts: [...changes.keys()], backup, message: '已初始化配置、规则和生成与网页技能。实际加载仍需在宿主会话中核验。' };
  } finally { await rm(lock, { recursive: true }); }
}

export async function doctor(directory: string, options: { host?: HostName } = {}) {
  const root = resolve(directory);
  const config = await text(await safe(root, 'product-docs.config.json'));
  const manifest = await text(await safe(root, '.product-docs/install-manifest.json'));
  const issues: string[] = [];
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
        if (hash(await text(await safe(root, item.path)) ?? '') !== item.hash) issues.push(`受管文件已变化 ${item.path}`);
      }
      for (const [file, expected] of Object.entries(ownership.rules_hashes ?? { 'AGENTS.md': ownership.block_hash })) {
        if (!['AGENTS.md', 'CLAUDE.md'].includes(file)) throw new Error('规则归属路径未知');
        const managed = block(await text(await safe(root, file)) ?? '');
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
  if (Number(process.versions.node.split('.')[0]) !== 24) issues.push('当前仅验证 Node.js 24');
  return { status: issues.length ? 'blocked' : 'completed', node: process.version, host, skills: skillNames, capabilities: { generation: 'needs_agent', browser: 'probe_with_runner', site: 'prepare_with_deps' }, issues, message: '技能已安装不等于宿主已加载，生成任务需要宿主接续。' };
}
