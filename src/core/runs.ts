import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, open, readFile, realpath, readdir, writeFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { captureLocalSource, exclusionReason, type LocalSnapshot } from '../adapters/sources/local.ts';
import { validatePackage, type Diagnostic } from '../schema/index.ts';
import { documentationDirectory } from './config.ts';
import { sameSources } from './state.ts';
import { readGitSnapshot } from '../adapters/sources/git.ts';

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
    allowed_output: string;
    known_package: string;
    completion: string[];
  };
  diagnostics: Diagnostic[];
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
  const directory = await runDirectory(root, record.run_id);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  try { await rename(temporary, join(directory, 'run.json')); }
  finally { await rm(temporary, { force: true }); }
  if (record.durable) await saveDurableRun(root, record);
  return record;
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
  const lock = await open(lockPath, 'wx');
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
export async function sourceIdentity(root: string, source: string): Promise<string> {
  const sourceRoot = await realpath(source);
  const directory = await runDirectory(root, `run_${randomUUID()}`);
  let sourceId = `source_${randomUUID()}`;
  const registry = join(directory, '..', '..', 'sources');
  try { if ((await lstat(registry)).isSymbolicLink()) throw new Error('来源登记目录不能是符号链接'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await mkdir(registry, { recursive: true });
  const identityFile = join(registry, createHash('sha256').update(sourceRoot).digest('hex') + '.json');
  try { if ((await lstat(identityFile)).isSymbolicLink()) throw new Error('来源身份文件不能是符号链接'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try { await writeFile(identityFile, JSON.stringify({ source_id: sourceId, root: sourceRoot }), { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const originalIdentity = await readFile(identityFile, 'utf8');
  sourceId = JSON.parse(originalIdentity).source_id;
  if (!/^source_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sourceId)) throw new Error('保存的来源身份无效');
  const durableId = await persistentSourceIdentity(root, `local:${sourceRoot}`, sourceId);
  if (sourceId !== durableId) {
    const temporary = identityFile + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify({ source_id: durableId, root: sourceRoot }), { flag: 'wx' });
    try {
      if (await readFile(identityFile, 'utf8') !== originalIdentity) throw new Error('本机来源身份已发生变化');
      await rename(temporary, identityFile);
    } finally { await rm(temporary, { force: true }); }
  }
  return durableId;
}

export async function createRun(root: string, source: string | string[], options: { intent?: string; scope?: string[] } = {}): Promise<RunRecord> {
  const knownPackage = await documentationDirectory(root);
  const inputs = Array.isArray(source) ? source : [source];
  if (!inputs.length || inputs.some(path => typeof path !== 'string' || !path)) throw new Error('任务需要至少一个明确的本地来源');
  const snapshots: LocalSnapshot[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const snapshot = await captureLocalSource(resolve(root, input), undefined, { excludeDirectories: [knownPackage] });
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
  const snapshot = snapshots[0];
  const run_id = `run_${randomUUID()}`;
  const directory = await runDirectory(root, run_id);
  const record: RunRecord = {
    schema_version: '1.0', run_id, status: 'needs_agent', source: snapshot, sources: snapshots,
    intent: options.intent || 'full', scope: options.scope || [], diagnostics: [],
    task: {
      source_version: snapshot.snapshot_id,
      source_versions: Object.fromEntries(snapshots.map(source => [source.source_id, source.snapshot_id])),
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
  return record;
}
export async function resumeRun(root: string, id: string): Promise<RunRecord> {
  const record = await readRun(root, id);
  const changed: Diagnostic[] = [];
  for (const source of record.sources) {
    try {
      const now = source.capture_mode === 'git_object' ? await readGitSnapshot(source.root, source.commit, source.source_id)
        : await captureLocalSource(source.root, source.source_id, source.scan_rules
          ? { scanRules: source.scan_rules } : { excludeDirectories: [record.task.known_package] });
      if (now.snapshot_id !== source.snapshot_id) changed.push({ code: 'source_changed', file: source.root, location: source.source_id, message: '来源已变化，保留全部原快照，请创建新的任务重新分析' });
    } catch (error) { changed.push({ code: 'source_unavailable', file: source.root, location: source.source_id, message: `无法复查固定来源：${(error as Error).message}` }); }
  }
  if (changed.length) {
    record.status = 'blocked';
    record.diagnostics = changed;
  }
  return save(root, record);
}
export async function submitRun(root: string, id: string, stagedPackage: string): Promise<RunRecord> {
  const record = await resumeRun(root, id);
  if (record.status === 'blocked') return record;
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
    const texts = new Set(['README.md', 'glossary.md']);
    const references = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      if ('file' in value && 'block_id' in value && typeof value.file === 'string') texts.add(value.file);
      for (const child of Object.values(value)) references(child);
    };
    for (const entity of validated.entities.values()) references(entity.value);
    // 只归档当前正文、已校验结构和实际素材，不搬运临时聊天或任意历史文件。
    await cp(staging, archive, { recursive: true, filter: async (source) => {
      const relativeFile = relative(staging, source).split(sep).join('/');
      if (!relativeFile) return true;
      if (relativeFile.split('/').includes('provenance')) return false;
      if (exclusionReason(relativeFile, [])) return false;
      const info = await lstat(source);
      if (info.isSymbolicLink()) throw new Error('归档资料不能包含符号链接');
      return info.isDirectory() || relativeFile.endsWith('.json') || texts.has(relativeFile) || assets.has(relativeFile);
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
