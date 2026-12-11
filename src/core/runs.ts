import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, readdir, writeFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { captureLocalSource, type LocalSnapshot } from '../adapters/sources/local.ts';
import { validatePackage, type Diagnostic } from '../schema/index.ts';

export interface RunRecord {
  schema_version: '1.0';
  run_id: string;
  status: 'needs_agent' | 'blocked' | 'completed';
  source: LocalSnapshot;
  intent: string;
  scope: string[];
  task: {
    source_version: string;
    allowed_output: string;
    known_package: string;
    completion: string[];
  };
  diagnostics: Diagnostic[];
  validated_result?: string;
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
  return record;
}
export async function createRun(root: string, source: string, options: { intent?: string; scope?: string[] } = {}): Promise<RunRecord> {
  const snapshot = await captureLocalSource(resolve(root, source));
  const run_id = `run_${randomUUID()}`;
  const directory = await runDirectory(root, run_id);
  const registry = join(directory, '..', '..', 'sources');
  try { if ((await lstat(registry)).isSymbolicLink()) throw new Error('来源登记目录不能是符号链接'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await mkdir(registry, { recursive: true });
  const identityFile = join(registry, createHash('sha256').update(snapshot.root).digest('hex') + '.json');
  try { if ((await lstat(identityFile)).isSymbolicLink()) throw new Error('来源身份文件不能是符号链接'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try { await writeFile(identityFile, JSON.stringify({ source_id: snapshot.source_id, root: snapshot.root }), { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  snapshot.source_id = JSON.parse(await readFile(identityFile, 'utf8')).source_id;
  if (!/^source_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(snapshot.source_id)) throw new Error('保存的来源身份无效');
  const record: RunRecord = {
    schema_version: '1.0', run_id, status: 'needs_agent', source: snapshot,
    intent: options.intent || 'full', scope: options.scope || [], diagnostics: [],
    task: {
      source_version: snapshot.snapshot_id,
      allowed_output: join(directory, 'result'), known_package: join(resolve(root), 'docs/product'),
      completion: ['分析固定快照中的业务入口、角色和操作目标', '复用既有功能编号，新增结论附固定来源', '输出可校验的资料包，未实测步骤标记未运行', '显式列出待确认项、排除范围与阻塞'],
    },
  };
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'task.json'), JSON.stringify(record.task, null, 2) + '\n');
  return save(root, record);
}
export async function readRun(root: string, id: string): Promise<RunRecord> {
  const directory = await runDirectory(root, id);
  if ((await lstat(join(directory, 'run.json'))).isSymbolicLink()) throw new Error('任务文件不能是符号链接');
  const record: RunRecord = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'));
  if (record.schema_version !== '1.0' || record.run_id !== id) throw new Error('任务格式或身份不匹配');
  return record;
}
export async function resumeRun(root: string, id: string): Promise<RunRecord> {
  const record = await readRun(root, id);
  const now = await captureLocalSource(record.source.root, record.source.source_id);
  if (now.snapshot_id !== record.source.snapshot_id) {
    record.status = 'blocked';
    record.diagnostics = [{ code: 'source_changed', file: record.source.root, location: '/', message: '来源已变化，保留原快照，请创建新的任务重新分析' }];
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
  if (validated.valid && !sources?.some(source => source.source_id === record.source.source_id && source.version === record.source.snapshot_id)) {
    record.diagnostics.push({ code: 'source_version_mismatch', file: project?.file || 'manifest.json', location: '/sources', message: '提交资料必须引用本任务固定的来源身份和快照版本' });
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
  if (record.status === 'completed') record.validated_result = staging;
  return save(root, record);
}
