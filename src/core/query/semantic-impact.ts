import { digest, knowledgeInstant, object, type Claim, type Domain, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { PublishedRevision } from '../knowledge/store.ts';
import { projectKnowledge, traceProjection } from './projection.ts';
import type { Workflow } from '../../schema/workflow.ts';

type Interval = { from: string; to: string | null };
type Collection = { kind: 'collection'; owner: { id: string }; scope_id: string; object_kind: string;
  conditions: Record<string, unknown>; sources: Record<string, string>; results: { id: string }[];
  valid_time: Interval; reason: string };
type Cause = { kind: string; changed: string; reason: string; side: 'before' | 'after';
  scope?: string; intersection?: Record<string, unknown>; expanded?: true };
type Graph = ReturnType<typeof traceProjection>;
type ImpactCause = Cause & { affected: ReturnType<typeof impactPath> };
type Model = { kind: 'model'; owner: { id: string }; target: { namespace: string; version: string; definition: string; digest: string };
  valid_time: Interval; reason: string };
type Direct = { kind: 'direct'; owner: { id: string }; target: { id: string }; valid_time: Interval; reason: string };
type Dependency = Collection | Model | Direct;
const dependenciesOf = (snapshot: PublishedRevision) => (snapshot.raw.dependencies ?? []) as Dependency[];

export function impactPath(graph: Graph, changed: string, start: string) {
  const root = graph.records.get(start);
  if (!root) return [];
  const first = changed === start ? [start] : [changed, start];
  const paths = new Map([[start, first]]);
  return [{ id: start, kind: root.kind, name: root.name, path: first },
    ...graph.walk(start, 'downstream').map(({ id, kind, name, via, relation }) => {
      const path = [...paths.get(via)!, id];
      paths.set(id, path);
      return { id, kind, name, path, relation };
    })];
}

export const activeAt = (interval: Interval, at: number) =>
  knowledgeInstant(interval.from) <= at && (interval.to === null || at < knowledgeInstant(interval.to));

function semanticGraph(snapshot: PublishedRevision) {
  const projection = projectKnowledge(snapshot, []);
  const workflows = projection.records.filter((record): record is Workflow => record.kind === 'workflow');
  const grants = projection.records.filter(record => record.kind === 'authorization');
  for (const grant of grants) for (const workflow of workflows) {
    if (workflow.transitions.some(step => step.role_id === grant.role_id && (grant.action_ids as string[]).includes(step.action_id))) {
      projection.edges.push({ from: workflow.id, to: grant.id, relation: 'authorization' });
    }
  }
  return traceProjection(projection);
}

export function timeImpact(snapshot: PublishedRevision, baseline: number, at: number, includeDependencies = false) {
  const graph = semanticGraph(snapshot);
  let next = Infinity;
  const crossed = (boundary: number) => {
    if (boundary > at) next = Math.min(next, boundary);
    return Math.min(baseline, at) < boundary && boundary <= Math.max(baseline, at);
  };
  const causes = [];
  const collections = dependenciesOf(snapshot).filter(item => item.kind === 'collection');
  for (const record of graph.records.values()) {
    if (record.kind !== 'authorization' && record.kind !== 'claim') continue;
    if (!object(record.valid_time) || typeof record.valid_time.from !== 'string') continue;
    const interval = record.valid_time as Interval;
    const affected = impactPath(graph, record.id, record.id);
    const scopes = collections.filter(item => item.object_kind === record.kind &&
      (activeAt(item.valid_time, at) || activeAt(item.valid_time, baseline)))
      .flatMap(item => {
        const overlap = intersection(item.conditions, record);
        if (!overlap && !item.results.some(member => member.id === record.id)) return [];
        return [{ scope: item.scope_id, reason: item.reason, ...(overlap ?? { expanded: true }),
          affected: impactPath(graph, record.id, item.owner.id) }];
      });
    for (const [edge, time] of [['start', interval.from], ['end', interval.to]] as const) {
      if (time === null || !crossed(knowledgeInstant(time))) continue;
      const ended = edge === 'end' && at >= knowledgeInstant(time);
      causes.push({ kind: record.kind === 'authorization' && ended ? 'authorization_expired' : 'validity_boundary',
        changed: record.id, boundary: time, reason: ended ? '有效期截止，须复核依赖旧结论的范围' : '查询时点跨过有效期边界',
        affected, scopes });
    }
  }
  if (includeDependencies) for (const dependency of dependenciesOf(snapshot)) {
    for (const boundary of [dependency.valid_time.from, dependency.valid_time.to]) {
      if (boundary === null || !crossed(knowledgeInstant(boundary))) continue;
      causes.push({ kind: 'dependency_validity_boundary', changed: dependency.owner.id, boundary,
        reason: '依赖的适用时点已变化，须重新核对所属范围', affected: impactPath(graph, dependency.owner.id, dependency.owner.id), scopes: [] });
    }
  }
  return { causes, next_check_at: Number.isFinite(next) ? new Date(next).toISOString() : null };
}

function qualifier(value: unknown) {
  if (typeof value === 'string' && value) return [value];
  if (Array.isArray(value) && value.length && value.every(item => typeof item === 'string' && item)) return value as string[];
  if (object(value) && (value.mode === 'any' || value.mode === 'not_applicable')) return value.mode;
}

function intersection(wanted: Record<string, unknown>, record: KnowledgeRecord) {
  const filters = { ...record, ...(object(record.conditions) ? record.conditions : {}) };
  const common: Record<string, unknown> = Object.create(null);
  let unknown = false;
  for (const [dimension, value] of Object.entries(wanted)) {
    const left = qualifier(value), right = qualifier(Object.hasOwn(filters, dimension) ? filters[dimension] : undefined);
    if (left === undefined || right === undefined) {
      unknown = true;
      continue;
    }
    if (left === 'not_applicable' || right === 'not_applicable') {
      if (left !== right) return;
      common[dimension] = { mode: 'not_applicable' };
    } else if (left === 'any' && right === 'any') common[dimension] = { mode: 'any' };
    else {
      const values = left === 'any' ? right : right === 'any' ? left : left.filter(item => right.includes(item));
      if (!values.length) return;
      common[dimension] = [...new Set(values)].sort();
    }
  }
  // 集合未限制的维度仍保留变更对象本身的限制，避免把局部例外扩成整个集合。
  if (object(record.conditions)) for (const [dimension, value] of Object.entries(record.conditions)) {
    if (Object.hasOwn(wanted, dimension)) continue;
    const match = qualifier(value);
    if (Array.isArray(match)) common[dimension] = [...new Set(match)].sort();
    else if (match === 'not_applicable') common[dimension] = { mode: match };
  }
  return { intersection: common, ...(unknown ? { expanded: true as const } : {}) };
}

function collectionMatch(collection: Collection, record: KnowledgeRecord, graph: Graph) {
  if (collection.object_kind !== record.kind) return;
  const present = collection.results.some(item => item.id === record.id);
  const overlap = intersection(collection.conditions, record);
  if (!overlap) return present ? { expanded: true as const } : undefined;
  if (object(record.valid_time) && typeof record.valid_time.from === 'string') {
    const validity = record.valid_time as Interval;
    if (knowledgeInstant(validity.from) >= (collection.valid_time.to === null ? Infinity : knowledgeInstant(collection.valid_time.to)) ||
        knowledgeInstant(collection.valid_time.from) >= (validity.to === null ? Infinity : knowledgeInstant(validity.to))) return;
  }
  const evidence = record.kind === 'claim' ? (record as Claim).evidence_ids.map(id => graph.records.get(id))
    : record.kind === 'evidence' ? [record] : [];
  const origins = evidence.flatMap(item => item?.kind === 'evidence' && typeof item.source_id === 'string' ? [item.source_id] : []);
  if (origins.length && !origins.some(source => Object.hasOwn(collection.sources, source))) {
    return present ? { ...overlap, expanded: true as const } : undefined;
  }
  return origins.length || present ? overlap : { ...overlap, expanded: true as const };
}

function collectSide(snapshot: PublishedRevision, changes: Set<string>, side: Cause['side']) {
  const graph = semanticGraph(snapshot);
  const collections = dependenciesOf(snapshot).filter(item => item.kind === 'collection');
  const causes: ImpactCause[] = [];
  const add = (cause: Cause, start: string) => {
    const affected = impactPath(graph, cause.changed, start);
    if (affected.length) causes.push({ ...cause, affected });
  };
  for (const id of changes) {
    const record = graph.records.get(id);
    if (!record) continue;
    const kind = record.kind === 'term' || record.kind === 'authorization' ? record.kind : 'direct';
    if (kind !== 'direct' || graph.walk(id, 'downstream').length) {
      add({ kind, changed: id, side, reason: '对象内容或生命周期变化，沿已登记关系复核' }, id);
    }
    for (const collection of collections) {
      const overlap = collectionMatch(collection, record, graph);
      if (!overlap) continue;
      add({ kind: 'collection', changed: id, side, scope: collection.scope_id, reason: collection.reason,
        ...overlap }, collection.owner.id);
    }
  }
  return { graph, causes, add };
}

function declarationPins(snapshot: PublishedRevision) {
  return new Map(dependenciesOf(snapshot).map(dep => {
    const detail = dep.kind === 'collection' ? [dep.scope_id, dep.object_kind, dep.conditions, Object.keys(dep.sources).sort()]
      : dep.kind === 'direct' ? dep.target.id : dep.target;
    return [digest([dep.kind, dep.owner.id, dep.valid_time, detail]), dep];
  }));
}

export function compareKnowledgeImpact(before: PublishedRevision, after: PublishedRevision) {
  const versions = [before, after].map(snapshot => new Map((snapshot.raw.records as KnowledgeRecord[])
    .map(record => [record.id, digest(record)])));
  const ids = new Set([...versions[0].keys(), ...versions[1].keys()]);
  const changes = new Set([...ids].filter(id => versions[0].get(id) !== versions[1].get(id)));
  const old = collectSide(before, changes, 'before'), next = collectSide(after, changes, 'after');
  const domainPins = [before, after].map(snapshot => new Map((snapshot.raw.domains as Domain[])
    .map(domain => [domain.namespace, digest(domain)])));
  const models = new Set([...domainPins[0].keys(), ...domainPins[1].keys()].filter(namespace =>
    domainPins[0].get(namespace) !== domainPins[1].get(namespace)));
  const prior = declarationPins(before), current = declarationPins(after);
  for (const { side, graph, add, declarations, other } of [
    { side: 'before' as const, declarations: prior, other: current, ...old },
    { side: 'after' as const, declarations: current, other: prior, ...next },
  ]) {
    for (const [key, dep] of declarations) {
      const match = other.get(key);
      if (dep.kind === 'collection') {
        const otherMembers = new Set(match?.kind === 'collection' ? match.results.map(item => item.id) : []);
        if (!match || dep.results.some(item => !otherMembers.has(item.id) && !changes.has(item.id))) {
          add({ kind: 'collection_declaration', side, changed: dep.scope_id, scope: dep.scope_id,
            intersection: dep.conditions, reason: '集合登记范围或成员清单变化：' + dep.reason }, dep.owner.id);
        }
      } else if (!match && (dep.kind === 'direct' || !models.has(dep.target.namespace))) {
        const target = dep.kind === 'direct' ? dep.target.id : dep.target.definition;
        add({ kind: dep.kind, side, changed: target, reason: '依赖登记变化：' + dep.reason }, dep.owner.id);
      }
    }
    for (const record of graph.records.values()) {
      const reason = '领域模型版本或定义变化，复核旧含义所支持的结论';
      if (record.kind === 'model' && typeof record.domain === 'string' && models.has(record.domain)) {
        add({ kind: 'model', side, changed: record.name, reason }, record.id);
      }
      if (record.kind === 'claim' && Object.keys((record as Claim).model_versions).some(namespace => models.has(namespace))) {
        add({ kind: 'model', side, changed: (record as Claim).predicate, reason }, record.id);
      }
    }
  }
  const causes = [...old.causes, ...next.causes];
  return { status: causes.length ? 'review_required' : 'current',
    baseline: { revision: before.raw.revision, digest: before.digest },
    candidate: { revision: after.raw.revision, digest: after.digest }, causes };
}
