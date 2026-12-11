import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { canonicalPath, canonicalProjectPath } from '../core/paths.ts';

export type EnvironmentCapability = 'site' | 'remotion';
export interface EnvironmentProbe { status: 'ready' | 'blocked'; version: string; details?: unknown }
export type ProbeEnvironment = (projectRoot: string) => Promise<EnvironmentProbe>;
export interface EnvironmentFingerprint { sha256: string; files: number; bytes: number; exclusions: string[] }
export interface EnvironmentReference {
  generation: string;
  ownership: 'managed' | 'external';
  path: string;
  version: string;
  lock_hash: string | null;
  fingerprint: EnvironmentFingerprint | null;
}
export interface EnvironmentState {
  schema_version: '1.0'; capability: EnvironmentCapability; revision: number;
  current: EnvironmentReference | null; history: EnvironmentReference[];
}
export interface PrepareEnvironmentOptions {
  version: string; lock_hash: string;
  build: (projectRoot: string) => Promise<unknown>;
  probe: ProbeEnvironment;
}
interface GenerationMarker { schema_version: '1.0'; capability: EnvironmentCapability; generation: string; status: 'building' | 'ready' | 'failed'; reference?: EnvironmentReference }
interface Journal { schema_version: '1.0'; capability: EnvironmentCapability; phase: 'building' | 'prepared' | 'committed'; before: string | null; after: string | null; generation: string | null }
const markerName = '.pdocs-environment.json';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function capability(value: string): asserts value is EnvironmentCapability {
  if (!['site', 'remotion'].includes(value)) throw new Error('环境能力仅支持 site 或 remotion');
}
function generationId(value: string) {
  if (!/^gen_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) throw new Error('环境代际编号无效');
}
async function optional(path: string) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function atomic(path: string, value: string | null, expected?: string | null) {
  await mkdir(dirname(path), { recursive: true });
  if (expected !== undefined && await optional(path) !== expected) throw new Error('环境状态已被其他写入者修改，保留现场');
  if (value === null) { await rm(path, { force: true }); return; }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, value, { flag: 'wx' });
    if (expected !== undefined && await optional(path) !== expected) throw new Error('环境状态在提交前变化，停止覆盖');
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}
async function context(project: string, id: EnvironmentCapability, create = true) {
  capability(id);
  const root = await canonicalPath(project);
  const base = await canonicalProjectPath(root, `.product-docs/dependencies/environments/${id}`);
  if (create) await mkdir(base, { recursive: true });
  return { root, base, id, pointer: join(base, 'current.json'), journal: join(base, 'transaction.json'), lock: join(base, 'write.lock'), recovery: join(base, 'recovery.lock') };
}
type Context = Awaited<ReturnType<typeof context>>;
async function controlPath(ctx: Context, path: string) { return canonicalProjectPath(ctx.root, path); }
function parseState(raw: string | null, id: EnvironmentCapability): EnvironmentState {
  if (raw === null) return { schema_version: '1.0', capability: id, revision: 0, current: null, history: [] };
  const state = JSON.parse(raw) as EnvironmentState;
  if (state.schema_version !== '1.0' || state.capability !== id || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.history)
    || !Object.hasOwn(state, 'current') || !(state.current === null || typeof state.current === 'object')) throw new Error('环境指针格式不受支持');
  for (const ref of [state.current, ...state.history].filter(Boolean) as EnvironmentReference[]) {
    if (!ref || !['managed', 'external'].includes(ref.ownership) || typeof ref.path !== 'string' || !ref.path || isAbsolute(ref.path)
      || typeof ref.version !== 'string' || !ref.version) throw new Error('环境归属记录无效');
    if (ref.ownership === 'managed') {
      generationId(ref.generation);
      if (ref.path !== `.product-docs/dependencies/environments/${id}/${ref.generation}` || !ref.fingerprint || !/^[0-9a-f]{64}$/.test(ref.fingerprint.sha256)
        || !/^[0-9a-f]{64}$/.test(ref.lock_hash ?? '')) throw new Error('受管环境指纹或位置无效');
    } else if (ref.fingerprint !== null || ref.lock_hash !== null) throw new Error('外部环境不能被声明为本工具完整拥有');
  }
  return state;
}
async function load(ctx: Context) {
  const raw = await optional(await controlPath(ctx, ctx.pointer));
  return { raw, state: parseState(raw, ctx.id) };
}
async function locked<T>(ctx: Context, operation: () => Promise<T>) {
  const lockPath = await controlPath(ctx, ctx.lock);
  const lock = await open(lockPath, 'wx');
  const owner = JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString(), writer_id: randomUUID() });
  try {
    await lock.writeFile(owner);
    if (await optional(await controlPath(ctx, ctx.journal))) throw new Error('存在中断环境事务，请先显式恢复');
    return await operation();
  } finally { await lock.close(); if (await optional(lockPath) === owner) await rm(lockPath); }
}
function exclusions(id: EnvironmentCapability) {
  return ['**/__pycache__/**', '**/*.pyc', ...(id === 'remotion' ? ['.product-docs/tools/remotion/jobs/**', '.product-docs/tools/remotion/node_modules/.cache/**'] : [])];
}
function derived(path: string, id: EnvironmentCapability) {
  const parts = path.split('/');
  return parts.includes('__pycache__') || path.endsWith('.pyc') || id === 'remotion' && [
    '.product-docs/tools/remotion/jobs', '.product-docs/tools/remotion/node_modules/.cache',
  ].some(prefix => path === prefix || path.startsWith(prefix + '/'));
}
/** 逐文件读取真实字节；内部链接只登记链接文本，永不遍历链接目标。 */
export async function fingerprintEnvironment(directory: string, id: EnvironmentCapability): Promise<EnvironmentFingerprint> {
  capability(id);
  const root = await canonicalPath(directory);
  const digest = createHash('sha256');
  let files = 0, bytes = 0;
  async function visit(current: string, prefix: string) {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (path === markerName || derived(path, id)) continue;
      const file = join(current, entry.name), stat = await lstat(file);
      if (stat.isSymbolicLink()) {
        digest.update(JSON.stringify([path, 'link', await readlink(file)]) + '\n'); files++;
      } else if (stat.isDirectory()) { digest.update(JSON.stringify([path, 'directory']) + '\n'); await visit(file, path); }
      else if (stat.isFile()) {
        const content = createHash('sha256');
        let size = 0;
        for await (const chunk of createReadStream(file)) { const data = chunk as Buffer; content.update(data); size += data.length; }
        const after = await lstat(file);
        if (!after.isFile() || after.size !== size || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ino !== after.ino) throw new Error(`环境文件在检查期间变化 ${path}`);
        digest.update(JSON.stringify([path, 'file', size, stat.mode & 0o777, content.digest('hex')]) + '\n'); files++; bytes += size;
      } else throw new Error(`环境包含不支持的文件类型 ${path}`);
    }
  }
  await visit(root, '');
  return { sha256: digest.digest('hex'), files, bytes, exclusions: exclusions(id) };
}
async function referencePath(ctx: Context, ref: EnvironmentReference) {
  if (ref.ownership === 'managed') return canonicalProjectPath(ctx.root, ref.path);
  // 外部引用只读使用，可以位于项目之外；不据此取得任何删除归属。
  return canonicalPath(join(ctx.root, ref.path));
}
async function verifyOwned(ctx: Context, ref: EnvironmentReference) {
  if (ref.ownership === 'external') return;
  const root = await referencePath(ctx, ref);
  const marker = JSON.parse(await readFile(await canonicalProjectPath(root, markerName), 'utf8')) as GenerationMarker;
  if (marker.schema_version !== '1.0' || marker.capability !== ctx.id || marker.generation !== ref.generation || marker.status !== 'ready'
    || Object.keys(marker).some(key => !['schema_version', 'capability', 'generation', 'status', 'reference'].includes(key))
    || JSON.stringify(marker.reference) !== JSON.stringify(ref)) throw new Error('环境归属标记已变化，保留用户环境');
  const actual = await fingerprintEnvironment(root, ctx.id), expected = ref.fingerprint;
  if (!expected || actual.sha256 !== expected.sha256 || actual.files !== expected.files || actual.bytes !== expected.bytes
    || JSON.stringify(actual.exclusions) !== JSON.stringify(expected.exclusions)) throw new Error('环境内容已有用户修改，停止接管');
}
async function probeReference(ctx: Context, ref: EnvironmentReference, probe: ProbeEnvironment) {
  const result = await probe(await referencePath(ctx, ref));
  if (!result || result.status !== 'ready' || result.version !== ref.version) throw new Error('环境探测失败或实际版本与锁定版本不符');
  return result;
}
function result(ctx: Context, state: EnvironmentState, status: string, registered = true) {
  return { status, registered, capability: ctx.id, revision: state.revision, current: state.current ? { ...state.current, project_root: join(ctx.root, state.current.path) } : null,
    history: state.history.map(ref => ({ ...ref, project_root: join(ctx.root, ref.path) })) };
}
async function pointerCommit(ctx: Context, beforeRaw: string | null, state: EnvironmentState, generation: string | null, initialJournal?: Journal) {
  const afterRaw = JSON.stringify(state, null, 2) + '\n';
  parseState(afterRaw, ctx.id);
  const journal: Journal = { ...(initialJournal ?? { schema_version: '1.0', capability: ctx.id }), phase: 'prepared', before: beforeRaw, after: afterRaw, generation };
  await atomic(await controlPath(ctx, ctx.journal), JSON.stringify(journal, null, 2));
  try {
    await atomic(await controlPath(ctx, ctx.pointer), afterRaw, beforeRaw);
    journal.phase = 'committed';
    await atomic(await controlPath(ctx, ctx.journal), JSON.stringify(journal, null, 2));
    await rm(await controlPath(ctx, ctx.journal));
  } catch (error) {
    const current = await optional(await controlPath(ctx, ctx.pointer));
    if (current === afterRaw) await atomic(ctx.pointer, beforeRaw, afterRaw);
    else if (current !== beforeRaw) throw new Error('环境指针出现人工修改，已保留恢复现场');
    await rm(await controlPath(ctx, ctx.journal), { force: true });
    throw error;
  }
}
async function prepare(project: string, id: EnvironmentCapability, options: PrepareEnvironmentOptions, repairing: boolean) {
  if (!options.version || !/^[0-9a-f]{64}$/.test(options.lock_hash)) throw new Error('准备环境需要明确版本和锁文件 SHA-256');
  const ctx = await context(project, id);
  return locked(ctx, async () => {
    const before = await load(ctx);
    if (before.state.current && !repairing) {
      await verifyOwned(ctx, before.state.current);
      if (before.state.current.version === options.version && (before.state.current.ownership === 'external' || before.state.current.lock_hash === options.lock_hash)) {
        try {
          await probeReference(ctx, before.state.current, options.probe);
          return result(ctx, before.state, before.state.current.ownership === 'external' ? 'reused_external' : 'reused');
        } catch (error) {
          if (before.state.current.ownership !== 'external') throw error;
          // 不兼容的外部环境保留原状，另建符合当前组合的受管环境。
        }
      }
    }
    const generation = `gen_${randomUUID()}`;
    const root = await canonicalProjectPath(ctx.root, join(ctx.base, generation));
    await mkdir(root, { recursive: false });
    const markerPath = await canonicalProjectPath(root, markerName);
    const marker: GenerationMarker = { schema_version: '1.0', capability: id, generation, status: 'building' };
    await atomic(markerPath, JSON.stringify(marker));
    const journal: Journal = { schema_version: '1.0', capability: id, phase: 'building', before: before.raw, after: null, generation };
    await atomic(await controlPath(ctx, ctx.journal), JSON.stringify(journal));
    try {
      await options.build(root);
      const probe = await options.probe(root);
      if (!probe || probe.status !== 'ready' || probe.version !== options.version) throw new Error('新环境未通过实际版本探测，原环境保持不变');
      const fingerprint = await fingerprintEnvironment(root, id);
      const reference: EnvironmentReference = { generation, ownership: 'managed', path: relative(ctx.root, root).split(sep).join('/'), version: options.version, lock_hash: options.lock_hash, fingerprint };
      marker.status = 'ready'; marker.reference = reference;
      await atomic(await canonicalProjectPath(root, markerName), JSON.stringify(marker, null, 2));
      await verifyOwned(ctx, reference);
      // 正常升级须保留旧环境的完整性；修复仅新建代际，保留已接管的旧代。
      if (before.state.current && !repairing) await verifyOwned(ctx, before.state.current);
      const state: EnvironmentState = { ...before.state, revision: before.state.revision + 1, current: reference,
        history: before.state.current ? [...before.state.history, before.state.current] : before.state.history };
      await pointerCommit(ctx, before.raw, state, generation, journal);
      return result(ctx, state, repairing ? 'repaired' : before.state.current ? 'upgraded' : 'prepared');
    } catch (error) {
      // 失败候选留在独立目录供复核，绝不删除未知或可能已被接管的构建结果。
      const raw = await optional(await controlPath(ctx, ctx.journal));
      if (raw && (JSON.parse(raw) as Journal).phase === 'building' && await optional(ctx.pointer) === before.raw) {
        try {
          const fingerprint = await fingerprintEnvironment(root, id);
          marker.status = 'failed'; marker.reference = { generation, ownership: 'managed', path: relative(ctx.root, root).split(sep).join('/'), version: options.version, lock_hash: options.lock_hash, fingerprint };
          await atomic(await canonicalProjectPath(root, markerName), JSON.stringify(marker));
          await rm(await controlPath(ctx, ctx.journal));
        } catch { /* 归属或现场不明时保留日志，等待显式恢复。 */ }
      }
      throw error;
    }
  });
}
export async function prepareEnvironment(project: string, id: EnvironmentCapability, options: PrepareEnvironmentOptions) { return prepare(project, id, options, false); }
export async function repairEnvironment(project: string, id: EnvironmentCapability, options: PrepareEnvironmentOptions) { return prepare(project, id, options, true); }
export async function adoptExternalEnvironment(project: string, id: EnvironmentCapability, options: { root: string; version: string; probe: ProbeEnvironment }) {
  const ctx = await context(project, id);
  return locked(ctx, async () => {
    const before = await load(ctx), root = await canonicalPath(options.root);
    const ref: EnvironmentReference = { generation: `external_${randomUUID()}`, ownership: 'external', path: relative(ctx.root, root).split(sep).join('/') || '.', version: options.version, lock_hash: null, fingerprint: null };
    await probeReference(ctx, ref, options.probe);
    if (before.state.current?.ownership === 'external' && before.state.current.path === ref.path && before.state.current.version === ref.version) return result(ctx, before.state, 'reused_external');
    const state: EnvironmentState = { ...before.state, revision: before.state.revision + 1, current: ref, history: before.state.current ? [...before.state.history, before.state.current] : before.state.history };
    await pointerCommit(ctx, before.raw, state, null);
    return result(ctx, state, 'reused_external');
  });
}
export async function inspectEnvironment(project: string, id: EnvironmentCapability, options: { probe?: ProbeEnvironment } = {}) {
  const ctx = await context(project, id, false), { state, raw } = await load(ctx);
  const transactionPending = await optional(await controlPath(ctx, ctx.journal)) !== null;
  if (!state.current) return result(ctx, state, 'missing', raw !== null);
  try {
    await verifyOwned(ctx, state.current);
    const observed = options.probe ? await options.probe(await referencePath(ctx, state.current)) : undefined;
    if (options.probe && (!observed || observed.status !== 'ready' || observed.version !== state.current.version)) return {
      ...result(ctx, state, 'blocked'), transaction_pending: transactionPending, probe_result: observed,
      reason: `环境探测未通过，预期版本 ${state.current.version}，实际 ${observed?.version ?? 'unknown'}`,
    };
    return { ...result(ctx, state, options.probe ? 'ready' : 'installed'), transaction_pending: transactionPending, integrity: state.current.ownership === 'external' ? 'unknown' : 'verified', integrity_scope: 'files_and_link_entries_excluding_declared_runtime_caches', probe: options.probe ? 'passed' : 'not_run', probe_result: observed };
  } catch (error) { return { ...result(ctx, state, 'blocked'), reason: (error as Error).message }; }
}
export async function rollbackEnvironment(project: string, id: EnvironmentCapability, options: { probe: ProbeEnvironment }) {
  const ctx = await context(project, id);
  return locked(ctx, async () => {
    const before = await load(ctx), previous = before.state.history.at(-1);
    if (!previous) throw new Error('没有可回退的环境代际');
    if (before.state.current) await verifyOwned(ctx, before.state.current);
    await verifyOwned(ctx, previous); await probeReference(ctx, previous, options.probe);
    const state: EnvironmentState = { ...before.state, revision: before.state.revision + 1, current: previous,
      history: [...before.state.history.slice(0, -1), ...(before.state.current ? [before.state.current] : [])] };
    await pointerCommit(ctx, before.raw, state, null);
    return result(ctx, state, 'rolled_back');
  });
}
export async function uninstallEnvironment(project: string, id: EnvironmentCapability) {
  const ctx = await context(project, id);
  return locked(ctx, async () => {
    const before = await load(ctx);
    const owned: EnvironmentReference[] = [], retained: Array<{ generation: string; reason: string }> = [];
    const registered = new Map<string, EnvironmentReference>();
    for (const ref of [before.state.current, ...before.state.history]) {
      if (!ref || ref.ownership !== 'managed') continue;
      const existing = registered.get(ref.generation);
      if (existing && JSON.stringify(existing) !== JSON.stringify(ref)) throw new Error('同一环境代际的登记记录存在冲突，停止卸载');
      registered.set(ref.generation, ref);
    }
    for (const entry of await readdir(ctx.base, { withFileTypes: true })) {
      if (!entry.name.startsWith('gen_')) continue;
      try {
        generationId(entry.name);
        const reference = registered.get(entry.name);
        if (!reference || reference.ownership !== 'managed') throw new Error('代际未在当前或历史指针登记，不能仅凭目录标记取得删除归属');
        await verifyOwned(ctx, reference);
        owned.push(reference);
      } catch (error) { retained.push({ generation: entry.name, reason: (error as Error).message }); }
    }
    const state: EnvironmentState = { ...before.state, revision: before.state.revision + 1, current: null, history: [] };
    // 先解除指针，再删除已逐项验证的自有代；外部引用永不进入删除集合。
    await pointerCommit(ctx, before.raw, state, null);
    for (const ref of owned) {
      try {
        if (ref.ownership !== 'managed' || registered.get(ref.generation) !== ref) throw new Error('环境不在本次受管删除集合内');
        await verifyOwned(ctx, ref);
        const root = await canonicalProjectPath(ctx.root, ref.path);
        if (dirname(root) !== ctx.base) throw new Error('环境删除目标不在代际目录内');
        await rm(root, { recursive: true, force: true });
      } catch (error) { retained.push({ generation: ref.generation, reason: (error as Error).message }); }
    }
    return { ...result(ctx, state, 'uninstalled'), removed: owned.filter(ref => !retained.some(item => item.generation === ref.generation)).map(ref => ref.generation), retained, retained_external: [before.state.current, ...before.state.history].filter(ref => ref?.ownership === 'external').map(ref => ref!.path) };
  });
}
export async function recoverEnvironment(project: string, id: EnvironmentCapability) {
  const ctx = await context(project, id);
  const recoveryPath = await controlPath(ctx, ctx.recovery);
  const previousRecovery = await optional(recoveryPath);
  if (previousRecovery) {
    const pid = JSON.parse(previousRecovery).pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('环境恢复锁归属未知');
    try { process.kill(pid, 0); throw new Error('环境恢复进程仍在运行'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    if (await optional(recoveryPath) !== previousRecovery) throw new Error('环境恢复锁已变化');
    await rm(recoveryPath);
  }
  const recovery = await open(recoveryPath, 'wx');
  const recoveryOwner = JSON.stringify({ pid: process.pid, writer_id: randomUUID() });
  try {
    await recovery.writeFile(recoveryOwner);
    const ownerRaw = await optional(await controlPath(ctx, ctx.lock));
    if (ownerRaw) {
      const pid = JSON.parse(ownerRaw).pid;
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('环境锁归属未知');
      try { process.kill(pid, 0); throw new Error('环境准备进程仍在运行，停止恢复'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      if (await optional(ctx.lock) !== ownerRaw) throw new Error('环境锁已变化');
      await rm(ctx.lock);
    }
    const lock = await open(await controlPath(ctx, ctx.lock), 'wx');
    const lockOwner = JSON.stringify({ pid: process.pid, writer_id: randomUUID() });
    try {
      await lock.writeFile(lockOwner);
      const raw = await optional(await controlPath(ctx, ctx.journal));
      if (!raw) { const saved = await load(ctx); return { ...result(ctx, saved.state, 'completed', saved.raw !== null), message: '没有中断的环境事务' }; }
      const journal = JSON.parse(raw) as Journal;
      if (journal.schema_version !== '1.0' || journal.capability !== id || !['building', 'prepared', 'committed'].includes(journal.phase)
        || !(typeof journal.before === 'string' || journal.before === null) || !(typeof journal.after === 'string' || journal.after === null)
        || journal.phase !== 'building' && typeof journal.after !== 'string') throw new Error('环境恢复日志无效');
      if (journal.generation !== null) generationId(journal.generation);
      parseState(journal.before, id); if (journal.after !== null) parseState(journal.after, id);
      const current = await optional(await controlPath(ctx, ctx.pointer));
      if (current !== journal.before && current !== journal.after) throw new Error('恢复时发现环境指针已被用户修改，保留现场');
      if (journal.phase === 'committed') {
        if (current !== journal.after) throw new Error('已提交的环境指针不一致');
      } else if (current === journal.after && current !== journal.before) await atomic(ctx.pointer, journal.before, current);
      await rm(await controlPath(ctx, ctx.journal));
      const saved = await load(ctx);
      return { ...result(ctx, saved.state, 'recovered', saved.raw !== null), retained_generation: journal.generation, probe: 'not_run', message: '已恢复环境指针，独立候选仍保留供检查' };
    } finally { await lock.close(); if (await optional(await controlPath(ctx, ctx.lock)) === lockOwner) await rm(ctx.lock); }
  } finally { await recovery.close(); if (await optional(recoveryPath) === recoveryOwner) await rm(recoveryPath); }
}
