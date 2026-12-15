import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readFile, realpath, readdir, writeFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { captureLocalSource, exclusionReason, recaptureLocalSource, sourceVersion, type LocalSnapshot } from '../adapters/sources/local.ts';
import { changedManifestPaths, distinctStagedManifest, fileManifest } from '../adapters/sources/selection.ts';
import { validatePackage, type Diagnostic } from '../schema/index.ts';
import { documentationDirectory, knowledgeRevisionDirectories, sourceSettings } from './config.ts';
import { canonicalPath } from './paths.ts';
import { sameSources } from './state.ts';
import { saveTaskCheckpoint } from './checkpoint.ts';
import { readGitSnapshot } from '../adapters/sources/git.ts';
import { assertNoSymbolicPath, identityWriteLock, sharedGitSourceIdentity, sourceIdentityContext } from './source-identity.ts';
import { sourceContentStore } from './source-content.ts';
import { qualityCheckPin } from './knowledge/quality.ts';
import { queryRevisions } from './knowledge/store.ts';

export interface RunRecord {
  schema_version: '1.0';
  run_id: string;
  status: 'needs_agent' | 'blocked' | 'completed';
  source: LocalSnapshot;
  sources: LocalSnapshot[];
  intent: string;
  scope: string[];
  task: {
    source_version: string;
    source_versions: Record<string, string>;
    source_vector?: ReturnType<typeof sourceVersion>[];
    allowed_output: string;
    known_package: string;
    completion: string[];
  };
  diagnostics: Diagnostic[];
  content_status?: 'available' | 'degraded';
  impact_baseline?: { checked_at: string; check_set: Awaited<ReturnType<typeof qualityCheckPin>> | null;
    knowledge?: { revision: number; digest: string } };
  source_drift?: Array<{ source_id: string; changed_paths: string[]; coverage: 'paths' | 'source' }>;
  validated_result?: string;
  durable?: boolean;
  durable_result?: string;
  durable_result_sha256?: string;
}

function validId(id: string) {
  if (!/^run_[0-9a-f-]{36}$/.test(id)) throw new Error('任务编号无效');
}
async function runDirectory(root: string, id: string) {
  validId(id);
  const base = await realpath(root);
  let current = base;
  for (const part of ['.product-docs', 'runs', id]) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error('任务目录不能是符号链接');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return current;
}
async function save(root: string, record: RunRecord) {
  const store = await sourceContentStore(root);
  const sources = [];
  for (const source of record.sources) sources.push(await store.persist(source));
  const stored = { ...record, source: sources[0], sources };
  return saveTaskCheckpoint(root, record, async () => {
    const directory = await runDirectory(root, record.run_id);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(stored, null, 2) + '\n', { flag: 'wx' });
    try { await rename(temporary, join(directory, 'run.json')); }
    finally { await rm(temporary, { force: true }); }
    if (record.durable) await saveDurableRun(root, stored);
    return record;
  });
}

async function durablePath(root: string, relativeFile: string) {
  const base = await realpath(root);
  const target = resolve(await documentationDirectory(root), relativeFile);
  const nested = relative(base, target);
  if (nested === '..' || nested.startsWith('..' + sep) || isAbsolute(nested)) throw new Error('持久任务位置必须在项目内');
  let current = base;
  for (const part of nested.split(sep)) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('持久任务位置不能经过符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return target;
}
async function saveDurableRun(root: string, record: RunRecord) {
  const file = await durablePath(root, `provenance/runs/${record.run_id}.json`);
  await mkdir(resolve(file, '..'), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  try { await rename(temporary, file); } finally { await rm(temporary, { force: true }); }
}

export async function hashRunCandidate(directory: string): Promise<string> {
  const files: Array<[string, string]> = [];
  async function visit(current: string, prefix = '') {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) throw new Error('候选资料不能包含符号链接');
      const file = prefix + entry.name;
      if (entry.isDirectory()) await visit(join(current, entry.name), file + '/');
      else if (entry.isFile()) files.push([file, createHash('sha256').update(await readFile(join(current, entry.name))).digest('hex')]);
      else throw new Error('候选资料包含非普通文件');
    }
  }
  await visit(directory);
  files.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

/** 本机缓存可重建，来源身份的持久事实随资料包保存。 */
export async function persistentSourceIdentity(root: string, key: string, proposed?: string) {
  if (!key || proposed && !/^source_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(proposed)) throw new Error('持久来源身份无效');
  const path = await durablePath(root, 'provenance/source-identities.json');
  await mkdir(resolve(path, '..'), { recursive: true });
  const lockPath = await durablePath(root, 'provenance/source-identities.lock');
  const lock = await identityWriteLock(lockPath);
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid }));
    let original: string | null = null;
    let record: { schema_version: '1.0'; identities: Record<string, string> } = { schema_version: '1.0', identities: {} };
    try {
      original = await readFile(path, 'utf8'); record = JSON.parse(original);
      if (record.schema_version !== '1.0' || !record.identities || typeof record.identities !== 'object' || Array.isArray(record.identities)
        || Object.values(record.identities).some(id => !/^source_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))) throw new Error('持久来源身份清单无效');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (Object.hasOwn(record.identities, key)) return record.identities[key];
    const id = proposed ?? `source_${randomUUID()}`;
    Object.defineProperty(record.identities, key, { value: id, enumerable: true, configurable: true, writable: true });
    await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    let current: string | null = null;
    try { current = await readFile(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (current !== original) throw new Error('来源身份清单在写入期间发生变化');
    await rename(temporary, path);
    return id;
  } finally { await rm(temporary, { force: true }); await lock.close(); await rm(lockPath); }
}
async function knownPersistentIdentity(root: string, keys: string[]) {
  let record: { schema_version: string; identities: Record<string, string> };
  try { record = JSON.parse(await readFile(await durablePath(root, 'provenance/source-identities.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  if (record.schema_version !== '1.0' || !record.identities || Array.isArray(record.identities) || typeof record.identities !== 'object'
    || Object.values(record.identities).some(id => !/^source_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))) throw new Error('持久来源身份清单无效');
  return keys.filter(key => Object.hasOwn(record.identities, key)).map(key => record.identities[key]);
}

export async function sourceIdentity(root: string, source: string): Promise<string> {
  await assertNoSymbolicPath(root);
  const projectRoot = await realpath(root);
  const context = await sourceIdentityContext(source);
  const sourceRoot = context.sourceRoot;
  const directory = await runDirectory(projectRoot, `run_${randomUUID()}`);
  const registry = join(directory, '..', '..', 'sources');
  await assertNoSymbolicPath(registry, true);
  await mkdir(registry, { recursive: true });
  const identityFile = join(registry, createHash('sha256').update(sourceRoot).digest('hex') + '.json');
  await assertNoSymbolicPath(identityFile, true);
  let original: string | null = null, cachedId: string | undefined;
  try {
    original = await readFile(identityFile, 'utf8');
    const cached = JSON.parse(original);
    if (cached.root !== sourceRoot || !/^source_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(cached.source_id)) throw new Error('保存的本机来源身份无效');
    cachedId = cached.source_id;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // 项目相对键随资料移交，旧绝对键仍用于识别既有资料，不能静默重新编号。
  const portableKey = `project-source:${relative(projectRoot, sourceRoot).split(sep).join('/') || '.'}`;
  const legacyKey = `local:${sourceRoot}`;
  const known = [...new Set([...(cachedId ? [cachedId] : []), ...await knownPersistentIdentity(projectRoot, [portableKey, legacyKey])])];
  if (known.length > 1) throw new Error('既有本机与持久来源编号冲突，保留现场并先处理迁移');
  const id = context.kind === 'git' ? await sharedGitSourceIdentity(context, known[0]) : known[0] ?? `source_${randomUUID()}`;
  const portableId = await persistentSourceIdentity(projectRoot, portableKey, id);
  const legacyId = await persistentSourceIdentity(projectRoot, legacyKey, id);
  if (portableId !== id || legacyId !== id) throw new Error('来源身份在登记期间发生冲突，停止重新编号');
  if (cachedId && cachedId !== id) throw new Error('既有来源缓存与共同工作树编号冲突');
  if (!cachedId) {
    const temporary = identityFile + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify({ source_id: id, root: sourceRoot }), { flag: 'wx' });
    try {
      let current: string | null = null;
      try { current = await readFile(identityFile, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (current !== original) {
        const concurrent = current ? JSON.parse(current) : undefined;
        if (concurrent?.source_id === id && concurrent.root === sourceRoot) return id;
        throw new Error('本机来源身份在写入期间发生变化');
      }
      await rename(temporary, identityFile);
    } finally { await rm(temporary, { force: true }); }
  }
  return id;
}

export async function createRun(root: string, source: string | string[], options: { intent?: string; scope?: string[] } = {}): Promise<RunRecord> {
  root = await canonicalPath(root);
  const knownPackage = await documentationDirectory(root);
  const settings = await sourceSettings(root);
  const inputs = Array.isArray(source) ? source : [source];
  if (!inputs.length || inputs.some(path => typeof path !== 'string' || !path)) throw new Error('任务需要至少一个明确的本地来源');
  const snapshots: LocalSnapshot[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    await assertNoSymbolicPath(resolve(root, input));
    const sourcePath = await realpath(resolve(root, input));
    // 知识修订是调查输出。发布独立范围不应改变后续范围的源码输入。
    const snapshot = await captureLocalSource(sourcePath, undefined, {
      excludeDirectories: [knownPackage, ...knowledgeRevisionDirectories(root)],
      includeDirectories: settings.find(item => item.path === sourcePath)?.includeDirectories });
    if (seen.has(snapshot.root)) throw new Error('相同代码来源不能在任务中重复登记');
    seen.add(snapshot.root);
    snapshot.source_id = await sourceIdentity(root, snapshot.root);
    snapshots.push(snapshot);
  }
  return createSnapshotRun(root, snapshots, options);
}

export async function createSnapshotRun(root: string, snapshots: LocalSnapshot[], options: { intent?: string; scope?: string[] } = {}): Promise<RunRecord> {
  if (!snapshots.length || new Set(snapshots.map(source => source.source_id)).size !== snapshots.length) throw new Error('任务来源不能为空或重复');
  const knownPackage = await documentationDirectory(root);
  for (const source of snapshots) {
    if (source.origin_uri) continue;
    const context = await sourceIdentityContext(source.root);
    if (context.kind === 'git') source.logical_source_key = `git-source:${source.source_id}:${context.scope}`;
  }
  const snapshot = snapshots[0];
  const run_id = `run_${randomUUID()}`;
  const directory = await runDirectory(root, run_id);
  const [knowledge, checkSet] = await Promise.all([queryRevisions(root, false).catch(() => undefined),
    qualityCheckPin(root).catch(() => null)]);
  const published = knowledge?.snapshots?.[0];
  const record: RunRecord = {
    schema_version: '1.0', run_id, status: 'needs_agent', source: snapshot, sources: snapshots,
    intent: options.intent || 'full', scope: options.scope || [], diagnostics: [], content_status: 'available',
    impact_baseline: { checked_at: new Date().toISOString(), check_set: checkSet,
      ...(published ? { knowledge: { revision: Number(published.raw.revision), digest: published.digest } } : {}) },
    task: {
      source_version: snapshot.snapshot_id,
      source_versions: Object.fromEntries(snapshots.map(source => [source.source_id, source.snapshot_id])),
      source_vector: snapshots.map(sourceVersion),
      allowed_output: join(directory, 'result'), known_package: knownPackage,
      completion: ['分析固定快照中的业务入口、角色和操作目标', '复用既有功能编号，新增结论附固定来源', '输出可校验的资料包，未实测步骤标记未运行', '显式列出待确认项、排除范围与阻塞'],
    },
  };
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'task.json'), JSON.stringify(record.task, null, 2) + '\n');
  return save(root, record);
}
export async function readRun(root: string, id: string): Promise<RunRecord> {
  const directory = await runDirectory(root, id);
  let contents: string;
  try {
    if ((await lstat(join(directory, 'run.json'))).isSymbolicLink()) throw new Error('任务文件不能是符号链接');
    contents = await readFile(join(directory, 'run.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    contents = await readFile(await durablePath(root, `provenance/runs/${id}.json`), 'utf8');
  }
  const record: RunRecord = JSON.parse(contents);
  if (record.schema_version !== '1.0' || record.run_id !== id) throw new Error('任务格式或身份不匹配');
  // 兼容已经创建的单来源任务，补齐的是同一份固定输入，不重新采样来源。
  record.sources ??= [record.source];
  if (!record.sources.length || record.sources.some(source => !source || !/^source_[0-9a-f-]{36}$/.test(source.source_id) || !source.root || !source.snapshot_id)
    || new Set(record.sources.map(source => source.source_id)).size !== record.sources.length
    || new Set(record.sources.map(source => source.root)).size !== record.sources.length
    || record.sources[0].source_id !== record.source.source_id || record.sources[0].snapshot_id !== record.source.snapshot_id) throw new Error('任务来源身份重复或主来源不匹配');
  const versions = Object.fromEntries(record.sources.map(source => [source.source_id, source.snapshot_id]));
  record.task.source_versions ??= versions;
  if (!sameSources(record.task.source_versions, versions) || record.task.source_version !== record.source.snapshot_id) throw new Error('任务来源版本向量与固定快照不一致');
  const vector = record.sources.map(sourceVersion);
  if (record.task.source_vector && JSON.stringify(record.task.source_vector) !== JSON.stringify(vector)) throw new Error('任务详细来源向量与固定快照不一致');
  record.task.source_vector ??= vector;
  const store = await sourceContentStore(root);
  const contentDiagnostics: Diagnostic[] = [];
  for (const [index, source] of record.sources.entries()) {
    const restored = await store.restore(source);
    record.sources[index] = restored.snapshot;
    for (const path of restored.missing) contentDiagnostics.push({ code: 'source_content_unavailable', file: path, location: source.source_id,
      message: '固定正文无法恢复，仅保留已记录的摘要和可读区间' });
  }
  record.source = record.sources[0];
  record.content_status = contentDiagnostics.length ? 'degraded' : 'available';
  record.diagnostics = [...record.diagnostics.filter(item => item.code !== 'source_content_unavailable'), ...contentDiagnostics];
  return record;
}
export async function inspectRun(root: string, id: string, options?: {
  verifyRun?: (record: RunRecord) => void; observeSource?: (source: LocalSnapshot) => void;
}): Promise<RunRecord> {
  const record = await readRun(root, id);
  options?.verifyRun?.(record);
  const priorDrift = record.diagnostics.some(item => ['source_changed', 'source_unavailable'].includes(item.code));
  const changed: Diagnostic[] = [];
  const drift: NonNullable<RunRecord['source_drift']> = [];
  for (const source of record.sources) {
    // 固定 Git 对象已有独立的内容引用，移动分支或清理克隆目录不会改变输入。
    if (source.capture_mode === 'git_object' && source.rules_version === '3') continue;
    let now: LocalSnapshot;
    try {
      now = source.capture_mode === 'git_object' ? await readGitSnapshot(source.root, source.commit, source.source_id, { scanRules: source.scan_rules, legacy: source.rules_version === '1' })
        : await recaptureLocalSource(source, source.scan_rules
          ? { scanRules: source.scan_rules } : { excludeDirectories: [record.task.known_package] });
      if (source.kind === 'git' && now.kind !== 'git') throw new Error('无法再将固定 Git 来源识别为 Git 仓库');
      if (now.snapshot_id !== source.snapshot_id) {
        const paths = [
          ...changedManifestPaths(fileManifest(source.files), fileManifest(now.files)),
          ...changedManifestPaths(distinctStagedManifest(source.files, source.staged), distinctStagedManifest(now.files, now.staged)),
        ];
        const gaps = changedManifestPaths(
          (source.unavailable ?? []).map(item => ({ path: item.path, hash: item.reason })),
          (now.unavailable ?? []).map(item => ({ path: item.path, hash: item.reason })),
        );
        drift.push({ source_id: source.source_id, changed_paths: [...new Set([...paths, ...gaps])].sort(), coverage: paths.length || gaps.length ? 'paths' : 'source' });
        changed.push({ code: 'source_changed', file: source.root, location: source.source_id, message: '来源已变化，保留原快照，只重新调查列出的来源范围' });
      }
    } catch (error) {
      drift.push({ source_id: source.source_id, changed_paths: [], coverage: 'source' });
      changed.push({ code: 'source_unavailable', file: source.root, location: source.source_id, message: `无法复查固定来源：${(error as Error).message}` });
      continue;
    }
    options?.observeSource?.(now);
  }
  record.source_drift = drift;
  record.diagnostics = [...changed, ...record.diagnostics.filter(item => !['source_changed', 'source_unavailable'].includes(item.code))];
  if (changed.length) {
    record.status = 'blocked';
  } else if (priorDrift && record.status === 'blocked' && !record.diagnostics.length) {
    record.status = record.durable ? 'completed' : 'needs_agent';
  }
  return record;
}
export async function resumeRun(root: string, id: string): Promise<RunRecord> {
  return save(root, await inspectRun(root, id));
}
export async function submitRun(root: string, id: string, stagedPackage: string): Promise<RunRecord> {
  const record = await resumeRun(root, id);
  if (record.status === 'blocked') return record;
  if (record.content_status === 'degraded') return { ...record, status: 'blocked' };
  for (const source of record.sources) {
    for (const gap of source.unavailable ?? []) record.diagnostics.push({ code: 'source_capture_incomplete', file: gap.path, location: source.source_id, message: gap.reason });
  }
  if (record.diagnostics.some(item => item.code === 'source_capture_incomplete')) {
    record.status = 'blocked';
    return save(root, record);
  }
  const staging = await realpath(stagedPackage);
  const allowed = resolve(record.task.allowed_output);
  const nested = relative(allowed, staging);
  if (nested === '..' || nested.startsWith(`..${sep}`) || isAbsolute(nested)) throw new Error('结果应写入任务指定的暂存目录');
  const validated = await validatePackage(staging);
  record.diagnostics = validated.diagnostics;
  const project = [...validated.entities.values()].find(entity => entity.kind === 'project');
  const sources = project?.value.sources as Array<{ source_id: string; version: string }> | undefined;
  if (validated.valid && (!sources || !sameSources(Object.fromEntries(sources.map(source => [source.source_id, source.version])), record.task.source_versions))) {
    record.diagnostics.push({ code: 'source_version_mismatch', file: project?.file || 'manifest.json', location: '/sources', message: '提交资料必须完整匹配本任务的全部来源身份和固定快照版本' });
  }
  // 校验仅确认结构，不能把宿主输出自动提升为已经实测或发布。
  if (validated.valid) {
    try {
      await readFile(join(record.task.known_package, 'manifest.json'));
      const previous = await validatePackage(record.task.known_package);
      if (!previous.valid) throw new Error('既有资料包损坏，应先修复后再提交生成结果');
      for (const entity of previous.entities.values()) {
        if (entity.kind === 'feature' && !validated.entities.has(entity.id)) record.diagnostics.push({ code: 'feature_identity_lost', file: entity.file, location: '/id', message: `既有功能编号未被保留：${entity.id}。全量生成不能自动删除功能。` });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        const existing = await readdir(record.task.known_package);
        if (existing.some(name => name !== 'provenance')) throw new Error('既有资料缺少 manifest.json，保留用户内容并先修复资料包');
      } catch (inspection) {
        if ((inspection as NodeJS.ErrnoException).code !== 'ENOENT') throw inspection;
      }
    }
  }
  record.status = record.diagnostics.length ? 'blocked' : 'completed';
  if (record.status === 'completed') {
    const archive = await durablePath(root, `provenance/runs/${id}/candidate`);
    await mkdir(resolve(archive, '..'), { recursive: true });
    await mkdir(archive);
    const assets = new Set([...validated.entities.values()].filter(entity => entity.kind === 'asset').map(entity => String(entity.value.file)));
    // 当前资料包中的 Markdown 均按用户正文保留，不能因尚未建立引用而丢弃人工指南。
    // 任意历史或会话文件不从候选 provenance 搬运，来源快照由任务自身持久记录。
    await cp(staging, archive, { recursive: true, filter: async (source) => {
      const relativeFile = relative(staging, source).split(sep).join('/');
      if (!relativeFile) return true;
      if (relativeFile.split('/').includes('provenance')) return false;
      if (exclusionReason(relativeFile, [])) return false;
      const info = await lstat(source);
      if (info.isSymbolicLink()) throw new Error('归档资料不能包含符号链接');
      return info.isDirectory() || /\.(md|json)$/i.test(relativeFile) || assets.has(relativeFile);
    } });
    const archived = await validatePackage(archive);
    if (!archived.valid) throw new Error('候选资料持久归档校验失败');
    record.validated_result = staging;
    record.durable_result = archive;
    record.durable_result_sha256 = await hashRunCandidate(archive);
    record.durable = true;
  }
  return save(root, record);
}
