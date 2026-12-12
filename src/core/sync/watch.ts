import { performance } from 'node:perf_hooks';
import { constants, lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { digest, exclusionReason, explicitlyIncluded, sourceScanRules } from '../../adapters/sources/selection.ts';
import { gitOutput, gitWorkingScope } from '../../adapters/sources/git-objects.ts';
import { readSnapshotText } from '../../adapters/sources/text.ts';
import { documentationDirectory, sourceSettings } from '../config.ts';
import { canonicalProjectPath } from '../paths.ts';
import { acquireWatchWriter, openWatchJournal, readSourceWatch, recordWatchGap, watchDirectory, type MergedChange } from './journal.ts';

const quietMs = 800;
const maximumMs = 1800;
const slash = (path: string) => path.split(sep).join('/');
const isOutside = (path: string) => path === '..' || path.startsWith('../') || isAbsolute(path);

async function watchSources(root: string) {
  const output = await documentationDirectory(root);
  const settings = await sourceSettings(root);
  const sources = [...new Map(settings.map(source => [source.path, source])).values()];
  const generated = [output, ...['.product-docs', 'docs/knowledge/revisions', 'docs/knowledge/content'].map(path => resolve(root, path))];
  return Promise.all(sources.map(async ({ path, includeDirectories }) => {
    const rules = sourceScanRules(path, { includeDirectories, excludeDirectories: generated });
    const generatedParents = new Set<string>();
    for (const directory of rules.excluded_directories) {
      for (let slash = directory.indexOf('/'); slash !== -1; slash = directory.indexOf('/', slash + 1)) {
        generatedParents.add(directory.slice(0, slash));
      }
    }
    return { path, id: digest(path), git: Boolean(await gitWorkingScope(path)), rules, generatedParents };
  }));
}

type Source = Awaited<ReturnType<typeof watchSources>>[number];
type Journal = Awaited<ReturnType<typeof openWatchJournal>>;
const configFiles = new Set(['.gitignore', 'product-docs.config.json']);

function excluded(source: Source, path: string, directory = false) {
  return exclusionReason(path, source.rules.excluded_directories, source.rules.included_directories, directory);
}

// 首次生成资料会创建父目录。仅由受管子目录组成的父目录不属于来源变化。
function containsSource(source: Source, path: string, metadataOnly = false): boolean {
  if (!source.generatedParents.has(path)) return true;
  const absolute = resolve(source.path, path);
  try {
    if (!lstatSync(absolute).isDirectory()) return true;
    if (metadataOnly) return false;
    return readdirSync(absolute, { withFileTypes: true }).some(entry => {
      const child = path + '/' + entry.name;
      return !excluded(source, child, entry.isDirectory()) && containsSource(source, child);
    });
  } catch { return true; }
}

async function mergeObservation(source: Source | undefined, change: ReturnType<Journal['unmerged']>[number],
  selected: ReadonlySet<string> | undefined): Promise<MergedChange> {
  const result = (state: MergedChange['state'], sha256: string | null = null) => ({ ...change, state, sha256 });
  if (!source || change.path === '.' || configFiles.has(change.path.split('/').at(-1)!)) return result('scope');
  try {
    const raw = resolve(source.path, change.path);
    if ((await lstat(raw)).isSymbolicLink()) return result('excluded');
    const path = await canonicalProjectPath(source.path, change.path);
    const info = await lstat(path);
    if (excluded(source, change.path, info.isDirectory())) return result('excluded');
    const listed = info.isDirectory() ? selected?.has(change.path + '/') : selected?.has(change.path);
    if (selected && !listed && !explicitlyIncluded(change.path, source.rules.included_directories, info.isDirectory())) return result('excluded');
    if (info.isDirectory()) return result('scope');
    if (!info.isFile()) return result('excluded');
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!(await handle.stat()).isFile()) return result('scope');
      const file = await readSnapshotText(change.path, handle.createReadStream({ autoClose: false }));
      return file ? result('present', file.hash) : result('excluded');
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result('removed');
    return result('scope');
  }
}

export async function watchProject(root: string, emit: (value: unknown) => void) {
  root = await canonicalProjectPath(root, '.');
  await watchDirectory(root);
  const release = await acquireWatchWriter(root);
  if (!release) return { status: 'blocked', code: 'WATCH_WRITER_ACTIVE', message: '当前工作树已有监听写入者' };
  const watchers: FSWatcher[] = [];
  let journal: Journal | undefined;
  let timer: NodeJS.Timeout | undefined;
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
    for (const watcher of watchers) watcher.close();
    finish();
  };
  const fail = (code: string) => {
    if (!reason) {
      reason = code;
      gapWrite = recordWatchGap(root, code).catch(() => undefined);
    }
    stop();
  };
  const eof = () => stop();
  try {
    journal = await openWatchJournal(root);
    const log = journal;
    const sources = await watchSources(root);
    const byId = new Map(sources.map(source => [source.id, source]));

    async function flush() {
      const { sequence, merged_sequence } = log.window();
      if (sequence === merged_sequence) return;
      const changes = log.unmerged(merged_sequence, sequence);
      const selected = new Map<string, Set<string>>();
      for (const id of new Set(changes.map(change => change.source))) {
        const source = byId.get(id);
        if (!source?.git) continue;
        const files = (await gitOutput(source.path, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--']))
          .split('\0').filter(Boolean);
        const paths = new Set(files);
        for (const file of files) {
          for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) paths.add(file.slice(0, slash + 1));
        }
        selected.set(id, paths);
      }
      const merged = [];
      for (const change of changes) merged.push(await mergeObservation(byId.get(change.source), change, selected.get(change.source)));
      log.merge(merged_sequence, sequence, merged);
    }

    function schedule() {
      clearTimeout(timer);
      if (stopping || active || !first) return;
      timer = setTimeout(() => {
        first = 0;
        active = flush().catch(() => fail('WATCH_MERGE_FAILED')).finally(() => { active = undefined; schedule(); });
      }, Math.max(0, Math.min(last + quietMs, first + maximumMs) - performance.now()));
    }

    for (const source of sources) {
      watchers.push(watch(source.path, { recursive: true }, (kind, filename) => {
        if (stopping) return;
        try {
          const path = filename ? slash(relative(source.path, resolve(source.path, filename))) : '.';
          if (!path || isOutside(path) || excluded(source, path) || !containsSource(source, path, kind === 'change')) return;
          const projectPath = slash(relative(root, resolve(source.path, path)));
          if (projectPath === 'product-docs.lock.json') return;
          log.record({ source: source.id, path, project_path: isOutside(projectPath) ? null : projectPath }, kind);
          last = performance.now();
          first ||= last;
          schedule();
        } catch { fail('WATCH_JOURNAL_WRITE_FAILED'); }
      }).on('error', () => fail('WATCH_OBSERVER_FAILED')));
    }
    if (log.window().started) await recordWatchGap(root, 'WATCH_RECONCILE_REQUIRED');
    log.start();
    first = last = performance.now();
    schedule();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.stdin.once('end', eof).resume();
    const ready = await readSourceWatch(root);
    emit({ ...ready, quiet_ms: quietMs, maximum_ms: maximumMs });
    await stopped;
    await active;
    if (!reason) await flush();
  } catch {
    fail(journal ? 'WATCH_OBSERVER_FAILED' : 'WATCH_JOURNAL_UNAVAILABLE');
  } finally {
    stop();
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
