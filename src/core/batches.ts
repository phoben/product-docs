import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, open, readFile, realpath, rm, writeFile, rename } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { validatePackage } from '../schema/index.ts';
import { applyProgress, createMaintenance, createScope, readMaintenance, saveMaintenance, sameSources, type SourceVersion, type ProgressPhase, type VerificationVersion } from './state.ts';
import { documentationDirectory } from './config.ts';

const execute = promisify(execFile);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export interface BatchItemInput { scope_id: string; title: string; phase?: ProgressPhase }
export interface BatchEvidence { file: string; sha256: string }
export interface BatchItem extends BatchItemInput {
  item_id: string;
  status: 'pending' | 'claimed' | 'completed' | 'failed' | 'blocked';
  attempts: number;
  merged: boolean;
  owner?: { token: string; pid: number };
  result_directory?: string;
  evidence: BatchEvidence[];
  reason?: string;
  environment?: VerificationVersion;
}
export interface Batch {
  schema_version: '1.0';
  batch_id: string;
  project_key: string;
  worktree_key: string;
  environment_id: string;
  target: SourceVersion;
  budget: { max_items: number; max_attempts: number };
  plan_hash: string;
  window_attempts: number;
  items: BatchItem[];
}
export interface BatchOptions {
  items: BatchItemInput[];
  environment_id: string;
  target: SourceVersion;
  budget: { max_items: number; max_attempts: number };
}

async function safe(root: string, file: string) {
  if (isAbsolute(file) || /^[A-Za-z]:|\\|(^|\/)\.\.?(\/|$)/.test(file)) throw new Error('批次路径必须位于指定目录');
  let target = root;
  for (const part of file.split('/')) {
    target = join(target, part);
    try { if ((await lstat(target)).isSymbolicLink()) throw new Error('批次路径不能是符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return target;
}
async function context(directory: string) {
  const root = await realpath(directory);
  let common = root;
  try {
    const git = await execute('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
    common = await realpath(resolve(root, git.stdout.trim()));
  } catch { /* 无 Git 时以当前项目为共享锁范围。 */ }
  const packageRoot = await safe(root, relative(root, await documentationDirectory(root)).split(sep).join('/'));
  const lockRoot = await safe(common, '.product-docs/batch-locks');
  await mkdir(lockRoot, { recursive: true });
  return { root, packageRoot, lockRoot, project_key: hash(common), worktree_key: hash(root) };
}
const planHash = (items: BatchItemInput[]) => hash(JSON.stringify(items.map(item => ({ scope_id: item.scope_id, title: item.title, phase: item.phase ?? 'analyzed' }))));
function validId(id: string) { if (!/^batch_[0-9a-f-]{36}$/.test(id)) throw new Error('批次编号无效'); }
async function batchFile(ctx: Awaited<ReturnType<typeof context>>, id: string) {
  validId(id);
  return safe(ctx.packageRoot, `provenance/batches/${id}.json`);
}
async function atomic(file: string, value: unknown) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  try { await rename(temporary, file); } finally { await rm(temporary, { force: true }); }
}
async function load(ctx: Awaited<ReturnType<typeof context>>, id: string): Promise<Batch> {
  const batch: Batch = JSON.parse(await readFile(await batchFile(ctx, id), 'utf8'));
  if (batch.schema_version !== '1.0' || batch.batch_id !== id || batch.project_key !== ctx.project_key || batch.worktree_key !== ctx.worktree_key || batch.plan_hash !== planHash(batch.items)) throw new Error('批次格式、范围分母或工作树身份已变化');
  return batch;
}
async function locked<T>(file: string, operation: () => Promise<T>, recovering = false) {
  if (recovering) {
    let contents: string | null = null;
    try { contents = await readFile(file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (contents) {
      const owner = JSON.parse(contents);
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('批次锁归属未知');
      try { process.kill(owner.pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        if (await readFile(file, 'utf8') !== contents) throw new Error('批次锁已更换');
        await rm(file);
      }
    }
  }
  const lock = await open(file, 'wx');
  try { await lock.writeFile(JSON.stringify({ pid: process.pid, token: randomUUID() })); return await operation(); }
  finally { await lock.close(); await rm(file, { force: true }); }
}
const scopeLock = (ctx: Awaited<ReturnType<typeof context>>, item: BatchItemInput) => join(ctx.lockRoot, 'scope-' + hash(item.scope_id) + '.lock');
const batchLock = (ctx: Awaited<ReturnType<typeof context>>, id: string) => join(ctx.lockRoot, id + '.lock');

export async function createBatch(directory: string, options: BatchOptions) {
  const ctx = await context(directory);
  if (!options.environment_id || !options.items.length || !sameSources(options.target, options.target)
    || !Object.keys(options.target).length || Object.values(options.target).some(value => !value)
    || !Number.isSafeInteger(options.budget.max_items) || options.budget.max_items < 1
    || !Number.isSafeInteger(options.budget.max_attempts) || options.budget.max_attempts < 1
    || new Set(options.items.map(item => item.scope_id)).size !== options.items.length
    || options.items.some(item => !item.scope_id || !item.title || (item.phase && !['analyzed', 'documented', 'verified'].includes(item.phase)))) throw new Error('批次范围、目标版本或预算无效');
  const batch: Batch = {
    schema_version: '1.0', batch_id: `batch_${randomUUID()}`, project_key: ctx.project_key, worktree_key: ctx.worktree_key,
    environment_id: options.environment_id, target: structuredClone(options.target), budget: { ...options.budget }, plan_hash: planHash(options.items), window_attempts: 0,
    items: options.items.map(item => ({ ...item, phase: item.phase ?? 'analyzed', item_id: `item_${randomUUID()}`, status: 'pending', attempts: 0, merged: false, evidence: [] })),
  };
  const file = await batchFile(ctx, batch.batch_id);
  await mkdir(resolve(file, '..'), { recursive: true });
  await writeFile(file, JSON.stringify(batch, null, 2), { flag: 'wx' });
  return batch;
}

export async function claimBatchItem(directory: string, id: string, itemId: string) {
  const ctx = await context(directory);
  return locked(batchLock(ctx, id), async () => {
    const batch = await load(ctx, id);
    const item = batch.items.find(item => item.item_id === itemId);
    if (!item || item.status === 'claimed' || item.status === 'completed') throw new Error('批次项不存在、正在执行或已完成');
    if (item.attempts >= batch.budget.max_attempts) throw new Error('该项重试预算已用尽');
    if (batch.window_attempts >= batch.budget.max_items) throw new Error('本轮预算已用尽，剩余范围保留为待办，恢复任务后再分批处理');
    const token = randomUUID();
    const lockFile = await open(scopeLock(ctx, item), 'wx');
    try {
      await lockFile.writeFile(JSON.stringify({ token, pid: process.pid, batch_id: id, item_id: itemId }));
      item.owner = { token, pid: process.pid }; item.status = 'claimed'; item.attempts++; item.merged = false; batch.window_attempts++;
      await atomic(await batchFile(ctx, id), batch);
    } catch (error) { await rm(scopeLock(ctx, item), { force: true }); throw error; }
    finally { await lockFile.close(); }
    return { batch, item, token };
  });
}

async function checkEvidence(item: BatchItem, target: SourceVersion, environmentId: string) {
  if (!item.result_directory || !item.evidence.length) throw new Error('完成批次项必须提供资料目录和真实证据引用');
  const root = await realpath(item.result_directory);
  const validated = await validatePackage(root);
  if (!validated.valid) throw new Error(`批次结果资料包校验失败：${JSON.stringify(validated.diagnostics)}`);
  const project = [...validated.entities.values()].find(entity => entity.kind === 'project');
  const sources = project?.value.sources as Array<{ source_id: string; version: string }> | undefined;
  if (!sources || !sameSources(Object.fromEntries(sources.map(source => [source.source_id, source.version])), target)) throw new Error('批次结果不属于固定目标来源版本');
  for (const evidence of item.evidence) {
    if (!/^[0-9a-f]{64}$/.test(evidence.sha256)) throw new Error('证据哈希无效');
    const file = await realpath(await safe(root, evidence.file));
    const nested = relative(root, file);
    if (nested === '..' || nested.startsWith(`..${sep}`) || isAbsolute(nested) || hash(await readFile(file)) !== evidence.sha256) throw new Error('证据越界、已变化或不存在');
  }
  if (item.phase === 'verified' && (!item.environment || item.environment.environment_id !== environmentId || !sameSources(item.environment.sources, target) || !item.environment.environment_version)) throw new Error('核验完成必须明确相同来源版本和运行环境');
  if (item.phase === 'verified' && ![...validated.entities.values()].some(entity => entity.kind === 'evidence' && entity.value.type === 'observation' && entity.value.verification === 'passed'
    && entity.value.environment_id === environmentId && entity.value.environment_build_version === item.environment?.environment_version)) throw new Error('核验完成必须有相同环境下已通过的实际运行证据');
}
export async function finishBatchItem(directory: string, id: string, itemId: string, token: string, result: { status: 'completed' | 'failed' | 'blocked'; result_directory?: string; evidence?: BatchEvidence[]; reason?: string; environment?: VerificationVersion }) {
  const ctx = await context(directory);
  return locked(batchLock(ctx, id), async () => {
    const batch = await load(ctx, id);
    const item = batch.items.find(item => item.item_id === itemId);
    if (!item || item.status !== 'claimed' || item.owner?.token !== token) throw new Error('批次项没有当前执行者的认领记录');
    const lock = JSON.parse(await readFile(scopeLock(ctx, item), 'utf8'));
    if (lock.token !== token) throw new Error('业务范围锁归属已变化');
    if (!['completed', 'failed', 'blocked'].includes(result.status)) throw new Error('结果状态无效');
    const next = { ...item, ...result, evidence: result.evidence ?? [] };
    if (next.status === 'completed') await checkEvidence(next, batch.target, batch.environment_id);
    else if (!next.reason) throw new Error('失败或受阻应说明原因');
    Object.assign(item, next); delete item.owner;
    await atomic(await batchFile(ctx, id), batch);
    await rm(scopeLock(ctx, item));
    return batch;
  });
}

export async function resumeBatch(directory: string, id: string) {
  const ctx = await context(directory);
  return locked(batchLock(ctx, id), async () => {
    const batch = await load(ctx, id);
    for (const item of batch.items) {
      if (item.status === 'completed') {
        try { await checkEvidence(item, batch.target, batch.environment_id); }
        catch (error) { item.status = 'blocked'; item.reason = (error as Error).message; item.merged = false; }
      }
      if (item.status !== 'claimed' || !item.owner) continue;
      try { process.kill(item.owner.pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        const lockFile = scopeLock(ctx, item);
        try {
          const lock = JSON.parse(await readFile(lockFile, 'utf8'));
          if (lock.token !== item.owner.token) throw new Error('恢复时业务范围锁归属不匹配');
          await rm(lockFile);
        } catch (inspection) { if ((inspection as NodeJS.ErrnoException).code !== 'ENOENT') throw inspection; }
        item.status = 'blocked'; item.reason = '执行进程已退出，请重试该项'; delete item.owner;
      }
    }
    if (!batch.items.some(item => item.status === 'claimed')) batch.window_attempts = 0;
    await atomic(await batchFile(ctx, id), batch);
    return report(batch);
  }, true);
}
function report(batch: Batch) {
  return { batch, total: batch.items.length, completed: batch.items.filter(item => item.status === 'completed').length,
    failed: batch.items.filter(item => item.status === 'failed').length, blocked: batch.items.filter(item => item.status === 'blocked').length,
    pending: batch.items.filter(item => item.status === 'pending').length, claimed: batch.items.filter(item => item.status === 'claimed').length };
}
export async function batchReport(directory: string, id: string) { return report(await load(await context(directory), id)); }

export async function mergeBatchProgress(directory: string, id: string, baseRevision: number) {
  const ctx = await context(directory);
  return locked(join(ctx.lockRoot, 'global-merge.lock'), async () => locked(batchLock(ctx, id), async () => {
    const batch = await load(ctx, id);
    const stateFile = await safe(ctx.packageRoot, 'maintenance.json');
    let state;
    try { state = await readMaintenance(stateFile); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; state = createMaintenance(); await saveMaintenance(stateFile, state, null); }
    if (state.revision !== baseRevision) throw new Error('全局目录修订已变化，请重新合并资料后再提交进度');
    const sharedFile = join(ctx.lockRoot, 'global-revision.json');
    try {
      const previous = JSON.parse(await readFile(sharedFile, 'utf8'));
      const equal = previous.revision === state.revision && previous.hash === hash(JSON.stringify(state));
      const newerLocal = previous.worktree_key === ctx.worktree_key && state.revision > previous.revision;
      if (!equal && !newerLocal) throw new Error('其他工作树已合并进度，先同步维护记录');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let next = structuredClone(state);
    const merged: BatchItem[] = [];
    for (const item of batch.items) {
      if (item.merged || item.status === 'claimed' || item.status === 'pending') continue;
      if (item.status === 'completed') await checkEvidence(item, batch.target, batch.environment_id);
      if (!next.scopes.some(scope => scope.scope_id === item.scope_id)) next.scopes.push(createScope(item.scope_id));
      next = applyProgress(next, { scope_id: item.scope_id, change_id: `${id}:${item.item_id}`, phase: item.phase ?? 'analyzed', target: batch.target,
        outcome: item.status === 'completed' ? 'passed' : item.status, reason: item.reason, environment: item.environment });
      merged.push(item);
    }
    if (merged.length) await saveMaintenance(stateFile, next, baseRevision);
    await atomic(sharedFile, { revision: next.revision, hash: hash(JSON.stringify(next)), worktree_key: ctx.worktree_key });
    for (const item of merged) item.merged = true;
    await atomic(await batchFile(ctx, id), batch);
    return { revision: next.revision, merged: merged.map(item => item.scope_id), ...report(batch) };
  }), true);
}
