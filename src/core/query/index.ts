import { type Claim, knowledgeInstant, object, type Domain, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import {
  inspectQueryRevision, queryRevisions, replayKnowledge, validateReplayRequest,
  type PublishedRevision, type ReplayRequest,
} from '../knowledge/store.ts';
import { openQueryIndex, replaceQueryIndex } from './sqlite.ts';
import { compareText, matchNames, matchProjection, normalizeQuery, projectKnowledge, traceProjection, type Match, type Projection } from './projection.ts';

type QueryRequest = {
  text?: string; domain?: string; kind?: string; locate?: boolean; overview?: boolean;
  revision?: number; time?: ReplayRequest;
};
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

function sourceLocation(record: Evidence) {
  const { id, revision, path, locator, source_id, source_version, sha256, method, collected_at, perspective } = record;
  return { id, revision, path, locator, source_id, source_version, sha256, method, collected_at, perspective,
    original: !record.derived_from?.length };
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
  return { records, fields: [], edges: projection.edges.filter(edge =>
    ids.has(edge.from) && ids.has(edge.to) && (!edge.valid_time || contains(edge.valid_time, valid))) };
}

async function searchSnapshots(root: string, request: QueryRequest, snapshots: PublishedRevision[],
  selected: PublishedRevision, index: QueryIndex | undefined, reason?: string) {
  const query = normalizeQuery(request.text ?? '');
  const pins = new Map(snapshots.map(snapshot => [snapshot.digest, snapshot]));
  const projections = new Map<string, Projection>();
  const matches = new Map<string, Match[]>();
  const indexStatus = index ? { status: 'ready' } : { status: 'degraded', source: 'published_knowledge', reason };
  const summary = { status: 'completed', project_id: selected.raw.project_id, ...readPin(selected), index: indexStatus };
  const relevant = request.time ? snapshots : [selected];
  for (const snapshot of relevant) {
    if (index) {
      const projection = index.projection(snapshot);
      matches.set(snapshot.digest, index.matches(snapshot, query));
      projections.set(snapshot.digest, projection);
    } else {
      const checked = await inspectQueryRevision(root, snapshot);
      if (checked.failure) return checked.failure;
      const projection = projectKnowledge(snapshot, checked.documents);
      matches.set(snapshot.digest, matchProjection(projection, query));
      projections.set(snapshot.digest, projection);
    }
  }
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
    return { ...summary, domains: (selected.raw.domains as Domain[]).map(({ namespace, version }) => ({ namespace, version })),
      counts: objectCounts, sources: [...sources].map(([id, versions]) => ({ id, versions: [...versions] })),
      scopes: selected.raw.scopes ?? [] };
  }
  const graphs = new Map([...projections].map(([key, projection]) => [key,
    traceProjection(request.time ? historicalProjection(projection, request.time) : projection)]));
  const makeHit = (snapshot: PublishedRevision, match: Match, record: KnowledgeRecord) => {
    const { records, walk } = graphs.get(snapshot.digest)!;
    const common = { ...readPin(snapshot), match: matchNames[match.rank], record };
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
      const replay = await replayKnowledge(root, id, request.time, snapshots);
      if ('answer' in replay && replay.answer === 'known') {
        const match = versions.get(String(replay.digest));
        if (match && matchesDomain(replay.record)) hits.push({ rank: match.rank,
          result: { ...makeHit(pins.get(String(replay.digest))!, match, replay.record), evidence_trace: replay.evidence_trace } });
      }
    }
    // 同名旧规则可能已在请求时点更正，未命中时不返回其他时点的名称或编号。
    if (!hits.length) return { ...summary, time: request.time, answer: 'unknown', ambiguous: false, results: [] };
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
  return { ...summary, ...(request.time ? { time: request.time, answer: 'known' } : {}),
    ambiguous: Boolean(query) && hits.filter(hit => hit.rank === best).length > 1, results: hits.map(hit => hit.result) };
}

export async function queryKnowledge(root: string, request: QueryRequest) {
  if (request.time) {
    const invalid = validateReplayRequest(request.text ?? 'project', request.time);
    if (invalid) return invalid;
  }
  const history = await queryRevisions(root, Boolean(request.time || request.revision));
  if (history.failure) {
    return request.time ? { ...history.failure, status: 'completed', answer: 'unknown', time: request.time, results: [] } : history.failure;
  }
  const { snapshots } = history;
  const selected = request.revision ? snapshots.find(snapshot => snapshot.raw.revision === request.revision) : snapshots.at(-1);
  if (!selected) return { status: 'blocked', code: 'REVISION_NOT_FOUND', revision: request.revision, message: '未找到指定的已采纳修订' };
  const index = await openQueryIndex(root, snapshots);
  if ('reason' in index) return searchSnapshots(root, request, snapshots, selected, undefined, index.reason);
  try {
    return await searchSnapshots(root, request, snapshots, selected, index);
  } catch {
    return searchSnapshots(root, request, snapshots, selected, undefined, 'unavailable');
  } finally {
    index.close();
  }
}
