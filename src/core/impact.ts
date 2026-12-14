import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { captureLocalSource, sourceVersion, type LocalSnapshot, type SnapshotFile } from '../adapters/sources/local.ts';
import { changedManifestPaths, distinctStagedManifest } from '../adapters/sources/selection.ts';
import { sourceContentStore } from './source-content.ts';
import { readRun } from './runs.ts';
import { validatePackage, type EntityRecord } from '../schema/index.ts';
import { documentationDirectory, knowledgeRevisionDirectories, sourceSettings } from './config.ts';
import { relative, sep, isAbsolute } from 'node:path';
import { canonicalPath, canonicalProjectPath } from './paths.ts';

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
  unknown_paths?: string[];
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
  const sameRemote = before.capture_mode === 'git_object' && after.capture_mode === 'git_object' && !!before.origin_uri && before.origin_uri === after.origin_uri;
  const sameLogicalGitSource = !!before.logical_source_key && before.logical_source_key.startsWith(`git-source:${before.source_id}:`)
    && before.logical_source_key === after.logical_source_key;
  if (before.source_id !== after.source_id || before.root !== after.root && !sameRemote && !sameLogicalGitSource) throw new Error('只能比较同一来源身份及根目录、已登记Git逻辑范围或远程来源的快照');
  const old = new Map(before.files.map(file => [file.path, file]));
  const current = new Map(after.files.map(file => [file.path, file]));
  if (old.size !== before.files.length || current.size !== after.files.length) throw new Error('快照文件路径重复');
  const changes: FileChange[] = [];
  const diagnostics: string[] = [];
  const unknown = [...new Set([...(before.unavailable ?? []), ...(after.unavailable ?? [])].map(item => item.path))].sort();
  const readable = (path: string) => !unknown.some(prefix => prefix === '.' || path === prefix || path.startsWith(prefix + '/'));
  if (unknown.length) diagnostics.push(`以下范围缺少可读输入，需要重新核对：${unknown.join('、')}`);
  if (before.rules_version !== after.rules_version || JSON.stringify(before.scan_rules ?? null) !== JSON.stringify(after.scan_rules ?? null)) diagnostics.push('排除规则版本或范围变化，新增和删除可能来自范围调整，需要复核');
  const deleted = before.files.filter(file => !current.has(file.path) && readable(file.path));
  const added = after.files.filter(file => !old.has(file.path) && readable(file.path));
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
    if (previous && previous.hash !== file.hash && readable(file.path)) changes.push(make('modified', previous, file));
  }
  const stagedBefore = distinctStagedManifest(before.files, before.staged), stagedAfter = distinctStagedManifest(after.files, after.staged);
  const existing = new Set(changes.flatMap(file => [file.path, file.previous_path]));
  for (const path of changedManifestPaths(stagedBefore, stagedAfter).filter(readable)) {
    diagnostics.push(`${path} 的暂存内容与工作区不同，需确认采用的版本`);
    if (existing.has(path)) continue;
    const previous = before.staged?.find(item => item.path === path);
    const next = after.staged?.find(item => item.path === path);
    const oldFile = previous ? previous.file : old.get(path);
    const newFile = next ? next.file : current.get(path);
    if (oldFile || newFile) {
      changes.push(make(oldFile && newFile ? 'modified' : oldFile ? 'deleted' : 'added', oldFile, newFile));
    }
  }
  for (const change of changes) {
    if (change.precision === 'file') diagnostics.push(`${change.path} 缺少可恢复的正文或存在未覆盖区间，只能进行文件级影响分析`);
    if (change.kind === 'deleted') diagnostics.push(`${change.path} 已离开输入范围，不能直接判定业务功能下线`);
  }
  return { source_id: before.source_id, from: before.snapshot_id, to: after.snapshot_id,
    changes: changes.sort((a, b) => a.path.localeCompare(b.path)), diagnostics, ...(unknown.length ? { unknown_paths: unknown } : {}) };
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
  return { status: diff.changes.length || diff.unknown_paths?.length ? 'needs_agent' : 'completed', candidates: [...candidates.values()].sort((a, b) => a.id.localeCompare(b.id)),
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
  root = await canonicalPath(root);
  const baseline = await readRun(root, options.fromRun);
  const before = baseline.sources ?? [baseline.source];
  if (before.length > 1 && options.source) throw new Error('多来源比较请保留完整来源集合，使用 --to-run 指定新任务');
  if (before.some(source => source.capture_mode === 'git_object') && !options.toRun && !options.source) throw new Error('远程任务固定到明确提交，新目标请先创建任务并使用 --to-run 比较');
  const next = options.toRun ? await readRun(root, options.toRun) : undefined;
  let targets = next?.sources;
  if (!targets) {
    const [currentPackage, settings] = await Promise.all([documentationDirectory(root), sourceSettings(root)]);
    targets = await Promise.all(before.map(source => {
      const path = options.source ? resolve(root, options.source) : source.root;
      return captureLocalSource(path, source.source_id, source.rules_version === '3'
        ? { excludeDirectories: [currentPackage, ...knowledgeRevisionDirectories(root)],
          includeDirectories: settings.find(item => item.path === path)?.includeDirectories }
        : source.scan_rules ? { scanRules: source.scan_rules } : { excludeDirectories: [baseline.task.known_package] });
    }));
  }
  if (targets.length !== before.length || before.some(source => !targets.some(target => target.source_id === source.source_id))) throw new Error('来源集合发生变化，请先确认范围后创建完整任务，不能静默省略来源');
  const reports = [];
  for (const source of before) reports.push(await createSnapshotImpact(root, source, targets.find(target => target.source_id === source.source_id)!, options.packageDirectory));
  if (reports.length === 1) return reports[0];
  const candidates = new Map<string, ImpactCandidate>();
  for (const report of reports) for (const item of report.candidates) {
    const previous = candidates.get(item.id);
    candidates.set(item.id, previous ? { ...item, reasons: [...new Set([...previous.reasons, ...item.reasons])], changed_paths: [...new Set([...previous.changed_paths, ...item.changed_paths])] } : item);
  }
  return { ...reports[0], status: reports.some(report => report.status !== 'completed') ? 'needs_agent' : 'completed',
    source_vector: { before: before.map(sourceVersion), after: targets.map(sourceVersion) },
    candidates: [...candidates.values()], unmapped_changes: reports.flatMap(report => report.unmapped_changes.map(change => ({ ...change, source_id: report.diff.source_id }))),
    source_impacts: reports, diagnostics: [...new Set(reports.flatMap(report => report.diagnostics))], message: '已分别比较全部来源，完整差异和持久记录位于 source_impacts，diff 仅为主来源兼容字段。' };
}

export async function createSnapshotImpact(root: string, before: LocalSnapshot, target: LocalSnapshot, selectedPackage?: string, comparison?: unknown, prBase?: LocalSnapshot) {
  const diff = compareSnapshots(before, target);
  let entities = new Map<string, EntityRecord>();
  const projectRoot = await realpath(root);
  const packageDirectory = selectedPackage ? await canonicalProjectPath(projectRoot, selectedPackage) : await documentationDirectory(projectRoot);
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
  const source_vector = { before: [sourceVersion(before)], after: [sourceVersion(target)], ...(prBase ? { pr_base: sourceVersion(prBase) } : {}) };
  const record = { schema_version: '1.0', impact_id, ...plan, diff,
    diagnostics: [...packageDiagnostics, ...plan.diagnostics], source_vector, source_before: before, source_after: target,
    ...(prBase ? { source_pr_base: prBase } : {}), comparison };
  const packagePath = relative(projectRoot, packageDirectory);
  if (packagePath === '..' || packagePath.startsWith('..' + sep) || isAbsolute(packagePath)) throw new Error('持久影响报告需要项目内的资料位置');
  const directory = await safeDirectory(root, [...packagePath.split(sep).filter(Boolean), 'provenance', 'impacts']);
  const output = join(directory, impact_id + '.json');
  const temporary = output + '.tmp';
  const store = await sourceContentStore(projectRoot);
  const stored = { ...record, source_before: await store.persist(before), source_after: await store.persist(target),
    ...(prBase ? { source_pr_base: await store.persist(prBase) } : {}) };
  await writeFile(temporary, JSON.stringify(stored, null, 2) + '\n', { flag: 'wx' });
  try { await rename(temporary, output); } finally { await rm(temporary, { force: true }); }
  return { ...record, output, message: plan.status === 'needs_agent' ? '已记录输入变化或读取缺口，仍需宿主复核。' : '固定快照的纳入文件没有变化。' };
}
