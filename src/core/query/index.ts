import { type Claim, knowledgeInstant, object, type Domain, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import {
  inspectQueryRevision, queryRevisions, replayKnowledge, validateReplayRequest,
  type PublishedRevision, type ReplayRequest,
} from '../knowledge/store.ts';
import { openQueryIndex, replaceQueryIndex } from './sqlite.ts';
import { compareText, matchNames, matchProjection, normalizeQuery, projectKnowledge, traceProjection, type Match, type Projection } from './projection.ts';
import { accessView, authorizedProjection, authorizedTrace, type QueryHost, type QueryPurpose } from './access.ts';
import { compactHit, describeClaims, sourceLocation } from './answer.ts';
import { cursorBinding, paginate, validateBudget } from './budget.ts';

export type QueryRequest = {
  text?: string; domain?: string; kind?: string; locate?: boolean; overview?: boolean;
  revision?: number; time?: ReplayRequest;
  purpose?: QueryPurpose; role?: string;
  maxTokens?: number; cursor?: string;
};
export type { QueryHost } from './access.ts';
type QueryIndex = Exclude<Awaited<ReturnType<typeof openQueryIndex>>, { reason: string }>;

function readPin(snapshot: PublishedRevision) {
  return { revision: snapshot.raw.revision, digest: snapshot.digest, location: snapshot.location };
}

export async function rebuildQueryIndex(root: string) {
  const history = await queryRevisions(root, true);
  if (history.failure) return history.failure;
  const generations = [];
  for (const snapshot of history.snapshots) {
    const checked = await inspectQueryRevision(root, snapshot);
    if (checked.failure) return checked.failure;
    generations.push({ snapshot, projection: projectKnowledge(snapshot, checked.documents) });
  }
  const path = await replaceQueryIndex(root, generations);
  return { status: 'completed', ...readPin(history.snapshots.at(-1)!), index: { status: 'ready', path },
    revisions: generations.length, objects: generations.at(-1)!.projection.records.length };
}

function domainOf(record: KnowledgeRecord) {
  if (typeof record.domain === 'string') return record.domain;
  if (record.kind === 'claim') return (record as Claim).predicate.split(':')[0];
}

function historicalProjection(projection: Projection, time: ReplayRequest): Projection {
  const known = knowledgeInstant(time.known_at);
  const valid = knowledgeInstant(time.valid_at);
  const contains = (interval: unknown, at: number) => object(interval) && typeof interval.from === 'string' &&
    knowledgeInstant(interval.from) <= at && (interval.to === null || typeof interval.to === 'string' && at < knowledgeInstant(interval.to));
  const records = projection.records.filter(record => {
    if (record.kind === 'claim') return contains(record.record_time, known) && contains(record.valid_time, valid);
    if (record.kind === 'evidence') return knowledgeInstant((record as Evidence).collected_at) <= known;
    if (record.kind === 'operation_event') return knowledgeInstant(record.occurred_at as string) <= valid &&
      knowledgeInstant(record.occurred_at as string) <= known;
    return true;
  });
  const ids = new Set(records.map(record => record.id));
  return { records, fields: projection.fields.filter(field => ids.has(field.id)), edges: projection.edges.filter(edge =>
    ids.has(edge.from) && ids.has(edge.to) && (!edge.valid_time || contains(edge.valid_time, valid))) };
}

async function searchSnapshots(root: string, request: QueryRequest, snapshots: PublishedRevision[],
  selected: PublishedRevision, access: { host?: QueryHost; view?: ReadonlySet<string>; now: number },
  index: QueryIndex | undefined, reason?: string) {
  const { view, host, now } = access;
  const query = normalizeQuery(request.text ?? '');
  const pins = new Map(snapshots.map(snapshot => [snapshot.digest, snapshot]));
  const pin = (snapshot: PublishedRevision) => view ? { revision: snapshot.raw.revision } : readPin(snapshot);
  const projections = new Map<string, Projection>();
  const matches = new Map<string, Match[]>();
  const indexStatus = index ? { status: 'ready' } : { status: 'degraded', source: 'published_knowledge', ...(!view ? { reason } : {}) };
  const summary = { status: 'completed', project_id: selected.raw.project_id, ...pin(selected), index: indexStatus };
  const relevant = request.time ? snapshots : [selected];
  for (const snapshot of relevant) {
    let projection;
    if (index) projection = index.projection(snapshot, Boolean(view || request.time));
    else {
      const checked = await inspectQueryRevision(root, snapshot);
      if (checked.failure) return view ? unavailable() : checked.failure;
      projection = projectKnowledge(snapshot, checked.documents);
    }
    if (request.time) projection = historicalProjection(projection, request.time);
    if (view) projection = authorizedProjection(projection, view, request.purpose ?? 'development');
    matches.set(snapshot.digest, index && !view && !request.time ? index.matches(snapshot, query) : matchProjection(projection, query));
    projections.set(snapshot.digest, projection);
  }
  const budgeted = request.maxTokens !== undefined || request.cursor !== undefined;
  const seal = budgeted ? await cursorBinding(root, { ...request, text: query }, host, view,
    snapshots.map(snapshot => snapshot.digest), projections.get(selected.digest)!.records, now) : undefined;
  if (request.overview) {
    const { records } = projections.get(selected.digest)!;
    const objectCounts: Record<string, number> = {};
    const sources = new Map<string, Set<string>>();
    for (const record of records) {
      objectCounts[record.kind] = (objectCounts[record.kind] ?? 0) + 1;
      if (record.kind !== 'evidence') continue;
      const { source_id, source_version } = record as Evidence;
      const versions = sources.get(source_id) ?? new Set<string>();
      versions.add(source_version);
      sources.set(source_id, versions);
    }
    const readableDomains = new Set(records.map(domainOf));
    const domains = (selected.raw.domains as Domain[]).filter(item => !view || readableDomains.has(item.namespace))
      .map(({ namespace, version }) => ({ namespace, version }));
    const sourceList = [...sources].map(([id, versions]) => ({ id, versions: [...versions] }));
    const scopes = view ? [] : selected.raw.scopes ?? [];
    if (!seal) return { ...summary, domains, counts: objectCounts, sources: sourceList, scopes };
    const entries = [...domains.map(domain => ({ domain })), ...sourceList.map(source => ({ source })),
      ...Object.entries(objectCounts).map(([kind, count]) => ({ kind, count })), ...(scopes as unknown[]).map(scope => ({ scope }))];
    return paginate<unknown>(summary, entries, hit => hit, request.maxTokens, request.cursor, seal);
  }
  const at = request.time ? knowledgeInstant(request.time.valid_at) : now;
  const graphs = new Map([...projections].map(([key, projection]) => {
    const graph = traceProjection(projection);
    return [key, { ...graph, details: view || budgeted || request.purpose ? describeClaims(graph.records, at) : undefined }];
  }));
  const makeHit = (snapshot: PublishedRevision, match: Match, record: KnowledgeRecord) => {
    const { records, walk, details } = graphs.get(snapshot.digest)!;
    const common = { ...pin(snapshot), match: matchNames[match.rank], record, ...details?.(record) };
    if (!request.locate) return common;
    const upstream = walk(record.id, 'upstream'), downstream = walk(record.id, 'downstream');
    const ids = new Set([record.id, ...upstream.map(item => item.id), ...downstream.map(item => item.id)]);
    const sources = [...ids].flatMap(id => {
      const item = records.get(id)!;
      return item.kind === 'evidence' ? [sourceLocation(item as Evidence)] : [];
    });
    return { ...common, upstream, downstream, sources };
  };
  const hits = [];
  const matchesDomain = (record: KnowledgeRecord) => !request.domain || domainOf(record) === request.domain;
  if (request.time) {
    const candidates = new Map<string, Map<string, Match>>();
    for (const [key, entries] of matches) {
      for (const match of entries) {
        if (graphs.get(key)?.records.get(match.id)?.kind !== 'claim') continue;
        const versions = candidates.get(match.id) ?? new Map<string, Match>();
        versions.set(key, match);
        candidates.set(match.id, versions);
      }
    }
    for (const [id, versions] of candidates) {
      const replay = await replayKnowledge(root, id, request.time, { snapshots, projectTrace: view ? (snapshot, trace) => {
        const visible = graphs.get(snapshot.digest)?.records;
        return visible?.has(id) ? authorizedTrace(trace, visible) : undefined;
      } : undefined });
      if ('answer' in replay && replay.answer === 'known') {
        const key = String(replay.digest);
        const match = versions.get(key);
        const record = view ? graphs.get(key)?.records.get(id) : replay.record;
        if (match && record && matchesDomain(record)) hits.push({ rank: match.rank,
          result: { ...makeHit(pins.get(key)!, match, record),
            evidence_trace: replay.evidence_trace } });
      }
    }
    // 同名旧规则可能已在请求时点更正，未命中时不返回其他时点的名称或编号。
  } else {
    const graph = graphs.get(selected.digest)!;
    for (const match of matches.get(selected.digest)!) {
      const record = graph.records.get(match.id);
      if (!record || request.kind && record.kind !== request.kind || !matchesDomain(record)) continue;
      hits.push({ rank: match.rank, result: makeHit(selected, match, record) });
    }
  }
  hits.sort((a, b) => a.rank - b.rank || compareText(a.result.record.id, b.result.record.id));
  const best = hits[0]?.rank;
  const outcome = { ...summary, ...(request.time ? { time: request.time, answer: hits.length ? 'known' : 'unknown' } : {}),
    ambiguous: Boolean(query) && hits.filter(hit => hit.rank === best).length > 1 };
  const results = hits.map(hit => hit.result);
  return seal ? paginate(outcome, results, compactHit, request.maxTokens, request.cursor, seal)
    : { ...outcome, total: results.length, results };
}

const unavailable = () => ({ status: 'blocked', code: 'QUERY_UNAVAILABLE', message: '无法读取已采纳知识，请核对项目版本后重试' });

export function queryKnowledge(root: string, request: QueryRequest, host: QueryHost) {
  if (!host) return Promise.resolve(unavailable());
  return executeQuery(root, request, host).catch(unavailable);
}

// 本地维护命令沿用操作系统文件访问权限。面向受限调用者的宿主使用 queryKnowledge。
export function queryLocalKnowledge(root: string, request: QueryRequest) {
  return executeQuery(root, request);
}

async function executeQuery(root: string, request: QueryRequest, host?: QueryHost) {
  if (request.purpose !== undefined && request.purpose !== 'development' && request.purpose !== 'delivery') {
    return { status: 'blocked', code: 'INVALID_QUERY_PURPOSE', message: '查询用途须为 development 或 delivery' };
  }
  const invalidBudget = validateBudget(request, host);
  if (invalidBudget) return invalidBudget;
  if (request.revision !== undefined && (!Number.isSafeInteger(request.revision) || request.revision < 1 || request.time) ||
      request.overview && request.time) {
    return { status: 'blocked', code: 'INVALID_QUERY_VERSION', message: '请指定一个固定修订或一对历史时点' };
  }
  const access = { host, view: accessView(host, request.purpose ?? 'development', request.role),
    now: (host?.now?.() ?? new Date()).getTime() };
  const { view } = access;
  if (request.time) {
    const invalid = validateReplayRequest(view ? 'project' : request.text ?? 'project', request.time);
    if (invalid) return invalid;
  }
  const history = await queryRevisions(root, Boolean(request.time || request.revision));
  if (history.failure) {
    if (view) return unavailable();
    return request.time ? { ...history.failure, status: 'completed', answer: 'unknown', time: request.time, results: [] } : history.failure;
  }
  const { snapshots } = history;
  const selected = request.revision ? snapshots.find(snapshot => snapshot.raw.revision === request.revision) : snapshots.at(-1);
  if (!selected) return view ? unavailable() : { status: 'blocked', code: 'REVISION_NOT_FOUND', revision: request.revision, message: '未找到指定的已采纳修订' };
  const index = await openQueryIndex(root, snapshots);
  if ('reason' in index) return searchSnapshots(root, request, snapshots, selected, access, undefined, index.reason);
  try {
    return await searchSnapshots(root, request, snapshots, selected, access, index);
  } catch {
    return searchSnapshots(root, request, snapshots, selected, access, undefined, 'unavailable');
  } finally {
    index.close();
  }
}
