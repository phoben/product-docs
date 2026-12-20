import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { documentationDirectory } from './config.ts';
import { optionalDependencyFile, withProjectDependencyLock } from '../dependencies/project-lock.ts';

export interface Suggestion {
  business_impact: string;
  reason: string;
  actions: string[];
  source_version: string;
  environment: string;
}
export interface Reminder extends Suggestion {
  id: string;
  key: string;
  project_id: string;
  worktree_id: string;
  scope: string[];
  fingerprint: string;
  status: 'pending' | 'completed';
  resolved_reason?: string;
}
interface EventState {
  schema_version: '1.0';
  reminders: Reminder[];
  checkpoints: Record<string, { project_id: string; worktree_id: string; pending_runs: string[] }>;
  shown: Record<string, string[]>;
}
export interface LifecycleEvent {
  kind: 'Stop' | 'SessionEnd' | 'SessionStart' | 'manual';
  project_id: string;
  worktree_id: string;
  session_id: string;
  fingerprint?: string;
  scope?: string[];
  suggestion?: Suggestion;
  pending_runs?: string[];
  stop_hook_active?: boolean;
  origin?: 'business' | 'product-docs';
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function stateFile(root: string) {
  let directory = await realpath(root);
  const path = relative(directory, await documentationDirectory(root));
  for (const part of [...path.split(sep).filter(Boolean), 'provenance', 'events']) {
    directory = join(directory, part);
    try { if ((await lstat(directory)).isSymbolicLink()) throw new Error('事件状态目录不能是符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'state.json');
  for (const path of [file, file + '.lock']) {
    try { if ((await lstat(path)).isSymbolicLink()) throw new Error('事件状态不能是符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return file;
}
async function changeState<T>(root: string, action: (state: EventState) => T): Promise<T> {
  const recovering = () => optionalDependencyFile(root, '.product-docs/dependencies/project-recovery.lock');
  if (await recovering() !== null) throw new Error('项目正在恢复，请稍后重试事件');
  const file = await stateFile(root);
  const lock = await open(file + '.lock', 'wx');
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() }));
    if (await recovering() !== null) throw new Error('项目正在恢复，请稍后重试事件');
    let state: EventState = { schema_version: '1.0', reminders: [], checkpoints: {}, shown: {} };
    try {
      state = JSON.parse(await readFile(file, 'utf8'));
      if (state.schema_version !== '1.0' || !Array.isArray(state.reminders) || !state.checkpoints || !state.shown) throw new Error('事件状态格式不受支持');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const result = action(state);
    const handle = await open(temporary, 'wx');
    try { await handle.writeFile(JSON.stringify(state, null, 2) + '\n'); } finally { await handle.close(); }
    await rename(temporary, file);
    return result;
  } finally {
    try { await rm(temporary, { force: true }); }
    finally { await lock.close(); await rm(file + '.lock'); }
  }
}

/** 显式恢复与普通事件共用项目恢复门；仅清理能确认已退出且内容未变的拥有者锁。 */
export async function recoverEventState(root: string) {
  return withProjectDependencyLock(root, async () => {
    const file = (await stateFile(root)) + '.lock';
    let original: string;
    try { original = await readFile(file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { recovered: false }; throw error; }
    let pid: number;
    try { pid = JSON.parse(original).pid; } catch { throw new Error('事件锁归属未知，请保留现场并核实'); }
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('事件锁归属未知，请保留现场并核实');
    try { process.kill(pid, 0); throw new Error('事件写入进程仍在运行，保留锁'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    if (await readFile(file, 'utf8') !== original) throw new Error('事件锁已变化，停止恢复');
    await rm(file);
    return { recovered: true };
  }, true);
}

/** 只处理已计算的指纹和建议，事件回调不扫描代码、不启动浏览器或模型。 */
export async function handleLifecycleEvent(root: string, event: LifecycleEvent) {
  if (!event.project_id || !event.worktree_id || !event.session_id || !['Stop', 'SessionEnd', 'SessionStart', 'manual'].includes(event.kind)) throw new Error('事件身份或类型无效');
  if (event.stop_hook_active || event.origin === 'product-docs' && event.pending_runs === undefined && event.kind !== 'SessionStart') return { status: 'ignored', reminders: [], pending_runs: [], reason: '跳过事件重入或资料自身变化' };
  const result = await changeState(root, state => {
    const identity = digest([event.project_id, event.worktree_id]);
    const session = digest([event.project_id, event.worktree_id, event.session_id]);
    const result: { status: string; reminders: Reminder[]; pending_runs: string[]; reason?: string } = { status: 'completed', reminders: [], pending_runs: [] };
    if (event.pending_runs) {
      if (event.pending_runs.some(id => typeof id !== 'string' || !id)) throw new Error('未完成任务编号无效');
      state.checkpoints[identity] = { project_id: event.project_id, worktree_id: event.worktree_id, pending_runs: [...new Set(event.pending_runs)] };
    }
    if (event.kind !== 'SessionEnd' && event.origin !== 'product-docs' && event.fingerprint && event.suggestion) {
      const scope = [...new Set(event.scope ?? [])].sort();
      const key = digest([event.project_id, event.worktree_id, event.fingerprint, scope]);
      if (state.reminders.some(reminder => reminder.key === key)) result.status = 'deduplicated';
      else {
        const value = event.suggestion;
        if (!value.business_impact || !value.reason || !value.source_version || !value.environment || !Array.isArray(value.actions) || !value.actions.length) throw new Error('维护建议缺少业务影响、依据、动作或版本环境');
        const reminder: Reminder = { ...value, actions: [...value.actions], id: `reminder_${randomUUID()}`, key,
          project_id: event.project_id, worktree_id: event.worktree_id, scope, fingerprint: event.fingerprint, status: 'pending' };
        state.reminders.push(reminder);
        result.reminders.push(reminder);
      }
    }
    if (event.kind === 'SessionStart') {
      // 首次启动也吸收已保存的语义检查点，恢复不依赖先执行 Stop。
      result.status = 'completed';
      const shown = new Set(state.shown[session] ?? []);
      result.reminders = state.reminders.filter(reminder => reminder.project_id === event.project_id && reminder.worktree_id === event.worktree_id && reminder.status === 'pending' && !shown.has(reminder.id));
      for (const reminder of result.reminders) shown.add(reminder.id);
      state.shown[session] = [...shown];
      result.pending_runs = state.checkpoints[identity]?.pending_runs ?? [];
      return result;
    }
    return result;
  });
  if (event.kind === 'Stop' || event.kind === 'SessionEnd') {
    try {
      const { recordRagImpact } = await import('./rag/release-flow.ts');
      await recordRagImpact(root, { session_id: event.session_id, kind: event.kind });
    } catch { /* 会话只记录分发影响，失败时不在收尾阶段发布知识 */ }
  }
  return result;
}

export async function resolveReminder(root: string, id: string, reason: string, identity?: { project_id: string; worktree_id: string }) {
  if (!reason.trim()) throw new Error('解决维护建议时必须说明依据');
  return changeState(root, state => {
    const reminder = state.reminders.find(item => item.id === id && (!identity || item.project_id === identity.project_id && item.worktree_id === identity.worktree_id));
    if (!reminder) throw new Error('找不到维护建议');
    reminder.status = 'completed';
    reminder.resolved_reason = reason;
    return reminder;
  });
}
