import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { digest, exclusionReason, explicitlyIncluded, fileManifest, snapshotId, sourceScanRules, stagedManifest, type Exclusion, type SnapshotFile, type SnapshotScanRules, type SourceScanOptions, type StagedChange } from './selection.ts';
import { readSnapshotText } from './text.ts';
import { gitOutput, gitWorkingScope, readGitText } from './git-objects.ts';

export { exclusionReason };
export type { Exclusion, SnapshotFile, SnapshotScanRules };

export interface LocalSnapshot {
  capture_mode?: 'worktree' | 'git_object';
  origin_uri?: string;
  logical_source_key?: string;
  source_scope?: string;
  source_id: string;
  root: string;
  kind: 'git' | 'directory';
  commit: string | null;
  snapshot_id: string;
  rules_version: '1' | '2' | '3';
  scan_rules?: SnapshotScanRules;
  files: SnapshotFile[];
  excluded: Exclusion[];
  unavailable?: Exclusion[];
  staged?: StagedChange[];
}

const gitRoutingEnvironment = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|IMPLICIT_WORK_TREE|PREFIX|QUARANTINE_PATH|CONFIG(?:_.*)?)$/i;

async function assertStillDirectory(root: string, signal?: AbortSignal) {
  if (Object.keys(process.env).some(name => gitRoutingEnvironment.test(name))) {
    throw new Error('当前 Git 路由环境存在覆盖，无法确认固定来源仍为普通目录');
  }
  for (let path = root; ; path = dirname(path)) {
    signal?.throwIfAborted();
    if (!(await lstat(path)).isDirectory()) throw new Error('无法确认固定来源的目录层级');
    const names = new Set((await readdir(path)).map(name => name.toLowerCase()));
    const gitMetadata = names.has('head') && names.has('objects');
    if (names.has('.git') || names.has('commondir') || names.has('gitdir') || gitMetadata) {
      throw new Error('固定普通目录或其祖先出现 Git 仓库或工作树标记');
    }
    if (path === dirname(path)) break;
  }
}

export function recaptureLocalSource(source: LocalSnapshot, options: SourceScanOptions) {
  // 历史记录若还带有 Git 范围或暂存区信息，继续走原 Git 探测。
  const fixedDirectory = source.kind === 'directory' && source.commit === null &&
    source.source_scope === undefined && source.staged === undefined;
  return scanLocalSource(source.root, source.source_id, options, fixedDirectory);
}

export function sourceVersion(snapshot: LocalSnapshot) {
  return {
    source_id: snapshot.source_id, version: snapshot.snapshot_id, kind: snapshot.kind, scope: snapshot.source_scope ?? '.',
    capture_mode: snapshot.capture_mode ?? 'worktree', commit: snapshot.commit,
    rules_version: snapshot.rules_version, config_sha256: digest(JSON.stringify(snapshot.scan_rules ?? null)),
    manifest_sha256: digest(JSON.stringify(fileManifest(snapshot.files))),
    ...(snapshot.staged ? { staged_sha256: digest(JSON.stringify(stagedManifest(snapshot.staged))) } : {}),
    ...(snapshot.origin_uri ? { origin_uri: snapshot.origin_uri } : {}),
  };
}

async function stagedChanges(root: string, rules: SnapshotScanRules, excluded: Exclusion[], unavailable: Exclusion[], signal?: AbortSignal) {
  const delta = await gitOutput(root, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--relative', '-z', '--'], signal);
  const pairs = delta ? delta.slice(0, -1).split('\0') : [];
  const staged: StagedChange[] = [];
  for (let index = 0; index < pairs.length; index += 2) {
    signal?.throwIfAborted();
    const [oldMode, mode, oldObject, object, status] = pairs[index].slice(1).split(' ');
    const path = pairs[index + 1];
    const reason = exclusionReason(path, rules.excluded_directories, rules.included_directories);
    if (reason) { excluded.push({ path, reason }); continue; }
    if (status === 'U') { unavailable.push({ path, reason: 'Git 暂存区存在未解决冲突' }); continue; }
    try {
      const file = mode.startsWith('100') ? await readGitText(root, object, path, signal) : undefined;
      if (file) staged.push({ path, file });
      else if (oldMode.startsWith('100') && await readGitText(root, oldObject, path, signal)) staged.push({ path });
      else excluded.push({ path, reason: '暂存项为二进制、符号链接或子模块' });
    } catch { unavailable.push({ path, reason: 'Git 暂存区对象无法读取' }); }
  }
  return staged.sort((a, b) => a.path.localeCompare(b.path));
}

export function captureLocalSource(directory: string, sourceId = `source_${randomUUID()}`,
  options: SourceScanOptions & { signal?: AbortSignal } = {}): Promise<LocalSnapshot> {
  return scanLocalSource(directory, sourceId, options, false);
}

async function scanLocalSource(directory: string, sourceId: string,
  options: SourceScanOptions & { signal?: AbortSignal }, fixedDirectory: boolean): Promise<LocalSnapshot> {
  const { signal } = options;
  const root = await realpath(directory);
  if (fixedDirectory && root !== directory) throw new Error('固定普通目录的实际位置已变化');
  if (!(await lstat(root)).isDirectory()) throw new Error('代码来源必须是目录');
  const scan_rules = sourceScanRules(root, options);
  const legacy = scan_rules.version === '2';
  async function scan() {
    signal?.throwIfAborted();
    if (fixedDirectory) await assertStillDirectory(root, signal);
    const source_scope = fixedDirectory ? undefined : await gitWorkingScope(root, signal);
    let commit: string | null = null;
    if (source_scope && (!legacy || source_scope === '.')) {
      commit = (await gitOutput(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal).catch(error => {
        if (error.code === 1) return '';
        throw error;
      })).trim() || null;
    }
    const selected = !legacy && source_scope
      ? new Set((await gitOutput(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--'], signal)).split('\0').filter(Boolean))
      : undefined;
    const parents = new Set<string>();
    for (const path of selected ?? []) {
      for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) parents.add(path.slice(0, slash));
    }
    const files: SnapshotFile[] = [];
    const excluded: Exclusion[] = [];
    const unavailable: Exclusion[] = [];
    async function visit(path: string) {
      signal?.throwIfAborted();
      let entries;
      try { entries = await readdir(path, { withFileTypes: true }); }
      catch (error) {
        if (legacy || !['EACCES', 'EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        unavailable.push({ path: relative(root, path).split(sep).join('/') || '.', reason: '目录无法读取' });
        return;
      }
      if (!legacy && path !== root && entries.some(item => item.name === '.git')) {
        excluded.push({ path: relative(root, path).split(sep).join('/'), reason: '嵌套 Git 仓库须单独登记' });
        return;
      }
      for (const item of entries) {
        signal?.throwIfAborted();
        const absolute = join(path, item.name);
        const relativePath = relative(root, absolute).split(sep).join('/');
        const reason = exclusionReason(relativePath, scan_rules.excluded_directories, scan_rules.included_directories, item.isDirectory());
        if (reason) { excluded.push({ path: relativePath, reason }); continue; }
        if (item.isSymbolicLink()) { excluded.push({ path: relativePath, reason: '符号链接不进入本地快照' }); continue; }
        if (selected) {
          if (item.isDirectory() && selected.has(relativePath) && !parents.has(relativePath)) {
            excluded.push({ path: relativePath, reason: '子模块或嵌套仓库须单独登记' });
            continue;
          }
          const listed = item.isDirectory() ? parents.has(relativePath) : selected.has(relativePath);
          if (!listed && !explicitlyIncluded(relativePath, scan_rules.included_directories, item.isDirectory())) {
            excluded.push({ path: relativePath, reason: '未纳入 Git 跟踪或未忽略文件范围' });
            continue;
          }
        }
        if (item.isDirectory()) { await visit(absolute); continue; }
        if (!item.isFile()) { excluded.push({ path: relativePath, reason: '不是普通文件' }); continue; }
        let file: SnapshotFile | undefined;
        try {
          if (legacy) {
            const info = await lstat(absolute);
            if (!info.isFile()) throw new Error('扫描期间文件类型变化');
            if (info.size > 1024 * 1024) { excluded.push({ path: relativePath, reason: '文件超过首版 1 MiB 读取预算' }); continue; }
            const bytes = await readFile(absolute, { signal });
            if (!bytes.includes(0)) file = { path: relativePath, hash: digest(bytes), size: bytes.length, content: bytes.toString('utf8') };
          } else {
            const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
            try {
              if (!(await handle.stat()).isFile()) throw new Error('扫描期间文件类型变化');
              signal?.throwIfAborted();
              file = await readSnapshotText(relativePath, handle.createReadStream({ autoClose: false, signal }));
            } finally { await handle.close(); }
          }
        } catch (error) {
          if (legacy || !['EACCES', 'EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          unavailable.push({ path: relativePath, reason: '文件无法读取' });
          continue;
        }
        if (file) files.push(file);
        else excluded.push({ path: relativePath, reason: '非 UTF-8 文本或二进制文件暂不进入分析任务' });
      }
    }
    await visit(root);
    const staged = !legacy && source_scope ? await stagedChanges(root, scan_rules, excluded, unavailable, signal) : [];
    signal?.throwIfAborted();
    files.sort((a, b) => a.path.localeCompare(b.path));
    excluded.sort((a, b) => a.path.localeCompare(b.path));
    unavailable.sort((a, b) => a.path.localeCompare(b.path));
    return { files, excluded, unavailable, commit, source_scope, ...(source_scope && !legacy ? { staged } : {}),
      snapshot_id: snapshotId(scan_rules, files, unavailable, staged) };
  }
  const first = await scan();
  const second = await scan();
  if (fixedDirectory) await assertStillDirectory(root, signal);
  if (first.snapshot_id !== second.snapshot_id || first.commit !== second.commit || first.source_scope !== second.source_scope) throw new Error('扫描期间代码发生变化，请固定工作区后重试');
  return { source_id: sourceId, root, kind: (legacy ? second.commit : second.source_scope) ? 'git' : 'directory',
    capture_mode: 'worktree', rules_version: scan_rules.version, scan_rules, ...second };
}
