import { performance } from 'node:perf_hooks';
import { lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { exclusionReason } from '../../adapters/sources/selection.ts';
import { canonicalProjectPath } from '../paths.ts';
import { acquireWatchWriter, openWatchJournal, readSourceWatch, recordWatchGap, watchDirectory } from './journal.ts';
import { isOutside, reconcileDirectoryFiles, reconcileWatch, slash, watchSources, type WatchSource } from './reconcile.ts';

const quietMs = 800;
const maximumMs = 1800;
const auditMs = 5000;
const retryMs = [0, 100, 250];
type Journal = Awaited<ReturnType<typeof openWatchJournal>>;

function excluded(source: WatchSource, path: string, directory = false) {
  return exclusionReason(path, source.rules.excluded_directories, source.rules.included_directories, directory);
}

// 首次生成资料会创建父目录。仅由受管子目录组成的父目录不属于来源变化。
function containsSource(source: WatchSource, path: string, metadataOnly = false): boolean {
  if (!source.generatedParents.has(path)) return true;
  try {
    const absolute = resolve(source.path, path);
    if (!lstatSync(absolute).isDirectory()) return true;
    if (metadataOnly) return false;
    return readdirSync(absolute, { withFileTypes: true }).some(entry => {
      const child = path + '/' + entry.name;
      return !excluded(source, child, entry.isDirectory()) && containsSource(source, child);
    });
  } catch { return true; }
}

export async function watchProject(root: string, emit: (value: unknown) => void) {
  root = await canonicalProjectPath(root, '.');
  await watchDirectory(root);
  const release = await acquireWatchWriter(root);
  if (!release) return { status: 'blocked', code: 'WATCH_WRITER_ACTIVE', message: '当前工作树已有监听写入者' };
  const subscriptions = new Map<string, { source: WatchSource; watcher: FSWatcher }>();
  let journal: Journal | undefined;
  let timer: NodeJS.Timeout | undefined;
  let audit: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;
  let first = 0, last = 0;
  let stopping = false;
  let reason: string | undefined;
  let gapWrite: Promise<unknown> | undefined;
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  const stop = () => {
    stopping = true;
    clearTimeout(timer);
    clearInterval(audit);
    finish();
  };
  const fail = (code: string) => {
    reason ??= code;
    gapWrite ??= recordWatchGap(root, code).catch(() => undefined);
    stop();
  };
  const eof = () => stop();
  try {
    journal = await openWatchJournal(root);
    const log = journal;
    log.pending();
    log.start();

    function observe(key: string, source: WatchSource) {
      const subscription = { source, watcher: watch(source.path, { recursive: key !== 'config' }, (kind, filename) => {
        if (stopping) return;
        try {
          const { source } = subscription;
          const path = filename ? slash(relative(source.path, resolve(source.path, filename))) : '.';
          if (key === 'config' && path !== 'product-docs.config.json' && path !== '.') return;
          if (!path || isOutside(path) || excluded(source, path) || !containsSource(source, path, kind === 'change')) return;
          const projectPath = slash(relative(root, resolve(source.path, path)));
          if (projectPath === 'product-docs.lock.json') return;
          log.record({ source: source.id, path, project_path: isOutside(projectPath) ? null : projectPath }, kind);
          last = performance.now();
          first ||= last;
          schedule();
        } catch { fail('WATCH_JOURNAL_WRITE_FAILED'); }
      }) };
      subscription.watcher.on('error', () => {
        if (subscriptions.get(key) !== subscription) return;
        subscriptions.delete(key);
        subscription.watcher.close();
        try {
          log.failed('WATCH_OBSERVER_FAILED');
          run(true);
        } catch { fail('WATCH_JOURNAL_WRITE_FAILED'); }
      });
      return subscription;
    }

    function subscribe(sources: WatchSource[]) {
      // 配置位于项目根目录。项目不在来源范围时仍订阅其配置变化。
      const plan = new Map(sources.map(source => [source.id, source]));
      if (!sources.some(source => source.path === root)) {
        plan.set('config', { path: root, id: 'config', rules: {
          version: '3', excluded_directories: [], included_directories: [],
        }, generatedParents: new Set() });
      }
      for (const [key, source] of plan) {
        const existing = subscriptions.get(key);
        if (existing) existing.source = source;
        else subscriptions.set(key, observe(key, source));
      }
      for (const [key, entry] of subscriptions) {
        if (!plan.has(key)) {
          entry.watcher.close();
          subscriptions.delete(key);
        }
      }
    }

    async function reconcile(full: boolean) {
      let code = 'WATCH_RECONCILE_FAILED';
      for (const wait of retryMs) {
        if (wait) await delay(wait);
        if (reason) return;
        code = 'WATCH_RECONCILE_FAILED';
        const { sequence } = log.window();
        try {
          const sources = await watchSources(root);
          code = 'WATCH_OBSERVER_FAILED';
          if (!stopping) subscribe(sources);
          code = 'WATCH_RECONCILE_FAILED';
          const expected = subscriptions.size;
          const verifySubscription = () => {
            if (reason || subscriptions.size !== expected) {
              code = reason ?? 'WATCH_OBSERVER_FAILED';
              throw new Error('扫描期间监听失效');
            }
          };
          if (!full && await reconcileDirectoryFiles(root, log, sources, verifySubscription)) return;
          await reconcileWatch(root, log, sources, verifySubscription);
          return;
        } catch {
          // 正常编辑让巡查起点过期时，原始事件仍待处理。先让防抖批次完成，再由巡查补扫。
          if (log.compensated() && code === 'WATCH_RECONCILE_FAILED' && log.window().sequence > sequence) return;
          if (!reason) log.failed(code);
        }
      }
      // 本轮耗尽预算后保留缺口，由下一次重连或查询触发复查。
      reason ??= code;
      stop();
    }

    function run(full: boolean) {
      if (stopping || active) return;
      clearTimeout(timer);
      first = 0;
      active = reconcile(full).catch(() => fail('WATCH_JOURNAL_WRITE_FAILED')).finally(() => {
        active = undefined;
        schedule();
      });
    }

    function schedule() {
      clearTimeout(timer);
      if (stopping || active || !first) return;
      timer = setTimeout(() => run(false), Math.max(0, Math.min(last + quietMs, first + maximumMs) - performance.now()));
    }

    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.stdin.once('end', eof).resume();
    run(true);
    await active;
    const ready = await readSourceWatch(root);
    emit({ ...ready, quiet_ms: quietMs, maximum_ms: maximumMs, audit_ms: auditMs });
    // 启动阶段无法建立订阅时让宿主立即收到降级结果，并由下次调用恢复。
    if (ready.compensation !== 'complete') stop();
    else if (!stopping) audit = setInterval(() => {
      if (!first) run(true);
    }, auditMs);
    await stopped;
    await active;
    if (!reason && log.window().sequence > log.window().merged_sequence) {
      await reconcileWatch(root, log, await watchSources(root)).catch(() => log.failed('WATCH_RECONCILE_FAILED'));
    }
  } catch {
    fail(journal ? 'WATCH_JOURNAL_WRITE_FAILED' : 'WATCH_JOURNAL_UNAVAILABLE');
  } finally {
    stop();
    for (const { watcher } of subscriptions.values()) watcher.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    process.stdin.removeListener('end', eof).pause();
    await gapWrite;
    try { journal?.stop(); }
    catch { reason ??= 'WATCH_JOURNAL_WRITE_FAILED'; await recordWatchGap(root, reason).catch(() => undefined); }
    finally { journal?.close(); release(); }
  }
  const final = await readSourceWatch(root);
  return reason ? { ...final, status: 'degraded', code: reason } : final;
}
