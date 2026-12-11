import { createHash } from 'node:crypto';
import { realpath, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { documentationDirectory } from './config.ts';
import { optionalDependencyFile, dependencyFile, withProjectDependencyLock, writeDependencyFile } from '../dependencies/project-lock.ts';
import { handleLifecycleEvent, recoverEventState, resolveReminder, type LifecycleEvent } from './events.ts';

export const checkpointJournal = '.product-docs/checkpoint-journal.json';
type Checkpoint = Partial<LifecycleEvent> & { source_versions?: Record<string, string> };
interface TaskStatus { run_id: string; status: 'needs_agent' | 'blocked' | 'completed' }
const encode = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
async function identity(root: string) {
  const key = createHash('sha256').update(await realpath(root)).digest('hex');
  return { project_id: `project_${key}`, worktree_id: `worktree_${key}` };
}
async function location(root: string) { return join(relative(await realpath(root), await documentationDirectory(root)), 'provenance/hooks/checkpoint.json'); }
function parse(raw: string | null): Checkpoint {
  const value = raw === null ? {} : JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.pending_runs !== undefined
    && (!Array.isArray(value.pending_runs) || value.pending_runs.some((id: unknown) => typeof id !== 'string' || !id))) throw new Error('Hook 检查点格式无效');
  return value;
}
function withTask(value: Checkpoint, task: TaskStatus) {
  const pending = new Set(value.pending_runs ?? []);
  if (task.status === 'completed') pending.delete(task.run_id); else pending.add(task.run_id);
  return { ...value, pending_runs: [...pending].sort() };
}
export async function assertCheckpointSettled(root: string) {
  if (await optionalDependencyFile(root, checkpointJournal) !== null) throw new Error('任务检查点同步中断，请先执行 pdocs checkpoint recover');
}
export async function readCheckpoint(root: string) { return parse(await optionalDependencyFile(root, await location(root))); }

export async function resolveCheckpointReminder(root: string, id: string, reason: string) {
  return resolveReminder(root, id, reason, await identity(root));
}

async function remember(root: string, checkpoint: Checkpoint) {
  if (checkpoint.origin !== 'product-docs' && checkpoint.fingerprint && checkpoint.suggestion)
    await handleLifecycleEvent(root, { ...checkpoint, ...await identity(root), kind: 'manual', session_id: 'checkpoint-save' });
}

/** 先留恢复依据再保存任务；回调只读取这个小检查点，不遍历任务或来源。 */
export async function saveTaskCheckpoint<T>(root: string, task: TaskStatus, save: () => Promise<T>): Promise<T> {
  return withProjectDependencyLock(root, async () => {
    await assertCheckpointSettled(root);
    const file = await location(root), before = await optionalDependencyFile(root, file);
    const after = encode(withTask(parse(before), task));
    const journal = encode({ schema_version: '1.0', file, run_id: task.run_id, before, after });
    await writeDependencyFile(root, checkpointJournal, journal, null);
    const result = await save();
    await writeDependencyFile(root, file, after, before);
    await rm(await dependencyFile(root, checkpointJournal));
    return result;
  });
}

/** 宿主提供语义判断，核心验证并保存；项目身份由原生回调从当前目录计算。 */
export async function saveCheckpoint(root: string, input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('检查点输入必须是对象');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(key => !['source_versions', 'scope', 'suggestion', 'origin'].includes(key))) throw new Error('检查点含未支持字段');
  const versions = value.source_versions;
  if (!versions || typeof versions !== 'object' || Array.isArray(versions) || !Object.keys(versions).length
    || Object.entries(versions).some(([id, version]) => !id.trim() || typeof version !== 'string' || !version.trim())) throw new Error('检查点需要完整的来源版本向量');
  if (!Array.isArray(value.scope) || !value.scope.length || value.scope.some(item => typeof item !== 'string' || !item.trim())) throw new Error('检查点需要明确业务范围');
  const suggestion = value.suggestion as Record<string, unknown> | undefined;
  if (!suggestion || typeof suggestion !== 'object' || Array.isArray(suggestion)
    || ['business_impact', 'reason', 'environment'].some(key => typeof suggestion[key] !== 'string' || !(suggestion[key] as string).trim())
    || !Array.isArray(suggestion.actions) || !suggestion.actions.length || suggestion.actions.some(item => typeof item !== 'string' || !item.trim())
    || Object.keys(suggestion).some(key => !['business_impact', 'reason', 'environment', 'actions'].includes(key))) throw new Error('维护建议需要业务影响、依据、动作和验证环境');
  if (value.origin !== undefined && value.origin !== 'business' && value.origin !== 'product-docs') throw new Error('检查点来源标记无效');
  const source_versions = Object.fromEntries(Object.entries(versions).sort(([a], [b]) => a.localeCompare(b))) as Record<string, string>;
  const scope = [...new Set(value.scope as string[])].sort();
  const semantic = { source_versions, scope, suggestion, origin: value.origin ?? 'business' };
  const fingerprint = createHash('sha256').update(JSON.stringify([source_versions, scope])).digest('hex');
  return withProjectDependencyLock(root, async () => {
    await assertCheckpointSettled(root);
    const file = await location(root), before = await optionalDependencyFile(root, file);
    const previous = parse(before);
    // 先接续上次可能尚未登记的建议；连续保存不能覆盖未处理的业务影响。
    await remember(root, previous);
    if (value.origin === 'product-docs') return { status: 'ignored', checkpoint: previous, reason: '资料自身变化保留既有业务建议' };
    const checkpoint = { ...previous, ...semantic, fingerprint, suggestion: { ...suggestion, source_version: JSON.stringify(source_versions) } } as Checkpoint;
    await writeDependencyFile(root, file, encode(checkpoint), before);
    await remember(root, checkpoint);
    return { status: 'completed', checkpoint };
  });
}

export async function recoverCheckpoint(root: string) {
  const events = await recoverEventState(root);
  return withProjectDependencyLock(root, async () => {
    const raw = await optionalDependencyFile(root, checkpointJournal);
    if (raw === null) return { status: 'completed', recovered: false, events_recovered: events.recovered };
    const journal = JSON.parse(raw);
    if (!journal || journal.schema_version !== '1.0' || journal.file !== await location(root)
      || !/^run_[0-9a-f-]{36}$/.test(journal.run_id) || journal.before !== null && typeof journal.before !== 'string' || typeof journal.after !== 'string') throw new Error('检查点恢复记录无效，请保留现场');
    const before = parse(journal.before); parse(journal.after);
    const current = await optionalDependencyFile(root, journal.file);
    if (current !== journal.before && current !== journal.after) throw new Error('检查点已被其他写入者修改，停止恢复覆盖');
    const { readRun } = await import('./runs.ts');
    let task: TaskStatus | undefined;
    try { task = await readRun(root, journal.run_id); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (task && !['needs_agent', 'blocked', 'completed'].includes(task.status)) throw new Error('实际任务状态无效，保留恢复现场');
    // 以实际落盘的任务状态为准；任务尚未创建时保持原待办。
    const recovered = task ? withTask(before, task) : before;
    await writeDependencyFile(root, journal.file, encode(recovered), current);
    await rm(await dependencyFile(root, checkpointJournal));
    return { status: 'completed', recovered: true, events_recovered: events.recovered, checkpoint: recovered };
  }, true);
}
