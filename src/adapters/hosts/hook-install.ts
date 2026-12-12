import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { planCodexHooks, planClaudeHooks, removeCodexHooks, type CodexHooksConfig, type HookOwnership } from './hooks.ts';
import { optionalDependencyFile, withProjectDependencyLock } from '../../dependencies/project-lock.ts';
import { assertCheckpointSettled } from '../../core/checkpoint.ts';

function hookInstaller(host: 'codex' | 'claude') {
  const hookPath = host === 'codex' ? '.codex/hooks.json' : '.claude/settings.json';
  const manifestPath = `.product-docs/${host}-hooks.json`;
  const journalPath = `.product-docs/${host}-hooks-journal.json`;
  const lockPath = `.product-docs/${host}-hooks.lock`;
  const planner = host === 'codex' ? planCodexHooks : planClaudeHooks;
  interface Manifest { schema_version: '1.0'; cli_entry: string; node_executable: string; owned: HookOwnership; created_file: boolean; created_hooks?: boolean }
  interface Change { path: typeof hookPath | typeof manifestPath; original: string | null; intended: string | null }
  interface Journal { schema_version: '1.0'; id: string; status: 'prepared' | 'committed'; operation: 'install' | 'remove'; changes: Change[] }
  async function rootDirectory(project: string) {
    const root = resolve(project);
    let current = parse(root).root;
    for (const part of relative(current, root).split(sep).filter(Boolean)) {
      current = join(current, part);
      try { if ((await lstat(current)).isSymbolicLink()) throw new Error('Hook 项目路径不能经过符号链接'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    await mkdir(root, { recursive: true }); return root;
  }
  async function safe(root: string, file: string) {
    let current = root;
    for (const part of file.split('/')) {
      current = join(current, part);
      try { if ((await lstat(current)).isSymbolicLink()) throw new Error('Hook 受管目录或文件不能是符号链接'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return current;
  }
  async function text(root: string, file: string) {
    try { return await readFile(await safe(root, file), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  async function replace(root: string, file: string, value: string | null, expected?: string | null) {
    const path = await safe(root, file);
    if (expected !== undefined && await text(root, file) !== expected) throw new Error(`Hook 文件已变化，保留用户修改 ${file}`);
    if (value === null) { await rm(path, { force: true }); return; }
    await mkdir(dirname(path), { recursive: true });
    const temporary = path + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, value, { flag: 'wx' });
    try {
      if (expected !== undefined && await text(root, file) !== expected) throw new Error(`Hook 文件已变化，保留用户修改 ${file}`);
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }
  function manifest(raw: string | null): Manifest | null {
    if (!raw) return null;
    const value = JSON.parse(raw) as Manifest;
    if (value.schema_version !== '1.0' || !value.cli_entry || !value.node_executable || typeof value.created_file !== 'boolean' || !value.owned) throw new Error('Hook 安装归属记录无效');
    for (const [event, handler] of Object.entries(value.owned)) {
      if (!['SessionStart', 'Stop', 'SessionEnd'].includes(event) || !handler || handler.type !== 'command' || typeof handler.command !== 'string' || (host === 'codex' ? typeof handler.commandWindows !== 'string' : !Array.isArray(handler.args) || handler.args.some(value => typeof value !== 'string')) || typeof handler.timeout !== 'number') throw new Error('Hook 处理器归属记录无效');
    }
    return value;
  }
  function assertOwned(config: CodexHooksConfig, owned: HookOwnership) {
    for (const [event, handler] of Object.entries(owned)) {
      const matches = (config.hooks?.[event] ?? []).flatMap(group => group.hooks.filter(value => JSON.stringify(value) === JSON.stringify(handler)));
      if (matches.length !== 1) throw new Error(`受管 ${event} Hook 已被用户修改、删除或重复，保留原内容`);
    }
  }
  async function loadJournal(root: string): Promise<Journal | null> {
    const raw = await text(root, journalPath);
    if (!raw) return null;
    const value = JSON.parse(raw) as Journal;
    if (value.schema_version !== '1.0' || !/^[a-f0-9-]{36}$/.test(value.id) || !['prepared', 'committed'].includes(value.status) || !['install', 'remove'].includes(value.operation)
      || !Array.isArray(value.changes) || value.changes.length !== 2 || new Set(value.changes.map(item => item.path)).size !== 2
      || value.changes.some(item => ![hookPath, manifestPath].includes(item.path) || !(item.original === null || typeof item.original === 'string') || !(item.intended === null || typeof item.intended === 'string'))) throw new Error('Hook 事务日志无效，保留现场并检查归属');
    return value;
  }
  async function lock<T>(root: string, operation: () => Promise<T>) {
    await mkdir(await safe(root, '.product-docs'), { recursive: true });
    const handle = await open(await safe(root, lockPath), 'wx');
    try { await handle.writeFile(JSON.stringify({ pid: process.pid, token: randomUUID() })); return await operation(); }
    finally { await handle.close(); await rm(await safe(root, lockPath)); }
  }
  async function history(root: string, journal: Journal) {
    await replace(root, `.product-docs/${host}-hooks-history/${journal.id}.json`, JSON.stringify(journal, null, 2) + '\n');
  }
  async function restore(root: string, journal: Journal) {
    // 完整预检后才恢复，审核信任或其他用户修改发生后也停止回滚。
    const originals = new Map<string, string | null>();
    for (const item of journal.changes) {
      const current = await text(root, item.path);
      if (current !== item.original && current !== item.intended) throw new Error(`Hook 恢复目标已有用户修改 ${item.path}`);
      originals.set(item.path, current);
    }
    if (journal.status === 'committed') {
      if (!(await Promise.all(journal.changes.map(async item => await text(root, item.path) === item.intended))).every(Boolean)) throw new Error('Hook 已提交事务与当前文件不一致');
    } else {
      for (const item of [...journal.changes].reverse()) await replace(root, item.path, item.original, originals.get(item.path));
    }
    await history(root, journal);
    await rm(await safe(root, journalPath));
  }
  async function commit(root: string, operation: Journal['operation'], changes: Change[]) {
    for (const item of changes) if (await text(root, item.path) !== item.original) throw new Error('Hook 文件在计划后发生变化');
    const journal: Journal = { schema_version: '1.0', id: randomUUID(), status: 'prepared', operation, changes };
    await replace(root, journalPath, JSON.stringify(journal, null, 2), null);
    try {
      for (const item of changes) if (item.original !== item.intended) await replace(root, item.path, item.intended, item.original);
      journal.status = 'committed'; await replace(root, journalPath, JSON.stringify(journal, null, 2));
      await history(root, journal); await rm(await safe(root, journalPath));
    } catch (error) {
      await restore(root, journal);
      throw error;
    }
  }

  async function planInstall(project: string, options: { cli_entry: string; node_executable?: string }) {
    const root = await rootDirectory(project);
      if (await loadJournal(root)) throw new Error('存在中断的 Hook 安装，请先显式恢复');
      const original = await text(root, hookPath), ownedText = await text(root, manifestPath), previous = manifest(ownedText);
      const existing = original ? JSON.parse(original) as CodexHooksConfig : undefined;
      if (previous) {
        if (!existing) throw new Error('受管 Hook 配置已被用户删除，保留归属记录');
        assertOwned(existing, previous.owned);
      }
      const plan = planner(root, { ...options, existing, owned: previous?.owned });
      const next: Manifest = { schema_version: '1.0', cli_entry: options.cli_entry, node_executable: options.node_executable ?? process.execPath, owned: plan.owned, created_file: previous?.created_file ?? original === null, ...(host === 'claude' ? { created_hooks: previous?.created_hooks ?? existing?.hooks === undefined } : {}) };
      return [{ path: hookPath, original, intended: plan.content }, { path: manifestPath, original: ownedText, intended: JSON.stringify(next, null, 2) + '\n' }] satisfies Change[];
  }
  async function planRemove(project: string): Promise<Change[]> {
    const root = await rootDirectory(project);
      if (await loadJournal(root)) throw new Error('存在中断的 Hook 安装，请先显式恢复');
      const ownedText = await text(root, manifestPath), previous = manifest(ownedText);
      if (!previous) return [];
      const original = await text(root, hookPath);
      if (!original) throw new Error('受管 Hook 配置已被删除，保留归属记录待核对');
      const config = JSON.parse(original) as CodexHooksConfig;
      assertOwned(config, previous.owned);
      // 调用同一计划器核对受管处理器，用户接管的内容不参与移除。
      planner(root, { cli_entry: previous.cli_entry, node_executable: previous.node_executable, existing: config, owned: previous.owned });
      const removed = removeCodexHooks(config, previous.owned);
      if (host === 'claude' && previous.created_hooks && Object.keys(removed.hooks).length === 0) delete (removed as { hooks?: unknown }).hooks;
      const ownEmptyFile = previous.created_file && Object.keys(removed).every(key => (host === 'codex' ? ['description', 'hooks'] : ['hooks']).includes(key))
        && (host === 'claude' || removed.description === 'Product Docs 轻量检查点与维护提醒') && Object.keys(removed.hooks ?? {}).length === 0;
      return [{ path: hookPath, original, intended: ownEmptyFile ? null : JSON.stringify(removed, null, 2) + '\n' }, { path: manifestPath, original: ownedText, intended: null }];
  }
  async function planRecovery(project: string): Promise<Array<{ path: string; original: string | null; intended: string | null }>> {
    const root = await rootDirectory(project);
    if (await text(root, `.product-docs/${host}-hooks-recovery.lock`) !== null) throw new Error(`${host} 旧恢复锁存在，保留现场并核实归属`);
    const owner = await text(root, lockPath);
    if (owner !== null) {
      let pid: number;
      try { pid = JSON.parse(owner).pid; } catch { throw new Error(`${host} Hook 写锁归属未知`); }
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`${host} Hook 写锁归属未知`);
      try { process.kill(pid, 0); throw new Error(`${host} Hook 安装进程仍在运行`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    const raw = await text(root, journalPath), journal = await loadJournal(root);
    const changes: Array<{ path: string; original: string | null; intended: string | null }> = [];
    if (journal) {
      for (const item of journal.changes) {
        const current = await text(root, item.path);
        if (journal.status === 'committed' ? current !== item.intended : current !== item.original && current !== item.intended) throw new Error(`Hook 恢复目标已有用户修改 ${item.path}`);
        changes.push({ path: item.path, original: current, intended: journal.status === 'committed' ? item.intended : item.original });
      }
      changes.push({ path: journalPath, original: raw, intended: null });
    }
    if (owner !== null) changes.push({ path: lockPath, original: owner, intended: null });
    return changes;
  }
  async function installHooks(project: string, options: { cli_entry: string; node_executable?: string }) {
    const root = await rootDirectory(project);
    return lock(root, async () => {
      await commit(root, 'install', await planInstall(root, options));
      return { status: 'completed', path: hookPath, requires_trust: true, native_verification: 'not_verified', message: '已保存项目级 Hook 配置，未修改宿主信任记录。请按宿主原生规则审核并复验，配置写入不代表实际触发已通过。' };
    });
  }
  async function uninstallHooks(project: string) {
    const root = await rootDirectory(project);
    return lock(root, async () => {
      const changes = await planRemove(root);
      if (!changes.length) return { status: 'not_owned', requires_trust: false };
      await commit(root, 'remove', changes);
      return { status: 'completed', requires_trust: false, message: '已移除本工具拥有的 Hook，保留其他处理器与信任记录。' };
    });
  }
  async function recoverHooks(project: string) {
    const root = await rootDirectory(project);
    await mkdir(await safe(root, '.product-docs'), { recursive: true });
    const recoveryPath = await safe(root, `.product-docs/${host}-hooks-recovery.lock`);
    const recovery = await open(recoveryPath, 'wx');
    try {
      const owner = await text(root, lockPath);
      if (owner !== null) {
        const pid = JSON.parse(owner).pid;
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Hook 写锁归属未知');
        try { process.kill(pid, 0); throw new Error('Hook 安装进程仍在运行'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        if (await text(root, lockPath) !== owner) throw new Error('Hook 锁归属已变化');
        await rm(await safe(root, lockPath));
      }
      return await lock(root, async () => {
        const journal = await loadJournal(root);
        if (journal) await restore(root, journal);
        return { status: 'completed', message: journal ? '已恢复中断的 Hook 事务' : '没有需要恢复的 Hook 事务' };
      });
    } finally { await recovery.close(); await rm(recoveryPath); }
  }

  async function coordinated<T>(project: string, operation: () => Promise<T>, recover = false) {
    return withProjectDependencyLock(project, async () => {
      await assertCheckpointSettled(project);
      if (await optionalDependencyFile(project, '.product-docs/dependencies/runtime-journal.json') !== null) throw new Error('共享依赖存在未恢复事务，请先执行 deps recover');
      if (!recover && await optionalDependencyFile(project, '.product-docs/install-journal.json') !== null) throw new Error('项目安装存在未完成事务，请先执行 recover');
      const otherHost = host === 'codex' ? 'claude' : 'codex';
      if (!recover && await optionalDependencyFile(project, `.product-docs/${otherHost}-hooks-journal.json`) !== null) throw new Error(`存在未完成的 ${otherHost} Hook 事务，请先恢复`);
      return operation();
    }, recover);
  }
  // 回调注册和项目卸载必须互斥，否则卸载预检后仍可能被另一个进程新增回调。
  return {
    // 仅供持有项目写锁的资产事务预检，不在这里提交或修改信任。
    planInstall, planRemove, planRecovery,
    installHooks: (project: string, options: { cli_entry: string; node_executable?: string }) => coordinated(project, () => installHooks(project, options)),
    uninstallHooks: (project: string) => coordinated(project, () => uninstallHooks(project)),
    recoverHooks: (project: string) => coordinated(project, () => recoverHooks(project), true),
  };
}
const codex = hookInstaller('codex'), claude = hookInstaller('claude');
export const installCodexHooks = codex.installHooks;
export const uninstallCodexHooks = codex.uninstallHooks;
export const recoverCodexHooks = codex.recoverHooks;
export const installClaudeHooks = claude.installHooks;
export const uninstallClaudeHooks = claude.uninstallHooks;
export const recoverClaudeHooks = claude.recoverHooks;
export const hookAssetPlans = { codex: { install: codex.planInstall, remove: codex.planRemove, recover: codex.planRecovery }, claude: { install: claude.planInstall, remove: claude.planRemove, recover: claude.planRecovery } };
