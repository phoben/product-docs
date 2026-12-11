import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface ManagedFile { path: string; content: string; sha256: string }
export interface ManagedVersion { version: string; files: ManagedFile[] }
export interface ManagedDependency extends ManagedVersion { schema_version: '1.0'; id: string; history: ManagedVersion[] }
interface Transaction { schema_version: '1.0'; before: ManagedDependency | null; after: ManagedDependency | null }
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const validId = (id: string) => { if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error('依赖编号无效'); };
function validPath(path: string) {
  if (!path || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..') || /[:\0]/.test(path)) throw new Error('依赖文件路径无效');
}
async function safe(root: string, path: string) {
  validPath(path);
  let current = await realpath(root);
  for (const part of path.split('/')) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('依赖目录不接受符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return current;
}
async function contents(path: string) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function atomic(path: string, value: string) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try { await writeFile(temporary, value, { flag: 'wx' }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}
function assertRecord(record: ManagedDependency, id: string) {
  if (record.schema_version !== '1.0' || record.id !== id || !record.version || !Array.isArray(record.files) || !Array.isArray(record.history)) throw new Error('依赖归属清单格式无效');
  if (Object.keys(record).some(key => !['schema_version', 'id', 'version', 'files', 'history'].includes(key))) throw new Error('依赖归属清单包含未支持的字段');
  for (const version of [record, ...record.history]) {
    if (!version.version || !Array.isArray(version.files) || new Set(version.files.map(file => file.path)).size !== version.files.length) throw new Error('依赖版本记录无效');
    for (const file of version.files) {
      validPath(file.path);
      if (typeof file.content !== 'string' || file.sha256 !== hash(file.content)) throw new Error('依赖备份完整性不符');
    }
  }
}
async function paths(root: string, id: string) {
  validId(id);
  const base = await safe(root, '.product-docs/dependencies');
  await mkdir(base, { recursive: true });
  return { manifest: await safe(root, `.product-docs/dependencies/manifests/${id}.json`),
    journal: await safe(root, `.product-docs/dependencies/manifests/${id}.journal`),
    lock: await safe(root, `.product-docs/dependencies/${id}.lock`),
    base: `.product-docs/dependencies/managed/${id}` };
}
async function load(root: string, id: string) {
  const files = await paths(root, id);
  const raw = await contents(files.manifest);
  if (raw === null) return null;
  const record = JSON.parse(raw) as ManagedDependency;
  assertRecord(record, id);
  return record;
}
async function owned(root: string, id: string, record: ManagedDependency | null) {
  if (!record) return;
  for (const file of record.files) {
    const actual = await contents(await safe(root, `.product-docs/dependencies/managed/${id}/${file.path}`));
    if (actual === null || hash(actual) !== file.sha256) throw new Error(`受管文件已被修改或删除，保留用户内容 ${file.path}`);
  }
}
async function apply(root: string, id: string, transaction: Transaction) {
  const files = await paths(root, id);
  const from = transaction.before, to = transaction.after;
  const targets = new Map<string, string | null>();
  for (const file of from?.files ?? []) targets.set(file.path, null);
  for (const file of to?.files ?? []) targets.set(file.path, file.content);
  for (const [path, value] of targets) {
    const absolute = await safe(root, `${files.base}/${path}`);
    if (value === null) await rm(absolute, { force: true });
    else await atomic(absolute, value);
  }
  if (to) await atomic(files.manifest, JSON.stringify(to, null, 2) + '\n');
  else await rm(files.manifest, { force: true });
}
async function restore(root: string, id: string, transaction: Transaction) {
  const files = await paths(root, id);
  const manifest = await contents(files.manifest);
  const manifestValue = manifest === null ? null : JSON.parse(manifest);
  if (JSON.stringify(manifestValue) !== JSON.stringify(transaction.before) && JSON.stringify(manifestValue) !== JSON.stringify(transaction.after)) {
    throw new Error('依赖归属清单已变化，停止恢复');
  }
  const previous = new Map((transaction.before?.files ?? []).map(file => [file.path, file.content]));
  const intended = new Map((transaction.after?.files ?? []).map(file => [file.path, file.content]));
  // 用户在中断后接管的文件先报告，不能在恢复过程中静默抹去。
  for (const path of new Set([...previous.keys(), ...intended.keys()])) {
    const actual = await contents(await safe(root, `${files.base}/${path}`));
    if (actual !== (previous.get(path) ?? null) && actual !== (intended.get(path) ?? null)) throw new Error(`依赖恢复冲突 ${path}`);
  }
  await apply(root, id, { schema_version: '1.0', before: transaction.after, after: transaction.before });
}
async function mutate<T>(root: string, id: string, action: (record: ManagedDependency | null) => Promise<T>): Promise<T> {
  const files = await paths(root, id);
  const lock = await open(files.lock, 'wx');
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() }));
    if (await contents(files.journal)) throw new Error('存在中断的依赖事务，请先显式恢复');
    return await action(await load(root, id));
  } finally { await lock.close(); await rm(files.lock); }
}
async function commit(root: string, id: string, before: ManagedDependency | null, after: ManagedDependency | null) {
  const files = await paths(root, id);
  await owned(root, id, before);
  for (const file of after?.files ?? []) {
    if (!before?.files.some(existing => existing.path === file.path) && await contents(await safe(root, `${files.base}/${file.path}`)) !== null) throw new Error(`文件归属未知，停止覆盖 ${file.path}`);
  }
  const transaction: Transaction = { schema_version: '1.0', before, after };
  const backup = await safe(root, `.product-docs/dependencies/backups/${id}/${randomUUID()}.json`);
  await atomic(backup, JSON.stringify(transaction, null, 2));
  await atomic(files.journal, JSON.stringify(transaction, null, 2));
  try {
    await apply(root, id, transaction);
    await rm(files.journal);
  } catch (error) {
    await restore(root, id, transaction);
    await rm(files.journal);
    throw error;
  }
}
export async function installManagedFiles(root: string, id: string, version: string, files: { path: string; content: string }[]) {
  if (!version || !files.length || new Set(files.map(file => file.path)).size !== files.length) throw new Error('依赖版本或文件列表无效');
  return mutate(root, id, async previous => {
    const next: ManagedDependency = { schema_version: '1.0', id, version,
      files: files.map(file => { validPath(file.path); return { ...file, sha256: hash(file.content) }; }),
      history: previous ? [...previous.history, { version: previous.version, files: previous.files }] : [] };
    if (previous?.version === version && JSON.stringify(previous.files) === JSON.stringify(next.files)) {
      await owned(root, id, previous);
      return { status: 'reused', record: previous };
    }
    await commit(root, id, previous, next);
    return { status: previous ? 'upgraded' : 'installed', record: next };
  });
}
export async function rollbackManaged(root: string, id: string) {
  return mutate(root, id, async previous => {
    if (!previous || !previous.history.length) throw new Error('没有可回退的依赖版本');
    const old = previous.history.at(-1)!;
    const next = { ...previous, ...old, history: previous.history.slice(0, -1) };
    await commit(root, id, previous, next);
    return { status: 'rolled_back', record: next };
  });
}
export async function repairManaged(root: string, id: string) {
  return mutate(root, id, async record => {
    if (!record) throw new Error('依赖不属于本工具管理');
    const files = await paths(root, id);
    for (const file of record.files) {
      const path = await safe(root, `${files.base}/${file.path}`);
      const current = await contents(path);
      if (current !== null && hash(current) !== file.sha256) throw new Error(`文件已由用户修改，停止修复 ${file.path}`);
    }
    for (const file of record.files) {
      const path = await safe(root, `${files.base}/${file.path}`);
      if (await contents(path) === null) await atomic(path, file.content);
    }
    return { status: 'repaired', record };
  });
}
export async function uninstallManaged(root: string, id: string) {
  return mutate(root, id, async record => {
    if (!record) return { status: 'not_owned' };
    await commit(root, id, record, null);
    return { status: 'uninstalled' };
  });
}
export async function inspectManaged(root: string, id: string) {
  const record = await load(root, id);
  if (!record) return { status: 'missing', owned: false };
  try { await owned(root, id, record); return { status: 'ready', owned: true, record }; }
  catch (error) { return { status: 'blocked', owned: true, record, reason: (error as Error).message }; }
}

/** 中断恢复必须显式调用，存活或归属未知的进程锁不会被抢占。 */
export async function recoverManaged(root: string, id: string) {
  const files = await paths(root, id);
  const recoveryPath = await safe(root, `.product-docs/dependencies/${id}.recovery`);
  const recovery = await open(recoveryPath, 'wx');
  try {
    const owner = await contents(files.lock);
    if (owner !== null) {
      const pid = JSON.parse(owner).pid;
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('无法确认依赖锁归属');
      try { process.kill(pid, 0); throw new Error('依赖写入进程仍在运行'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      await rm(files.lock);
    }
    const lock = await open(files.lock, 'wx');
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() }));
      const raw = await contents(files.journal);
      if (!raw) return { status: 'completed', message: '没有需要恢复的依赖事务' };
      const transaction = JSON.parse(raw) as Transaction;
      if (transaction.schema_version !== '1.0' || transaction.before === undefined || transaction.after === undefined) throw new Error('依赖事务格式不受支持');
      if (transaction.before) assertRecord(transaction.before, id);
      if (transaction.after) assertRecord(transaction.after, id);
      await restore(root, id, transaction);
      await rm(files.journal);
      return { status: 'completed', message: '已恢复依赖变更前的版本' };
    } finally { await lock.close(); await rm(files.lock); }
  } finally { await recovery.close(); await rm(recoveryPath); }
}
