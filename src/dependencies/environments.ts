import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, readlink, rename, rmdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep, win32, posix } from 'node:path';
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
  location?: { kind: 'absolute'; path: string };
}
interface RemovalEntry { path: string; kind: 'directory' | 'file' | 'link'; ino: string; dev: string; birthtime: number; sha256?: string; bytes?: number; mtime?: number; target?: string }
export interface PendingEnvironmentRemoval { reference: EnvironmentReference; inventory_file: string; inventory_sha256: string }
export interface EnvironmentState {
  schema_version: '1.0'; capability: EnvironmentCapability; revision: number;
  current: EnvironmentReference | null; history: EnvironmentReference[];
  pending_removal?: PendingEnvironmentRemoval[];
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
  if (raw === null) return { schema_version: '1.0', capability: id, revision: 0, current: null, history: [], pending_removal: [] };
  const state = JSON.parse(raw) as EnvironmentState;
  if (state.schema_version !== '1.0' || state.capability !== id || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.history)
    || !Object.hasOwn(state, 'current') || !(state.current === null || typeof state.current === 'object')) throw new Error('环境指针格式不受支持');
  state.pending_removal ??= [];
  if (!Array.isArray(state.pending_removal) || new Set(state.pending_removal.map(item => item.reference?.generation)).size !== state.pending_removal.length) throw new Error('待清理环境登记无效');
  for (const pending of state.pending_removal) {
    if (!pending.reference || pending.reference.ownership !== 'managed' || !/^removals\/removal_[0-9a-f-]{36}\.json$/.test(pending.inventory_file)
      || !/^[0-9a-f]{64}$/.test(pending.inventory_sha256)) throw new Error('待清理环境必须有原始受管登记及完整删除清单');
  }
  for (const ref of [state.current, ...state.history, ...state.pending_removal.map(item => item.reference)].filter(Boolean) as EnvironmentReference[]) {
    if (!ref || !['managed', 'external'].includes(ref.ownership) || typeof ref.path !== 'string' || !ref.path
      || typeof ref.version !== 'string' || !ref.version) throw new Error('环境归属记录无效');
    if (ref.ownership === 'managed') {
      generationId(ref.generation);
      if (ref.location !== undefined || isAbsolute(ref.path) || ref.path !== `.product-docs/dependencies/environments/${id}/${ref.generation}` || !ref.fingerprint || !/^[0-9a-f]{64}$/.test(ref.fingerprint.sha256)
        || !/^[0-9a-f]{64}$/.test(ref.lock_hash ?? '')) throw new Error('受管环境指纹或位置无效');
    } else {
      if (ref.fingerprint !== null || ref.lock_hash !== null) throw new Error('外部环境不能被声明为本工具完整拥有');
      if (ref.location ? ref.location.kind !== 'absolute' || !isAbsolute(ref.location.path) || ref.path !== ref.location.path : isAbsolute(ref.path)) throw new Error('外部环境绝对位置必须明确登记');
    }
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
export async function fingerprintEnvironment(directory: string, id: EnvironmentCapability, signal?: AbortSignal): Promise<EnvironmentFingerprint> {
  capability(id);
  const root = await canonicalPath(directory);
  const digest = createHash('sha256');
  let files = 0, bytes = 0;
  async function visit(current: string, prefix: string) {
    signal?.throwIfAborted();
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      signal?.throwIfAborted();
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (path === markerName || derived(path, id)) continue;
      const file = join(current, entry.name), stat = await lstat(file);
      if (stat.isSymbolicLink()) {
        digest.update(JSON.stringify([path, 'link', await readlink(file)]) + '\n'); files++;
      } else if (stat.isDirectory()) { digest.update(JSON.stringify([path, 'directory']) + '\n'); await visit(file, path); }
      else if (stat.isFile()) {
        const content = createHash('sha256');
        let size = 0;
        for await (const chunk of createReadStream(file, { signal })) { const data = chunk as Buffer; content.update(data); size += data.length; }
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
  return canonicalPath(ref.location?.kind === 'absolute' ? ref.location.path : join(ctx.root, ref.path));
}
async function verifyOwned(ctx: Context, ref: EnvironmentReference, signal?: AbortSignal) {
  if (ref.ownership === 'external') {
    if (!(await lstat(await referencePath(ctx, ref))).isDirectory()) throw new Error('外部环境目录不可用');
    return;
  }
  const root = await referencePath(ctx, ref);
  const marker = JSON.parse(await readFile(await canonicalProjectPath(root, markerName), 'utf8')) as GenerationMarker;
  if (marker.schema_version !== '1.0' || marker.capability !== ctx.id || marker.generation !== ref.generation || marker.status !== 'ready'
    || Object.keys(marker).some(key => !['schema_version', 'capability', 'generation', 'status', 'reference'].includes(key))
    || JSON.stringify(marker.reference) !== JSON.stringify(ref)) throw new Error('环境归属标记已变化，保留用户环境');
  const actual = await fingerprintEnvironment(root, ctx.id, signal), expected = ref.fingerprint;
  if (!expected || actual.sha256 !== expected.sha256 || actual.files !== expected.files || actual.bytes !== expected.bytes
    || JSON.stringify(actual.exclusions) !== JSON.stringify(expected.exclusions)) throw new Error('环境内容已有用户修改，停止接管');
}
async function probeReference(ctx: Context, ref: EnvironmentReference, probe: ProbeEnvironment) {
  const result = await probe(await referencePath(ctx, ref));
  if (!result || result.status !== 'ready' || result.version !== ref.version) throw new Error('环境探测失败或实际版本与锁定版本不符');
  return result;
}
function result(ctx: Context, state: EnvironmentState, status: string, registered = true) {
  const location = (ref: EnvironmentReference) => ref.location?.kind === 'absolute' ? ref.location.path : join(ctx.root, ref.path);
  return { status, registered, capability: ctx.id, revision: state.revision, current: state.current ? { ...state.current, project_root: location(state.current) } : null,
    history: state.history.map(ref => ({ ...ref, project_root: location(ref) })),
    cleanup_pending: !!state.pending_removal?.length,
    pending_removal: (state.pending_removal ?? []).map(item => ({ generation: item.reference.generation, version: item.reference.version, project_root: location(item.reference) })) };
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
/** 相同盘符优先存相对路径，跨盘位置只保存在本机外部引用中。 */
export function externalEnvironmentLocation(project: string, directory: string, platform: string = process.platform): Pick<EnvironmentReference, 'path' | 'location'> {
  const paths = platform === 'win32' ? win32 : posix;
  const nested = paths.relative(project, directory);
  if (paths.isAbsolute(nested)) return { path: directory, location: { kind: 'absolute', path: directory } };
  return { path: nested.split(paths.sep).join('/') || '.' };
}
export async function adoptExternalEnvironment(project: string, id: EnvironmentCapability, options: { root: string; version: string; probe: ProbeEnvironment }) {
  const ctx = await context(project, id);
  return locked(ctx, async () => {
    const before = await load(ctx), root = await canonicalPath(options.root);
    const ref: EnvironmentReference = { generation: `external_${randomUUID()}`, ownership: 'external', ...externalEnvironmentLocation(ctx.root, root), version: options.version, lock_hash: null, fingerprint: null };
    await probeReference(ctx, ref, options.probe);
    if (before.state.current?.ownership === 'external' && before.state.current.path === ref.path && before.state.current.version === ref.version) return result(ctx, before.state, 'reused_external');
    const state: EnvironmentState = { ...before.state, revision: before.state.revision + 1, current: ref, history: before.state.current ? [...before.state.history, before.state.current] : before.state.history };
    await pointerCommit(ctx, before.raw, state, null);
    return result(ctx, state, 'reused_external');
  });
}
export async function inspectEnvironment(project: string, id: EnvironmentCapability, options: { probe?: ProbeEnvironment; signal?: AbortSignal } = {}) {
  const ctx = await context(project, id, false), { state, raw } = await load(ctx);
  const transactionPending = await optional(await controlPath(ctx, ctx.journal)) !== null;
  if (!state.current) return { ...result(ctx, state, 'missing', raw !== null), transaction_pending: transactionPending };
  try {
    await verifyOwned(ctx, state.current, options.signal);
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

/** 只切换已有代际的指针；漂移的代际和其他历史仍保留。调用方须持有项目依赖写锁。 */
export async function restoreCachedEnvironment(project: string, id: EnvironmentCapability, options: {
  failedGeneration: string; version: string; lockHash?: string; signal: AbortSignal;
  matchesLock: (root: string) => Promise<boolean>; probe: ProbeEnvironment; confirmSharedLock: () => Promise<void>;
}) {
  const ctx = await context(project, id, false);
  return locked(ctx, async () => {
    const { state, raw } = await load(ctx);
    if (state.current?.ownership !== 'managed' || state.current.generation !== options.failedGeneration) {
      throw new Error('运行环境在恢复前变化');
    }
    const candidates = state.history.filter(ref => ref.ownership === 'managed' && ref.version === options.version &&
      (!options.lockHash || ref.lock_hash === options.lockHash) &&
      !state.pending_removal?.some(item => item.reference.generation === ref.generation)).slice(-3).reverse();
    for (const previous of candidates) {
      options.signal.throwIfAborted();
      try {
        if (!(await options.matchesLock(await referencePath(ctx, previous)))) continue;
        await verifyOwned(ctx, previous, options.signal);
        await probeReference(ctx, previous, options.probe);
      } catch { continue; }
      await options.confirmSharedLock();
      options.signal.throwIfAborted();
      const restored = { ...state, revision: state.revision + 1, current: previous,
        history: [...state.history.filter(ref => ref.generation !== previous.generation), state.current] };
      await pointerCommit(ctx, raw, restored, null);
      return result(ctx, restored, 'recovered');
    }
    throw new Error('项目内缺少通过校验的固定版本');
  });
}

function removalPath(path: string) {
  if (typeof path !== 'string' || isAbsolute(path) || /[\0\\:]/.test(path) || path.split('/').some(part => path !== '' && (!part || part === '.' || part === '..'))) throw new Error('删除清单含不安全的相对路径');
}
async function removalEntry(file: string, path: string): Promise<RemovalEntry> {
  const stat = await lstat(file);
  const identity = { path, ino: String(stat.ino), dev: String(stat.dev), birthtime: stat.birthtimeMs };
  if (stat.isSymbolicLink()) return { ...identity, kind: 'link', target: await readlink(file) };
  if (stat.isDirectory()) return { ...identity, kind: 'directory' };
  if (!stat.isFile()) throw new Error('环境清理仅支持普通文件、目录和链接');
  const digest = createHash('sha256'); let bytes = 0;
  for await (const chunk of createReadStream(file)) { const data = chunk as Buffer; digest.update(data); bytes += data.length; }
  const after = await lstat(file);
  if (!after.isFile() || after.ino !== stat.ino || after.dev !== stat.dev || after.mtimeMs !== stat.mtimeMs || after.size !== bytes) throw new Error('环境文件在清理核对期间发生变化');
  return { ...identity, kind: 'file', sha256: digest.digest('hex'), bytes, mtime: stat.mtimeMs };
}
async function removalTree(root: string): Promise<RemovalEntry[]> {
  const entries: RemovalEntry[] = [];
  async function visit(file: string, path: string) {
    removalPath(path);
    const entry = await removalEntry(file, path); entries.push(entry);
    if (entry.kind === 'directory') {
      const children = await readdir(file);
      children.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
      for (const child of children) await visit(join(file, child), path ? `${path}/${child}` : child);
    }
  }
  await visit(root, '');
  if (entries[0].kind !== 'directory') throw new Error('环境代际根目录已被替换');
  return entries;
}
interface RemovalInventory { schema_version: '1.0'; capability: EnvironmentCapability; reference: EnvironmentReference; entries: RemovalEntry[] }
async function createRemoval(ctx: Context, reference: EnvironmentReference): Promise<PendingEnvironmentRemoval> {
  if (reference.ownership !== 'managed') throw new Error('外部环境不能进入删除清单');
  await verifyOwned(ctx, reference);
  const root = await referencePath(ctx, reference);
  const inventory: RemovalInventory = { schema_version: '1.0', capability: ctx.id, reference, entries: await removalTree(root) };
  await verifyOwned(ctx, reference);
  const inventory_file = `removals/removal_${randomUUID()}.json`;
  const file = await canonicalProjectPath(ctx.base, inventory_file), content = JSON.stringify(inventory);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, { flag: 'wx' });
  return { reference, inventory_file, inventory_sha256: hash(content) };
}
async function readRemoval(ctx: Context, pending: PendingEnvironmentRemoval) {
  const content = await readFile(await canonicalProjectPath(ctx.base, pending.inventory_file), 'utf8');
  if (hash(content) !== pending.inventory_sha256) throw new Error('原始环境删除清单已变化，保留现场');
  const inventory = JSON.parse(content) as RemovalInventory;
  if (inventory.schema_version !== '1.0' || inventory.capability !== ctx.id || JSON.stringify(inventory.reference) !== JSON.stringify(pending.reference)
    || !Array.isArray(inventory.entries) || inventory.entries.length === 0 || new Set(inventory.entries.map(entry => entry.path)).size !== inventory.entries.length
    || inventory.entries[0].path !== '' || inventory.entries[0].kind !== 'directory') throw new Error('原始环境删除登记不完整');
  for (const entry of inventory.entries) {
    removalPath(entry.path);
    if (!['file', 'directory', 'link'].includes(entry.kind) || typeof entry.ino !== 'string' || typeof entry.dev !== 'string' || typeof entry.birthtime !== 'number'
      || entry.kind === 'file' && (!/^[0-9a-f]{64}$/.test(entry.sha256 ?? '') || !Number.isSafeInteger(entry.bytes) || typeof entry.mtime !== 'number')
      || entry.kind === 'link' && typeof entry.target !== 'string') throw new Error('原始删除条目无效');
  }
  return inventory;
}
async function externalProtects(ctx: Context, reference: EnvironmentReference, state: EnvironmentState) {
  const root = await referencePath(ctx, reference);
  for (const ref of [state.current, ...state.history]) {
    if (ref?.ownership !== 'external') continue;
    const external = await referencePath(ctx, ref), nested = relative(root, external);
    if (!isAbsolute(nested) && nested !== '..' && !nested.startsWith('..' + sep)) return true;
  }
  return false;
}
async function deleteRemaining(ctx: Context, pending: PendingEnvironmentRemoval) {
  const reference = pending.reference;
  if (reference.ownership !== 'managed') throw new Error('只允许清理原先登记的自有环境');
  const root = await canonicalProjectPath(ctx.root, reference.path);
  if (dirname(root) !== ctx.base) throw new Error('环境清理目标必须是已登记代际');
  try { await lstat(root); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const inventory = await readRemoval(ctx, pending), expected = new Map(inventory.entries.map(entry => [entry.path, entry]));
  const remaining = await removalTree(root);
  for (const entry of remaining) {
    if (JSON.stringify(entry) !== JSON.stringify(expected.get(entry.path))) throw new Error(`环境清理发现新增或被修改的用户内容，停止续删 ${entry.path || '代际根目录'}`);
  }
  // 仅逐项删除仍匹配的原始文件，目录使用非递归 rmdir，新增文件永不被递归吞掉。
  const ordered = remaining.filter(entry => entry.kind !== 'directory').concat(remaining.filter(entry => entry.kind === 'directory').sort((left, right) => right.path.split('/').length - left.path.split('/').length || right.path.length - left.path.length));
  for (const original of ordered) {
    const target = original.path ? join(root, original.path) : root;
    await canonicalProjectPath(ctx.root, dirname(target));
    let current: RemovalEntry;
    try { current = await removalEntry(target, original.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (JSON.stringify(current) !== JSON.stringify(expected.get(original.path))) throw new Error(`删除前环境条目已被用户修改 ${original.path}`);
    if (current.kind === 'directory') await rmdir(target);
    else await rm(target, { force: true });
  }
}
async function resumeRemovals(ctx: Context) {
  const removed: string[] = [], retained: Array<{ generation: string; reason: string }> = [];
  let saved = await load(ctx);
  for (const pending of [...(saved.state.pending_removal ?? [])]) {
    try {
      if (await externalProtects(ctx, pending.reference, saved.state)) {
        const state = { ...saved.state, revision: saved.state.revision + 1, pending_removal: saved.state.pending_removal!.filter(item => item.reference.generation !== pending.reference.generation) };
        await pointerCommit(ctx, saved.raw, state, null);
        retained.push({ generation: pending.reference.generation, reason: '外部只读引用正在使用该目录，已撤销删除登记并永久保留' });
        saved = await load(ctx);
        continue;
      }
      await deleteRemaining(ctx, pending);
      saved = await load(ctx);
      const current = saved.state.pending_removal?.find(item => item.reference.generation === pending.reference.generation);
      if (!current || JSON.stringify(current) !== JSON.stringify(pending)) throw new Error('待清理登记已变化，停止提交');
      const state = { ...saved.state, revision: saved.state.revision + 1, pending_removal: saved.state.pending_removal!.filter(item => item !== current) };
      await pointerCommit(ctx, saved.raw, state, null);
      removed.push(pending.reference.generation);
      await rm(await canonicalProjectPath(ctx.base, pending.inventory_file), { force: true });
      saved = await load(ctx);
    } catch (error) { retained.push({ generation: pending.reference.generation, reason: (error as Error).message }); }
  }
  return { removed, retained, saved: await load(ctx) };
}
export async function uninstallEnvironment(project: string, id: EnvironmentCapability) {
  const ctx = await context(project, id);
  return locked(ctx, async () => {
    const before = await load(ctx);
    const pending: PendingEnvironmentRemoval[] = [], retained: Array<{ generation: string; reason: string }> = [];
    for (const item of before.state.pending_removal ?? []) {
      if (await externalProtects(ctx, item.reference, before.state)) retained.push({ generation: item.reference.generation, reason: '外部只读引用正在使用该目录，已保留' });
      else pending.push(item);
    }
    const registered = new Map<string, EnvironmentReference>();
    for (const ref of [before.state.current, ...before.state.history]) {
      if (!ref || ref.ownership !== 'managed') continue;
      const existing = registered.get(ref.generation);
      if (existing && JSON.stringify(existing) !== JSON.stringify(ref)) throw new Error('同一环境代际的登记记录存在冲突，停止卸载');
      registered.set(ref.generation, ref);
    }
    for (const entry of await readdir(ctx.base, { withFileTypes: true })) {
      if (!entry.name.startsWith('gen_')) continue;
      if (pending.some(item => item.reference.generation === entry.name)) continue;
      try {
        generationId(entry.name);
        const reference = registered.get(entry.name);
        if (!reference || reference.ownership !== 'managed') throw new Error('代际未在当前或历史指针登记，不能仅凭目录标记取得删除归属');
        if (await externalProtects(ctx, reference, before.state)) throw new Error('外部只读引用正在使用该目录，已保留');
        pending.push(await createRemoval(ctx, reference));
      } catch (error) { retained.push({ generation: entry.name, reason: (error as Error).message }); }
    }
    const state: EnvironmentState = { ...before.state, revision: before.state.revision + 1, current: null, history: [], pending_removal: pending };
    // 先解除指针，再删除已逐项验证的自有代；外部引用永不进入删除集合。
    await pointerCommit(ctx, before.raw, state, null);
    const cleanup = await resumeRemovals(ctx);
    return { ...result(ctx, cleanup.saved.state, cleanup.saved.state.pending_removal?.length ? 'blocked' : 'uninstalled'), removed: cleanup.removed,
      retained: [...retained, ...cleanup.retained], retained_external: [before.state.current, ...before.state.history].filter(ref => ref?.ownership === 'external').map(ref => ref!.location?.path ?? ref!.path) };
  });
}
export async function recoverEnvironment(project: string, id: EnvironmentCapability, signal?: AbortSignal) {
  const ctx = await context(project, id);
  const recoveryPath = await controlPath(ctx, ctx.recovery);
  const previousRecovery = await optional(recoveryPath);
  if (previousRecovery !== null) {
    if (!previousRecovery.trim()) throw new Error('环境恢复锁没有拥有者记录，请先手工核实，不能自动抢占');
    let pid: number;
    try { pid = JSON.parse(previousRecovery).pid; } catch { throw new Error('环境恢复锁拥有者记录无效，请先手工核实'); }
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
    if (ownerRaw !== null) {
      if (!ownerRaw.trim()) throw new Error('环境写锁没有拥有者记录，请先手工核实，不能自动抢占');
      let pid: number;
      try { pid = JSON.parse(ownerRaw).pid; } catch { throw new Error('环境写锁拥有者记录无效，请先手工核实'); }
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
      if (!raw) {
        if (signal) {
          const saved = await load(ctx);
          return result(ctx, saved.state, 'completed', saved.raw !== null);
        }
        const cleanup = await resumeRemovals(ctx);
        return { ...result(ctx, cleanup.saved.state, cleanup.saved.state.pending_removal?.length ? 'blocked' : 'completed', cleanup.saved.raw !== null),
          removed: cleanup.removed, retained: cleanup.retained, message: cleanup.saved.state.pending_removal?.length ? '有清理条目发生变化，已保留现场' : '环境事务及待清理代际已检查' };
      }
      const journal = JSON.parse(raw) as Journal;
      if (journal.schema_version !== '1.0' || journal.capability !== id || !['building', 'prepared', 'committed'].includes(journal.phase)
        || !(typeof journal.before === 'string' || journal.before === null) || !(typeof journal.after === 'string' || journal.after === null)
        || journal.phase !== 'building' && typeof journal.after !== 'string') throw new Error('环境恢复日志无效');
      if (journal.generation !== null) generationId(journal.generation);
      parseState(journal.before, id); if (journal.after !== null) parseState(journal.after, id);
      const current = await optional(await controlPath(ctx, ctx.pointer));
      if (current !== journal.before && current !== journal.after) throw new Error('恢复时发现环境指针已被用户修改，保留现场');
      signal?.throwIfAborted();
      if (journal.phase === 'committed') {
        if (current !== journal.after) throw new Error('已提交的环境指针不一致');
      } else if (current === journal.after && current !== journal.before) await atomic(ctx.pointer, journal.before, current);
      await rm(await controlPath(ctx, ctx.journal));
      if (signal) {
        const saved = await load(ctx);
        return result(ctx, saved.state, 'recovered', saved.raw !== null);
      }
      const cleanup = await resumeRemovals(ctx);
      return { ...result(ctx, cleanup.saved.state, cleanup.saved.state.pending_removal?.length ? 'blocked' : 'recovered', cleanup.saved.raw !== null), removed: cleanup.removed, retained: cleanup.retained,
        retained_generation: journal.generation, probe: 'not_run', message: '已恢复环境指针并检查待清理代际，未确认候选继续保留' };
    } finally { await lock.close(); if (await optional(await controlPath(ctx, ctx.lock)) === lockOwner) await rm(ctx.lock); }
  } finally { await recovery.close(); if (await optional(recoveryPath) === recoveryOwner) await rm(recoveryPath); }
}
