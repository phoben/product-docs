import { appendFile, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { assertCodexHookInput } from '../adapters/hosts/hooks.ts';
import { digest } from '../schema/knowledge.ts';
import { handleLifecycleEvent, type LifecycleEvent } from './events.ts';
import { deliverySummaryPreference, documentationDirectory } from './config.ts';
import { optionalDependencyFile } from '../dependencies/project-lock.ts';
import { checkpointJournal } from './checkpoint.ts';
import { canonicalProjectPath } from './paths.ts';
import { worktreePin } from './knowledge/transaction.ts';

async function maintenanceReminder(root: string, event: LifecycleEvent) {
  if (event.stop_hook_active || (event.kind !== 'SessionStart' && event.kind !== 'Stop') ||
      (event.kind === 'Stop' && event.origin === 'product-docs')) return;
  const closeout = '.product-docs/maintenance/closeout';
  const exists = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (!await exists(await canonicalProjectPath(root, closeout))) return;
  if (await deliverySummaryPreference(root) === 'off') return;
  const directory = `${closeout}/shown`;
  const worktree = await worktreePin(root);
  const start = `${directory}/start-${digest([worktree, event.session_id])}`;
  if (event.kind === 'SessionStart' && await exists(await canonicalProjectPath(root, start))) return;
  const { maintenanceCloseoutPending } = await import('./maintenance/closeout.ts');
  for await (const pending of maintenanceCloseoutPending(root, worktree, event.kind)) {
    const marker = `${directory}/${event.kind === 'SessionStart' ? 'recovery' : 'stop'}-${digest(pending)}`;
    if (await exists(await canonicalProjectPath(root, marker))) continue;
    await mkdir(await canonicalProjectPath(root, directory), { recursive: true });
    try {
      // 启动按会话限一次，同时避免不同会话反复提示同一批次。
      if (event.kind === 'SessionStart') await mkdir(await canonicalProjectPath(root, start));
      await mkdir(await canonicalProjectPath(root, marker));
      return '当前工作树有正式收尾留下的知识维护待办。首查后运行 ontowick maintenance closeout status --json，按当前授权和剩余额度接续。';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (event.kind === 'SessionStart') return;
  }
}

/** 只读取预先保存的检查点，不扫描代码或启动浏览器、模型和渲染器。 */
export async function executeCodexHook(project: string, input: unknown) {
  assertCodexHookInput(project, input);
  const root = await realpath(project);
  const key = createHash('sha256').update(root).digest('hex');
  let checkpoint: Partial<LifecycleEvent> = {};
  const docs = await documentationDirectory(root);
  const directory = join(docs, 'provenance/hooks');
  for (const path of [join(docs, 'provenance'), directory, join(directory, 'checkpoint.json'), join(directory, 'native-events.jsonl')]) {
    try { if ((await lstat(path)).isSymbolicLink()) throw new Error('Hook 检查点不能是符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  try {
    checkpoint = JSON.parse(await readFile(join(directory, 'checkpoint.json'), 'utf8'));
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) throw new Error('Hook 检查点必须是对象');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const event: LifecycleEvent = {
    kind: input.hook_event_name, session_id: input.session_id, project_id: `project_${key}`, worktree_id: `worktree_${key}`,
    pending_runs: checkpoint.pending_runs, fingerprint: checkpoint.fingerprint, scope: checkpoint.scope, suggestion: checkpoint.suggestion,
    origin: checkpoint.origin, stop_hook_active: input.stop_hook_active,
  };
  const result = await handleLifecycleEvent(root, event);
  await mkdir(directory, { recursive: true });
  await appendFile(join(directory, 'native-events.jsonl'), JSON.stringify({ schema_version: '1.0', event: event.kind, session_id: event.session_id, received_at: new Date().toISOString(), status: result.status }) + '\n');
  if (event.kind === 'SessionEnd') return { stdout: '', result };
  const reminders = result.reminders.map(reminder => `${reminder.business_impact} 建议${reminder.actions.join('、')}。（建议编号：${reminder.id}）`);
  const pending = result.pending_runs.length ? `仍有 ${result.pending_runs.length} 项产品资料任务待处理。` : '';
  const interrupted = await optionalDependencyFile(root, checkpointJournal) !== null
    ? '任务检查点同步中断，待办可能尚未更新；请显式执行 pdocs checkpoint recover。' : '';
  const review = event.kind === 'SessionStart' && await lstat(await canonicalProjectPath(root, '.product-docs/source-watch/events.sqlite'))
    .then(info => info.isFile(), error => { if (error.code === 'ENOENT') return false; throw error; })
    ? '若本轮涉及开发，先完成首查，再运行 ontowick review status --json 接续当前工作树的变化。' : '';
  const maintenance = await maintenanceReminder(root, event);
  const message = [maintenance, ...reminders, pending, interrupted, review].filter(Boolean).join('\n').slice(0, 2000);
  const output = event.kind === 'SessionStart' && message
    ? { continue: true, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: message } }
    : message ? { continue: true, systemMessage: message } : { continue: true };
  return { stdout: JSON.stringify(output) + '\n', result };
}
