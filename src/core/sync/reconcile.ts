import { isAbsolute, relative, resolve, sep } from 'node:path';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { captureLocalSource } from '../../adapters/sources/local.ts';
import { gitOutput } from '../../adapters/sources/git-objects.ts';
import { digest, distinctStagedManifest, exclusionReason, fileManifest, sourceScanRules } from '../../adapters/sources/selection.ts';
import { readSnapshotText } from '../../adapters/sources/text.ts';
import { documentationDirectory, knowledgeRevisionDirectories, sourceSettings } from '../config.ts';
import { canonicalPath } from '../paths.ts';
import { acquireWatchWriter, clearWatchGap, openWatchJournal, recordWatchGap, watchDirectory, type readSourceWatch, type WatchManifest } from './journal.ts';

export const slash = (path: string) => path.split(sep).join('/');
export const isOutside = (path: string) => path === '..' || path.startsWith('../') || isAbsolute(path);

export async function watchSources(root: string) {
  root = await canonicalPath(root);
  const [output, settings] = await Promise.all([documentationDirectory(root), sourceSettings(root)]);
  const sources = [...new Map(settings.map(source => [source.path, source])).values()];
  const generated = [output, ...knowledgeRevisionDirectories(root), resolve(root, '.product-docs'),
    resolve(root, 'docs/knowledge/content'), resolve(root, 'docs/knowledge/reliability')];
  return sources.map(({ path, includeDirectories }) => {
    const rules = sourceScanRules(path, { includeDirectories, excludeDirectories: generated });
    const generatedParents = new Set<string>();
    for (const directory of rules.excluded_directories) {
      for (let slash = directory.indexOf('/'); slash !== -1; slash = directory.indexOf('/', slash + 1)) {
        generatedParents.add(directory.slice(0, slash));
      }
    }
    return { path, id: digest(path), rules, generatedParents };
  });
}

export type WatchSource = Awaited<ReturnType<typeof watchSources>>[number];
type Journal = Awaited<ReturnType<typeof openWatchJournal>>;
const scopeKey = (sources: WatchSource[]) => JSON.stringify(sources.map(({ id, rules }) => [id, rules]).sort());

function gitPin(path: string, args: string[], signal: AbortSignal) {
  return gitOutput(path, args, signal).then(output => output.trim() || null).catch(error => {
    if (error.code === 1) return null;
    throw error;
  });
}

export async function reconcileDirectoryFiles(root: string, journal: Journal, sources: WatchSource[], verifySubscription: () => void) {
  const { sequence, merged_sequence } = journal.window();
  if (sequence === merged_sequence) return false;
  const manifests = journal.baseline();
  if (!manifests || manifests.length !== 1 || sources.length !== 1 || sources[0].path !== root) return false;
  const [manifest] = manifests, [{ id, rules }] = sources;
  if (manifest.kind !== 'directory' || manifest.id !== id || manifest.rules !== digest(JSON.stringify(rules))) return false;
  const changes = journal.unmerged(merged_sequence, sequence);
  // 简单文件保存只核对登记的路径。目录、Git 或策略变化走完整选择器。
  const directories = new Set(manifest.files.filter(file => file.path.includes('/')).map(file => file.path.split('/')[0]));
  if (changes.some(({ source, path }) => source !== id || path.includes('/') || directories.has(path) ||
    ['.', '.gitignore', 'product-docs.config.json'].includes(path))) return false;
  const files = new Map(manifest.files.map(file => [file.path, file]));
  const signal = AbortSignal.timeout(5000);
  for (const { path, project_path } of changes) {
    const absolute = resolve(root, path);
    try {
      signal.throwIfAborted();
      const info = await lstat(absolute);
      if (info.isDirectory()) return false;
      let file;
      if (info.isFile() && !exclusionReason(path, rules.excluded_directories, rules.included_directories)) {
        const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          if (!(await handle.stat()).isFile()) return false;
          file = await readSnapshotText(path, handle.createReadStream({ autoClose: false, signal }));
        } finally { await handle.close(); }
      }
      if (file) files.set(path, { path, project_path, hash: file.hash });
      else files.delete(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      files.delete(path);
    }
  }
  verifySubscription();
  manifest.files = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  journal.reconcile(sequence, manifests, true);
  return true;
}

export async function captureWatchManifests(root: string, sources: WatchSource[]) {
  const signal = AbortSignal.timeout(5000);
  const manifests: WatchManifest[] = [];
  for (const { id, path, rules } of sources) {
    const snapshot = await captureLocalSource(path, id, { scanRules: rules, signal });
    if (snapshot.unavailable?.length) throw new Error('部分来源无法读取');
    const ref = snapshot.kind === 'git' ? await gitPin(path, ['symbolic-ref', '--quiet', 'HEAD'], signal) : null;
    const currentFiles = fileManifest(snapshot.files).map(file => {
      const projectPath = slash(relative(root, resolve(path, file.path)));
      return { ...file, project_path: isOutside(projectPath) ? null : projectPath };
    }).filter(({ project_path }) => project_path !== 'product-docs.lock.json');
    const projectPath = slash(relative(root, path)) || '.';
    manifests.push({ id, kind: snapshot.kind, commit: snapshot.commit, branch: ref,
      project_path: isOutside(projectPath) ? null : projectPath,
      rules: digest(JSON.stringify(rules)), staged: digest(JSON.stringify(distinctStagedManifest(snapshot.files, snapshot.staged))),
      files: currentFiles });
  }
  if (scopeKey(sources) !== scopeKey(await watchSources(root))) throw new Error('扫描期间来源设置发生变化');
  for (const [index, { path }] of sources.entries()) {
    const manifest = manifests[index];
    if (manifest.kind !== 'git') continue;
    const [branch, head] = await Promise.all([gitPin(path, ['symbolic-ref', '--quiet', 'HEAD'], signal),
      gitPin(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal)]);
    if (branch !== manifest.branch || head !== manifest.commit) throw new Error('扫描期间 Git 版本发生变化');
  }
  signal.throwIfAborted();
  return manifests;
}

export async function reconcileWatch(root: string, journal: Journal, sources: WatchSource[], verifySubscription?: () => void) {
  const { sequence } = journal.window();
  const manifests = await captureWatchManifests(root, sources);
  // 本轮扫描期间到达的通知留在原始日志里，下一轮重新核对后才推进序号。
  verifySubscription?.();
  if (journal.window().sequence !== sequence) throw new Error('扫描期间收到新的来源变化');
  journal.reconcile(sequence, manifests);
  await clearWatchGap(root);
}

export async function readSettledWatch(read: () => ReturnType<typeof readSourceWatch>) {
  const deadline = AbortSignal.timeout(5500);
  let state = await read();
  // 等已有的离线扫描结束，不在返回前发起另一次扫描。
  while (state.status === 'stopped' && state.compensation === 'pending' && !deadline.aborted) {
    await delay(50);
    state = await read();
  }
  return state;
}

export async function reconcileStoppedWatch(root: string) {
  let release: Awaited<ReturnType<typeof acquireWatchWriter>>;
  let journal: Journal | undefined;
  try {
    await watchDirectory(root);
    release = await acquireWatchWriter(root);
    if (!release) return 'busy';
    journal = await openWatchJournal(root);
    journal.pending();
    await reconcileWatch(root, journal, await watchSources(root));
    return 'complete';
  } catch {
    try {
      if (journal) journal.failed('WATCH_RECONCILE_FAILED');
      else await recordWatchGap(root, 'WATCH_JOURNAL_UNAVAILABLE');
    }
    catch { await recordWatchGap(root, 'WATCH_JOURNAL_WRITE_FAILED').catch(() => undefined); }
    return 'failed';
  } finally { journal?.close(); release?.(); }
}
