import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { captureLocalSource, type LocalSnapshot, type SnapshotFile } from '../adapters/sources/local.ts';
import { readRun } from './runs.ts';
import { validatePackage, type EntityRecord } from '../schema/index.ts';

export interface FileChange {
  kind: 'added' | 'modified' | 'deleted' | 'renamed';
  path: string;
  previous_path?: string;
  precision: 'content' | 'file';
  before_hash?: string;
  after_hash?: string;
  edit?: { first_line: number; removed: string[]; added: string[] };
}
export interface SnapshotDiff {
  source_id: string;
  from: string;
  to: string;
  changes: FileChange[];
  diagnostics: string[];
}
export interface ImpactCandidate {
  id: string;
  kind: string;
  file: string;
  reasons: string[];
  changed_paths: string[];
  decision: 'needs_agent';
  actions: ['review'];
}
export interface ImpactPlan {
  status: 'needs_agent' | 'completed';
  candidates: ImpactCandidate[];
  unmapped_changes: FileChange[];
  diagnostics: string[];
}

function edit(before: string, after: string) {
  const oldLines = before.split('\n'), newLines = after.split('\n');
  let first = 0, endOld = oldLines.length, endNew = newLines.length;
  while (first < endOld && first < endNew && oldLines[first] === newLines[first]) first++;
  while (endOld > first && endNew > first && oldLines[endOld - 1] === newLines[endNew - 1]) { endOld--; endNew--; }
  return { first_line: first + 1, removed: oldLines.slice(first, endOld), added: newLines.slice(first, endNew) };
}

/** 内容可恢复时提供精确替换片段，缺少旧内容时明确降级为文件级比较。 */
export function compareSnapshots(before: LocalSnapshot, after: LocalSnapshot): SnapshotDiff {
  if (before.source_id !== after.source_id || before.root !== after.root) throw new Error('只能比较同一来源身份及根目录的快照');
  const old = new Map(before.files.map(file => [file.path, file]));
  const current = new Map(after.files.map(file => [file.path, file]));
  if (old.size !== before.files.length || current.size !== after.files.length) throw new Error('快照文件路径重复');
  const changes: FileChange[] = [];
  const diagnostics: string[] = [];
  if (before.rules_version !== after.rules_version) diagnostics.push('排除规则版本变化，新增和删除可能来自范围调整，需要复核');
  const deleted = before.files.filter(file => !current.has(file.path));
  const added = after.files.filter(file => !old.has(file.path));
  const renamed = new Set<string>();
  const make = (kind: FileChange['kind'], previous: SnapshotFile | undefined, next: SnapshotFile | undefined): FileChange => {
    const precise = (!previous || typeof previous.content === 'string') && (!next || typeof next.content === 'string');
    return { kind, path: (next ?? previous)!.path, ...(kind === 'renamed' ? { previous_path: previous!.path } : {}),
      precision: precise ? 'content' : 'file', before_hash: previous?.hash, after_hash: next?.hash,
      ...(precise ? { edit: edit(previous?.content ?? '', next?.content ?? '') } : {}) };
  };
  for (const file of deleted) {
    const matches = added.filter(candidate => candidate.hash === file.hash);
    if (matches.length === 1 && deleted.filter(candidate => candidate.hash === file.hash).length === 1) {
      changes.push(make('renamed', file, matches[0]));
      renamed.add(matches[0].path);
    } else changes.push(make('deleted', file, undefined));
  }
  for (const file of added) if (!renamed.has(file.path)) changes.push(make('added', undefined, file));
  for (const file of after.files) {
    const previous = old.get(file.path);
    if (previous && previous.hash !== file.hash) changes.push(make('modified', previous, file));
  }
  for (const change of changes) {
    if (change.precision === 'file') diagnostics.push(`${change.path} 缺少可恢复的正文，只能进行文件级影响分析`);
    if (change.kind === 'deleted') diagnostics.push(`${change.path} 已离开输入范围，不能直接判定业务功能下线`);
  }
  return { source_id: before.source_id, from: before.snapshot_id, to: after.snapshot_id,
    changes: changes.sort((a, b) => a.path.localeCompare(b.path)), diagnostics };
}

/** 这里只产生可解释的候选，业务含义及是否改文由宿主判断。 */
export function planImpact(diff: SnapshotDiff, entities: Map<string, EntityRecord>): ImpactPlan {
  const diagnostics = [...diff.diagnostics];
  const edges = new Map<string, { id: string; reason: string }[]>();
  const connect = (from: string, to: string, reason: string) => {
    const list = edges.get(from) ?? [];
    list.push({ id: to, reason });
    edges.set(from, list);
  };
  for (const entity of entities.values()) {
    const value = entity.value as Record<string, any>;
    if (entity.kind === 'relation') {
      const reason = `关系 ${entity.id}（${value.type}，依据版本 ${value.applicable_version}）`;
      if (value.type === 'depends_on') connect(value.to, value.from, reason);
      else if (['supports', 'used_by', 'impacts'].includes(value.type)) connect(value.from, value.to, reason);
      else { connect(value.from, value.to, reason + '，关系方向需复核'); connect(value.to, value.from, reason + '，关系方向需复核'); }
      if (value.applicable_version !== diff.from) diagnostics.push(`关系 ${entity.id} 依据版本与比较起点不同，候选需复核`);
    }
    if (entity.kind === 'feature') {
      connect(value.text_ref.block_id, entity.id, '正文块属于该功能');
      for (const id of value.journey_ids) connect(entity.id, id, '功能包含操作流程');
    }
    if (entity.kind === 'journey') for (const step of value.steps) {
      connect(entity.id, step.id, '流程包含操作步骤');
      connect(step.id, entity.id, '步骤属于操作流程');
    }
    if (entity.kind === 'step') {
      connect(value.text_ref.block_id, entity.id, '正文块描述该步骤');
      for (const id of value.asset_refs) connect(entity.id, id, '步骤使用素材，需要判断是否重拍');
    }
    if (entity.kind === 'publication') for (const id of value.input_ids) connect(id, entity.id, '成品实际输入包含该对象');
  }
  const candidates = new Map<string, ImpactCandidate>();
  const unmapped: FileChange[] = [];
  for (const change of diff.changes) {
    const seeds: { id: string; reason: string }[] = [];
    for (const entity of entities.values()) {
      const value = entity.value as Record<string, any>;
      if (entity.kind === 'evidence' && value.source_id === diff.source_id
        && [change.path, change.previous_path].includes(value.location.file)) {
        seeds.push({ id: entity.id, reason: `依据 ${entity.id} 指向变化文件 ${value.location.file}` });
        for (const ref of value.conclusion_refs) seeds.push({ id: ref.block_id, reason: `变化依据支持正文块 ${ref.block_id}` });
        if (value.source_version !== diff.from) diagnostics.push(`依据 ${entity.id} 版本与比较起点不同，需复核关联是否仍有效`);
      }
    }
    // 来源级关系只能扩大候选，无法证明该文件已建立精确依据映射。
    if (!seeds.length) unmapped.push(change);
    if (edges.has(diff.source_id)) seeds.push({ id: diff.source_id, reason: '来源级关系可能影响该对象，需要宿主缩小范围' });
    const visited = new Set<string>();
    const queue = [...seeds];
    while (queue.length) {
      const node = queue.shift()!;
      const entity = entities.get(node.id);
      if (entity && entity.kind !== 'relation') {
        const candidate = candidates.get(node.id) ?? { id: node.id, kind: entity.kind, file: entity.file,
          reasons: [], changed_paths: [], decision: 'needs_agent' as const, actions: ['review'] as ['review'] };
        if (!candidate.reasons.includes(node.reason)) candidate.reasons.push(node.reason);
        if (!candidate.changed_paths.includes(change.path)) candidate.changed_paths.push(change.path);
        candidates.set(node.id, candidate);
      }
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      for (const edge of edges.get(node.id) ?? []) queue.push({ id: edge.id, reason: edge.reason });
    }
  }
  return { status: diff.changes.length ? 'needs_agent' : 'completed', candidates: [...candidates.values()].sort((a, b) => a.id.localeCompare(b.id)),
    unmapped_changes: unmapped, diagnostics: [...new Set(diagnostics)] };
}

async function safeDirectory(root: string, parts: string[]) {
  let path = await realpath(root);
  for (const part of parts) {
    path = join(path, part);
    try { if ((await lstat(path)).isSymbolicLink()) throw new Error('影响记录目录不能是符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  await mkdir(path, { recursive: true });
  return path;
}

export async function createImpact(root: string, options: { fromRun: string; toRun?: string; source?: string; packageDirectory?: string }) {
  const baseline = await readRun(root, options.fromRun);
  const target = options.toRun ? (await readRun(root, options.toRun)).source
    : await captureLocalSource(options.source ? resolve(root, options.source) : baseline.source.root, baseline.source.source_id);
  const diff = compareSnapshots(baseline.source, target);
  let entities = new Map<string, EntityRecord>();
  const packageDirectory = options.packageDirectory ?? join(root, 'docs/product');
  const packageDiagnostics: string[] = [];
  try {
    const checked = await validatePackage(packageDirectory);
    if (checked.valid) entities = checked.entities;
    else packageDiagnostics.push(...checked.diagnostics.map(item => `${item.file} ${item.code} ${item.message}`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    packageDiagnostics.push('尚无资料包，所有变化需要宿主建立业务关联');
  }
  const plan = planImpact(diff, entities);
  const impact_id = `impact_${randomUUID()}`;
  const record = { schema_version: '1.0', impact_id, ...plan, diff,
    diagnostics: [...packageDiagnostics, ...plan.diagnostics], source_before: baseline.source, source_after: target };
  const directory = await safeDirectory(root, ['docs', 'product', 'provenance', 'impacts']);
  const output = join(directory, impact_id + '.json');
  const temporary = output + '.tmp';
  await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  try { await rename(temporary, output); } finally { await rm(temporary, { force: true }); }
  return { ...record, output, message: diff.changes.length ? '已生成影响候选，仍需宿主判断业务变化和更新动作。' : '固定快照的纳入文件没有变化。' };
}
