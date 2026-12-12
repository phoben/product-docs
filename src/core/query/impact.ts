import { posix, relative, sep } from 'node:path';
import { inspectRun } from '../runs.ts';
import { digest, knowledgeInstant, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import { queryRevisions, type PublishedRevision } from '../knowledge/store.ts';
import { projectKnowledge, traceProjection } from './projection.ts';
import { sourceLocation } from './answer.ts';
import { qualityCheckPin } from '../knowledge/quality.ts';
import { activeAt, compareKnowledgeImpact, impactPath, timeImpact } from './semantic-impact.ts';
import { readOptional, writeJsonOnce } from '../knowledge/transaction.ts';
import { artifactImpact } from '../artifacts/references.ts';

type Collection = {
  kind: 'collection'; owner: { id: string }; scope_id: string; sources: Record<string, string>;
  valid_time: { from: string; to: string | null }; reason: string;
};
const unavailable = () => ({ status: 'blocked', code: 'IMPACT_BASELINE_UNAVAILABLE',
  message: '请指定与已采纳依据或集合登记同版的本地任务，核对来源后再查影响范围' });

export async function queryImpact(root: string, id: string, selected: PublishedRevision,
  graph: ReturnType<typeof traceProjection>, at: number) {
  const run = await inspectRun(root, id).catch(() => undefined);
  if (!run) return unavailable();
  const versions = new Map(run.sources.filter(source => source.capture_mode !== 'git_object')
    .map(source => [source.source_id, source.snapshot_id]));
  const baseline = run.impact_baseline;
  const knowledgeBaseline = baseline?.knowledge;
  const previous = !knowledgeBaseline || knowledgeBaseline.digest === selected.digest ? undefined
    : (await queryRevisions(root, true)).snapshots?.find(snapshot =>
      snapshot.raw.revision === knowledgeBaseline.revision && snapshot.digest === knowledgeBaseline.digest);
  if (knowledgeBaseline && knowledgeBaseline.digest !== selected.digest && !previous) return unavailable();
  const inputs = [{ snapshot: selected, graph }];
  const start = baseline ? knowledgeInstant(baseline.checked_at) : at;
  if (previous) {
    const projection = projectKnowledge(previous, []);
    inputs.unshift({ snapshot: previous, graph: traceProjection({ ...projection, edges: projection.edges.filter(edge =>
      !edge.valid_time || activeAt(edge.valid_time, start)) }) });
  }
  const sides = inputs.map(({ snapshot, graph: side }, index) => ({
    graph: side,
    evidence: [...side.records.values()].filter((item): item is Evidence => item.kind === 'evidence' &&
      versions.get(String(item.source_id)) === item.source_version),
    collections: ((snapshot.raw.dependencies ?? []) as Collection[]).filter(item => item.kind === 'collection' &&
      side.records.has(item.owner.id) && activeAt(item.valid_time, previous && index === 0 ? start : at)),
  }));
  const tiedToSources = sides.some(side => side.evidence.length || side.collections.some(collection =>
    Object.entries(collection.sources).some(([source, version]) => versions.get(source) === version)));
  if (!knowledgeBaseline && !tiedToSources) return unavailable();
  const clock = timeImpact(selected, baseline ? knowledgeInstant(baseline.checked_at) : NaN, at);
  const checkSet = await qualityCheckPin(root).catch(() => null);
  const oldCheckSet = baseline?.check_set ?? null;
  const semantic: unknown[] = [...clock.causes, ...(previous ? compareKnowledgeImpact(previous, selected).causes : [])];
  if (!checkSet || !oldCheckSet || checkSet.digest !== oldCheckSet.digest) {
    const owners = new Set([...sides.at(-1)!.collections.map(item => item.owner.id), ...[...graph.records.values()]
      .filter(item => item.kind === 'claim' || item.kind === 'workflow').map(item => item.id)]);
    semantic.push({ kind: 'check_set', reason: oldCheckSet && checkSet ? '检查集定义已变更' : '检查集基线或现行版本不可确认',
      before: oldCheckSet, after: checkSet,
      affected: [...owners].flatMap(owner => impactPath(graph, 'check_set', owner)) });
  }

  const drift = run.source_drift ?? [];
  const files = drift.flatMap(item => (item.coverage === 'source' ? ['.'] : item.changed_paths).flatMap(path => {
    const source = run.sources.find(source => source.source_id === item.source_id)!;
    const projectPath = posix.join(relative(root, source.root).split(sep).join('/'), path);
    const candidates = sides.map(side => ({
      graph: side.graph,
      cited: side.evidence.filter(file => file.source_id === item.source_id &&
        (item.coverage === 'source' || posix.normalize(file.path) === projectPath)),
      possible: side.collections.filter(collection => Object.hasOwn(collection.sources, item.source_id) &&
        collection.sources[item.source_id] === versions.get(item.source_id)),
    }));
    const cited = [...new Map(candidates.flatMap(side => side.cited).map(file => [file.id, file])).values()];
    // 已采纳的查询修订和正文由工具自己生成，显式作为依据登记时才纳入影响。
    if (!cited.length && (projectPath.startsWith('docs/knowledge/revisions/') || projectPath.startsWith('docs/knowledge/content/'))) return [];
    const affected = new Map<string, (ReturnType<typeof graph.walk>[number] | { id: string; name: string; revision: number; kind: string;
      relation: string; scope: string; reason: string }) & { path: string[] }>();
    for (const side of candidates) for (const file of side.cited) {
      const paths = new Map(impactPath(side.graph, file.id, file.id).map(target => [target.id, target.path]));
      for (const target of side.graph.walk(file.id, 'downstream')) affected.set(target.id, { ...target, path: paths.get(target.id)! });
    }
    // 未引用过的文件也可能改变集合内容，登记所属范围并保留已知的下游链。
    for (const side of candidates) for (const collection of side.possible) {
      const owner = side.graph.records.get(collection.owner.id)!;
      if (!affected.has(owner.id)) affected.set(owner.id, { id: owner.id, name: owner.name, kind: owner.kind,
        revision: owner.revision, relation: 'collection', scope: collection.scope_id, reason: collection.reason, path: [path, owner.id] });
      const paths = new Map(impactPath(side.graph, path, owner.id).map(target => [target.id, target.path]));
      for (const target of side.graph.walk(owner.id, 'downstream')) if (!affected.has(target.id)) {
        affected.set(target.id, { ...target, path: paths.get(target.id)! });
      }
    }
    const possible = candidates.some(side => side.possible.length);
    const unmapped = !cited.length && (!possible || item.coverage === 'source' ||
      !source.files.some(file => file.path === path));
    return { source_id: item.source_id, source_version: versions.get(item.source_id), path, unmapped,
      basis: cited.length ? 'direct' : possible ? 'collection_review' : 'unmapped',
      sources: cited.map(sourceLocation), affected: [...affected.values()] };
  }));
  const investigation_todos = await Promise.all(files.filter(file => file.unmapped).map(async file => {
    const body = { baseline: id, source_id: file.source_id, source_version: file.source_version, path: file.path,
      status: 'pending', reason: '缺少入口映射，请固定新旧来源并核对业务范围' } as const;
    const idempotencyKey = digest(body);
    const location = '.product-docs/investigation/impact/' + idempotencyKey + '.json';
    try {
      if (!await writeJsonOnce(root, location, body) && digest(JSON.parse((await readOptional(root, location))!)) !== idempotencyKey) {
        throw new Error('调查待办与固定摘要不符');
      }
      return { ...body, id: idempotencyKey, location };
    } catch {
      return { ...body, id: idempotencyKey, code: 'INVESTIGATION_TODO_UNSAVED' };
    }
  }));
  if (!baseline && clock.next_check_at !== null) semantic.push({ kind: 'time_baseline_unavailable', reason: '旧任务未登记复查时点' });
  const artifacts = await artifactImpact(root, selected).catch(() => ({ status: 'blocked', code: 'ARTIFACT_REVIEW_UNAVAILABLE' }));
  const reminders = artifacts && 'reminders' in artifacts ? artifacts.reminders : undefined;
  const needsReview = files.length || semantic.length || artifacts?.status === 'blocked' || reminders?.length;
  return { status: needsReview ? 'review_required' : 'current',
    ...(needsReview ? { code: 'RECONCILE_REQUIRED' } : {}), baseline: id,
    ...(knowledgeBaseline ? { knowledge_baseline: knowledgeBaseline } : {}), files, semantic, investigation_todos,
    ...(reminders ? { artifact_reminders: reminders } : { artifact_review: artifacts }),
    checked_at: new Date(at).toISOString(), next_check_at: clock.next_check_at };
}
