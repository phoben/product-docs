import { posix, relative, sep } from 'node:path';
import { inspectRun } from '../runs.ts';
import { knowledgeInstant, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import type { PublishedRevision } from '../knowledge/store.ts';
import { traceProjection } from './projection.ts';
import { sourceLocation } from './answer.ts';

type Collection = {
  kind: 'collection'; owner: { id: string }; scope_id: string; sources: Record<string, string>;
  valid_time: { from: string; to: string | null }; reason: string;
};
const unavailable = () => ({ status: 'blocked', code: 'IMPACT_BASELINE_UNAVAILABLE',
  message: '请指定与已采纳依据或集合登记同版的本地任务，核对来源后再查影响范围' });

export async function queryImpact(root: string, id: string, selected: PublishedRevision,
  records: ReadonlyMap<string, KnowledgeRecord>, walk: ReturnType<typeof traceProjection>['walk'], at: number) {
  const run = await inspectRun(root, id).catch(() => undefined);
  if (!run) return unavailable();
  const versions = new Map(run.sources.filter(source => source.capture_mode !== 'git_object')
    .map(source => [source.source_id, source.snapshot_id]));
  const evidence = [...records.values()].filter((item): item is Evidence => item.kind === 'evidence' &&
    versions.get(String(item.source_id)) === item.source_version);
  const collections = ((selected.raw.dependencies ?? []) as Collection[]).filter(item => item.kind === 'collection' &&
    records.has(item.owner.id) && knowledgeInstant(item.valid_time.from) <= at &&
    (item.valid_time.to === null || at < knowledgeInstant(item.valid_time.to)));
  const accepted = new Set(evidence.map(item => item.source_id));
  for (const item of collections) {
    for (const [source, version] of Object.entries(item.sources)) if (versions.get(source) === version) accepted.add(source);
  }
  if (!accepted.size) return unavailable();

  const drift = (run.source_drift ?? []).filter(item => accepted.has(item.source_id));
  const files = drift.flatMap(item => (item.coverage === 'source' ? ['.'] : item.changed_paths).flatMap(path => {
    const source = run.sources.find(source => source.source_id === item.source_id)!;
    const projectPath = posix.join(relative(root, source.root).split(sep).join('/'), path);
    const cited = evidence.filter(file => file.source_id === item.source_id && posix.normalize(file.path) === projectPath);
    // 已采纳的查询修订和正文由工具自己生成，显式作为依据登记时才纳入影响。
    if (!cited.length && (projectPath.startsWith('docs/knowledge/revisions/') || projectPath.startsWith('docs/knowledge/content/'))) return [];
    const possible = collections.filter(collection => Object.hasOwn(collection.sources, item.source_id) &&
      collection.sources[item.source_id] === versions.get(item.source_id));
    const affected = new Map<string, ReturnType<typeof walk>[number] | { id: string; name: string; revision: number; kind: string;
      relation: string; scope: string; reason: string }>();
    for (const file of cited) for (const target of walk(file.id, 'downstream')) affected.set(target.id, target);
    // 未引用过的文件也可能改变集合内容，登记所属范围并保留已知的下游链。
    for (const collection of possible) {
      const owner = records.get(collection.owner.id)!;
      if (!affected.has(owner.id)) affected.set(owner.id, { id: owner.id, name: owner.name, kind: owner.kind,
        revision: owner.revision, relation: 'collection', scope: collection.scope_id, reason: collection.reason });
      for (const target of walk(owner.id, 'downstream')) if (!affected.has(target.id)) affected.set(target.id, target);
    }
    return { source_id: item.source_id, source_version: versions.get(item.source_id), path,
      basis: cited.length ? 'direct' : possible.length ? 'collection_review' : 'unmapped',
      sources: cited.map(sourceLocation), affected: [...affected.values()] };
  }));
  return { status: files.length ? 'review_required' : 'current',
    ...(files.length ? { code: 'RECONCILE_REQUIRED' } : {}), baseline: id, files };
}
