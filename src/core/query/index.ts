import { type Claim, knowledgeInstant, object, parseWorkflowTrace, type Domain, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import { WorkflowModel, type Workflow, type TraceRequest } from '../../schema/workflow.ts';
import { traceOperation } from '../knowledge/trace.ts';
import { conditionMatch } from '../knowledge/relation-expansion.ts';
import {
  inspectQueryRevision, queryRevisions, replayKnowledge, validateReplayRequest,
  type PublishedRevision, type ReplayRequest,
} from '../knowledge/store.ts';
import { openQueryIndex, QueryIndexReadError, replaceQueryIndex, scopedFullText, withQueryIndexWriter } from './sqlite.ts';
import { compareText, matchNames, normalizeQuery, projectKnowledge, traceProjection, type Match, type Projection } from './projection.ts';
import { retrieve } from './retrieval.ts';
import { accessView, authorizedProjection, authorizedTrace, type QueryHost, type QueryPurpose } from './access.ts';
import { compactHit, describeClaims, sourceLocation } from './answer.ts';
import { cursorBinding, paginate, validateBudget } from './budget.ts';
import { reconcileSources } from './reconcile.ts';
import { decideReceipt, invalidReceipt, receiptMaterialState, validReceipt, type ReceiptQuery } from './receipt.ts';
import { queryImpact } from './impact.ts';
import { readSourceWatch } from '../sync/journal.ts';
import { readSettledWatch, reconcileStoppedWatch } from '../sync/reconcile.ts';
import { assessCoverage } from '../knowledge/coverage.ts';
import { readDocuments, type DocumentPin } from '../knowledge/markdown.ts';

export type QueryRequest = {
  text?: string; domain?: string; kind?: string; locate?: boolean; overview?: boolean;
  revision?: number; time?: ReplayRequest;
  purpose?: QueryPurpose; role?: string;
  maxTokens?: number; cursor?: string;
  receipt?: ReceiptQuery;
  operation?: TraceRequest;
  impactFrom?: string;
};
export type { QueryHost } from './access.ts';
type QueryIndex = Exclude<Awaited<ReturnType<typeof openQueryIndex>>, { reason: string }>;

function readPin(snapshot: PublishedRevision) {
  return { revision: snapshot.raw.revision, digest: snapshot.digest, location: snapshot.location };
}

export async function rebuildQueryIndex(root: string) {
  return withQueryIndexWriter(root, () => rebuildIndex(root));
}

async function rebuildIndex(root: string, checkBudget?: () => void) {
  const history = await queryRevisions(root, true, checkBudget);
  if (history.failure) return history.failure;
  const generations = [];
  for (const snapshot of history.snapshots) {
    checkBudget?.();
    const checked = await inspectQueryRevision(root, snapshot);
    if (checked.failure) return checked.failure;
    generations.push({ snapshot, projection: projectKnowledge(snapshot, checked.documents) });
  }
  const path = await replaceQueryIndex(root, generations, async () => {
    const latest = await queryRevisions(root, false);
    if (latest.failure || latest.snapshots[0].digest !== history.snapshots.at(-1)?.digest) {
      throw new Error('重建期间已采纳版本变化');
    }
  }, checkBudget);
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
  index: QueryIndex | undefined, reason?: string, recovery?: { attempts: 1; status: 'recovered' | 'deferred'; reason: string },
  task?: TaskEvidencePin) {
  const taskEvidence = Boolean(task);
  const { view, host, now } = access;
  const query = normalizeQuery(request.text ?? '');
  const pins = new Map(snapshots.map(snapshot => [snapshot.digest, snapshot]));
  const pin = (snapshot: PublishedRevision) => view ? { revision: snapshot.raw.revision } : readPin(snapshot);
  const projections = new Map<string, Projection>();
  const matches = new Map<string, Match[]>();
  const required = new Set<string>();
  let fullTextMode: 'fts5' | 'scan' | undefined;
  const matchesScope = (record: KnowledgeRecord) => (!request.domain || domainOf(record) === request.domain) &&
    !task?.excludedRules?.has(record.id) && (!task?.facts || record.kind !== 'claim' ||
      conditionMatch([(record as Claim).conditions ?? {}], task.facts) !== undefined);
  const indexStatus = { ...(index ? { status: 'ready' } : { status: 'degraded', source: 'published_knowledge', ...(!view ? { reason } : {}) }),
    ...(recovery ? { recovery } : {}) };
  const relevant = request.time ? snapshots : [selected];
  for (const snapshot of relevant) {
    let projection;
    const documents = view && ((snapshot.raw.documents ?? []) as DocumentPin[]).filter(({ id }) =>
      view.has(JSON.stringify(['document:' + id, snapshot.raw.revision])));
    if (view && (!index || documents?.length)) {
      // 每份可见的正文独立核对。未授权正文的文件状态不能使其他查询失败。
      const available = await Promise.all((documents || []).map(pin => readDocuments(root, [pin]).catch(() => [])));
      projection = projectKnowledge(snapshot, available.flat());
    } else if (index) projection = index.projection(snapshot, !request.overview);
    else {
      const checked = await inspectQueryRevision(root, snapshot);
      if (checked.failure) return view ? unavailable() : checked.failure;
      projection = projectKnowledge(snapshot, checked.documents);
    }
    if (request.time || taskEvidence) {
      const instant = new Date(now).toISOString();
      projection = historicalProjection(projection, request.time ?? { valid_at: instant, known_at: instant });
    }
    if (view) projection = authorizedProjection(projection, view, request.purpose ?? 'development');
    if (!request.overview) {
      const kind = request.time ? 'claim' : request.kind;
      const ids = new Set(projection.records.filter(record => matchesScope(record) && (!kind || record.kind === kind) &&
        (!taskEvidence || record.kind !== 'evidence')).map(record => record.id));
      const scoped = view || request.time || taskEvidence || ids.size !== projection.records.length;
      const indexed = !scoped ? index?.fullText(snapshot) : undefined;
      const rankVisible = scoped && (view || index) ? await scopedFullText() : undefined;
      const fullText = (tokens: string[]) => {
        const ordered = scoped ? rankVisible?.(projection.fields.filter(field => ids.has(field.id)), tokens) : indexed?.(tokens);
        if (!ordered) fullTextMode = 'scan';
        else fullTextMode ??= 'fts5';
        return ordered;
      };
      matches.set(snapshot.digest, retrieve(projection, query, ids,
        { fullText, historicalLookup: Boolean(request.time && !taskEvidence) }));
      if (query && request.locate && !task && !request.time && !request.receipt && !request.operation && !request.impactFrom) {
        // 仅用已确认的业务名称或别名进入一跳必要关系。文本候选不触发跨单据扩展。
        const anchors = new Set(projection.fields.filter(field => field.text === query && (field.rank === 1 || field.rank === 2))
          .map(field => field.id));
        for (const edge of projection.edges) {
          if (edge.relation === 'requires' && anchors.has(edge.from) && ids.has(edge.to)) required.add(edge.to);
        }
      }
    }
    projections.set(snapshot.digest, projection);
  }
  const budgeted = request.maxTokens !== undefined || request.cursor !== undefined;
  const selectedRecords = projections.get(selected.digest)!.records;
  const live = !request.time && !request.revision;
  const strictReadOnly = task?.strictReadOnly === true;
  const coverage = live && selected.raw.coverage_digest ? await assessCoverage(root, selected, now, strictReadOnly) : undefined;
  function coveredRecords(value: typeof coverage) {
    const records = new Map<string, boolean>();
    if (value) for (const report of value.reports) {
      for (const { id } of report.records) records.set(id, Boolean(records.get(id) || value.stale.has(report.scope)));
    }
    return records;
  }
  const covered = coveredRecords(coverage);
  const visibleReview = (records: ReadonlyMap<string, boolean>) => selectedRecords.filter(record => records.get(record.id)).map(record => record.id);
  const paths = new Set(selectedRecords.filter(record => record.kind === 'evidence')
    .map(record => (record as Evidence).path));
  const readWatchState = () => readSourceWatch(root, paths, undefined, undefined, strictReadOnly);
  const readWatch = () => coverage && !strictReadOnly ? readSettledWatch(readWatchState) : readWatchState();
  let watched = strictReadOnly || live && (!view || coverage) ? await readWatch() : undefined;
  const refresh = !strictReadOnly && !coverage && watched && !watched.writer_active && await reconcileStoppedWatch(root);
  const compensationStatus = async () => {
    const value = await readWatch();
    if (refresh && (value.status === 'not_started' || refresh === 'busy' && !value.writer_active)) return { ...value, status: 'stopped' as const,
      compensation: 'pending' as const, code: refresh === 'failed' ? 'WATCH_JOURNAL_UNAVAILABLE' : undefined };
    return value;
  };
  if (refresh) watched = await compensationStatus();
  const current = request.time || request.revision ? undefined : await reconcileSources(root, selectedRecords, host?.sourceVersions);
  const reviewChanges = view ? current?.changes.map(({ current_sha256: _current, ...item }) => item) : current?.changes;
  const scopeReview = Boolean(!coverage && watched?.uncovered ||
    (!coverage || strictReadOnly) && (watched?.status === 'degraded' || watched?.compensation === 'pending') ||
    strictReadOnly && watched && watched.sequence !== watched.merged_sequence);
  const watchKey = (value: Awaited<ReturnType<typeof readWatch>>) =>
    [value.sequence, value.merged_sequence, value.status, value.compensation, value.code, value.uncovered].join(':');
  const sourceCheck = (value: Awaited<ReturnType<typeof readWatch>>, raced = false) => ({
    status: value.compensation === 'pending' ? 'unknown' : value.status === 'degraded' ? 'degraded'
      : raced || scopeReview || reviewChanges?.length ? 'review_required' : 'checked',
    checked_at: new Date().toISOString(), sequence: value.sequence, merged_sequence: value.merged_sequence,
    compensation: value.compensation, reconciled_sequence: value.reconciled_sequence,
    ...(value.compensation === 'pending' || value.status === 'degraded' ? { freshness: 'unknown' } : {}),
    ...(value.code ? { code: value.code } : {}),
  });
  const summary = { status: 'completed', project_id: selected.raw.project_id, ...pin(selected),
    index: { ...indexStatus, ...(!view && fullTextMode && { full_text: fullTextMode }) },
    ...(watched && !view && watched.status !== 'not_started' ? { source_check: sourceCheck(watched) } : {}),
    ...(reviewChanges?.length || scopeReview ? { reconciliation: { status: 'review_required', code: 'RECONCILE_REQUIRED',
      ...(!budgeted ? { changes: reviewChanges ?? [] } : {}) } } : {}) };
  const finalize = async <T>(answer: T) => {
    if (!watched) return answer;
    const currentWatch = await compensationStatus();
    if (watchKey(watched) === watchKey(currentWatch)) return answer;
    if (view && coverage && !strictReadOnly) {
      const after = coveredRecords(await assessCoverage(root, selected, now));
      if (JSON.stringify(visibleReview(covered)) === JSON.stringify(visibleReview(after))) return answer;
    }
    // 本次检查途中发生变化，旧结果与游标均不得作为现行依据返回。
    if (request.cursor) return { status: 'blocked', code: 'CURSOR_INVALID', message: '续查期间来源已变化，请从第一页重新查询' };
    return { ...summary, ambiguous: false, results: [], total: 0, ...(!view ? { source_check: sourceCheck(currentWatch, true) } : {}),
      reconciliation: { status: 'review_required', code: 'RECONCILE_REQUIRED', changes: reviewChanges ?? [] },
      ...(task ? { task_health: { invalid: false, conflict: false, stale: true, optional: false, exclusion: 'unknown' } } : {}) };
  };
  const review = (required: boolean) => required ? {
    ...(watched && !view ? { source_check: sourceCheck(watched, true) } : {}),
    reconciliation: { status: 'review_required', code: 'RECONCILE_REQUIRED', ...(!budgeted ? { changes: reviewChanges ?? [] } : {}) },
  } : {};
  const seal = budgeted ? await cursorBinding(root, { ...request, text: query }, host, view,
    snapshots.map(snapshot => snapshot.digest), selectedRecords, now, [current?.observed,
      watched && !view && watched.status !== 'not_started' ? watchKey(watched) : undefined,
      visibleReview(covered), [...matches].map(([digest, items]) => [digest, items.map(({ id, rank }) => [id, rank])]),
      ...(required.size ? [[...required]] : [])]) : undefined;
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
    const overview = { ...summary, ...review(records.some(record => covered.get(record.id))) };
    if (!seal) return finalize({ ...overview, domains, counts: objectCounts, sources: sourceList, scopes });
    const entries = [...domains.map(domain => ({ domain })), ...sourceList.map(source => ({ source })),
      ...Object.entries(objectCounts).map(([kind, count]) => ({ kind, count })), ...(scopes as unknown[]).map(scope => ({ scope }))];
    return finalize(paginate<unknown>(overview, entries, hit => hit, request.maxTokens, request.cursor, seal));
  }
  const at = request.time ? knowledgeInstant(request.time.valid_at) : now;
  const known = request.time ? knowledgeInstant(request.time.known_at) : now;
  const changed = new Set(current?.changes.map(item => item.id));
  const historicalChanges = new Map<string, Awaited<ReturnType<typeof reconcileSources>>>();
  if (taskEvidence && request.time) {
    for (const [key, projection] of projections) {
      const check = await reconcileSources(root, projection.records, host?.sourceVersions);
      historicalChanges.set(key, check);
    }
  }
  const graphs = new Map([...projections].map(([key, projection]) => {
    const graph = traceProjection(projection);
    const workflow = request.operation ? new WorkflowModel() : undefined;
    if (workflow) for (const record of graph.records.values()) workflow.add(record, '');
    const originals = new Map((pins.get(key)!.raw.records as KnowledgeRecord[])
      .filter((item): item is Evidence => item.kind === 'evidence').map(item => [item.id, item]));
    const historyCheck = historicalChanges.get(key);
    const materials = request.receipt || taskEvidence ? receiptMaterialState(originals, graph.records, known,
      historyCheck ? new Set(historyCheck.changes.map(item => item.id)) : changed) : undefined;
    const invalid = taskEvidence ? receiptMaterialState(originals, graph.records, known, historyCheck?.invalid ?? current?.invalid ?? new Set()) : undefined;
    return [key, { ...graph, workflow, materials, invalid,
      details: view || budgeted || request.purpose || request.receipt || required.size
        ? describeClaims(graph.records, at, task?.facts) : undefined }];
  }));
  let impact;
  if (request.impactFrom) {
    const projection = projections.get(selected.digest)!;
    const graph = traceProjection({ ...projection, edges: projection.edges.filter(({ valid_time }) =>
      !valid_time || knowledgeInstant(valid_time.from) <= at && (valid_time.to === null || at < knowledgeInstant(valid_time.to))) });
    impact = await queryImpact(root, request.impactFrom, selected, graph, at);
    if (impact.status === 'blocked') return impact;
  }
  const makeHit = (snapshot: PublishedRevision, match: Match, record: KnowledgeRecord, required = false) => {
    const { records, walk, details, workflow, materials } = graphs.get(snapshot.digest)!;
    const reviewIds = [record.id, ...(coverage ? walk(record.id, 'upstream').map(item => item.id) : [])];
    const needsReview = scopeReview || reviewIds.some(id => covered.get(id)) || Boolean(!view && coverage && watched?.uncovered &&
      !reviewIds.some(id => covered.has(id)));
    const detail = details?.(record);
    let decision = request.receipt && materials && record.kind === 'claim'
      ? decideReceipt(record as Claim, detail?.basis ?? [], request.receipt, at, known, materials) : undefined;
    if (request.receipt && materials && (decision?.status === 'allowed' || decision?.status === 'rejected')) {
      for (const other of detail?.conflicting_claims ?? []) {
        if (other.perspective !== record.perspective) continue;
        const competing = decideReceipt(records.get(other.id)! as Claim, other.basis, request.receipt, at, known, materials);
        if (competing.status === 'allowed' || competing.status === 'rejected' || competing.code === 'RECONCILE_REQUIRED') {
          decision = competing.code === 'RECONCILE_REQUIRED' ? competing :
            { status: 'conflict', code: 'RULE_CONFLICT', verification: 'unverified' };
          break;
        }
      }
    }
    if (decision && needsReview && (decision.status === 'allowed' || decision.status === 'rejected')) {
      decision = { status: 'unknown', code: 'RECONCILE_REQUIRED', verification: 'unverified' };
    }
    const related = budgeted && reviewChanges?.length ? new Set([record.id, ...walk(record.id, 'upstream').map(item => item.id)]) : undefined;
    const source_review = related ? reviewChanges!.filter(item => related.has(item.id)) : [];
    const taskBasis = taskEvidence && detail?.basis && materials ? detail.basis.filter(item => materials(item.id) === 'current') : undefined;
    const competing = taskBasis && materials ? detail!.conflicting_claims!.map(item => ({
        ...item, basis: item.basis.filter(source => materials(source.id) === 'current'),
      })).filter(item => !task?.facts || taskBasis.some(source => source.relation === 'supports') &&
        item.basis.some(source => source.relation === 'supports')) : undefined;
    const currentBasis: { basis?: typeof taskBasis; conflicting_claims?: typeof competing; conflict?: boolean } =
      taskBasis && competing ? { basis: taskBasis, conflicting_claims: competing,
      ...(task?.facts ? { conflict: competing.length > 0 || taskBasis.some(item => item.relation === 'refutes') } : {}) } : {};
    const { conclusion: _conclusion, ...withoutConclusion } = record;
    const visibleRecord = record.kind === 'claim' && !(currentBasis.basis ?? detail?.basis)?.some(item => item.relation === 'supports')
      ? withoutConclusion : record;
    const common = { ...pin(snapshot), match: required ? 'required_relation' as const : matchNames[match.rank],
      record: visibleRecord, ...detail, ...currentBasis, ...(decision ? { decision } : {}),
      ...(coverage && needsReview ? { review_required: true as const } : {}),
      ...(source_review.length ? { source_review } : {}) };
    if (!request.locate && !request.operation) return common;
    const upstream = walk(record.id, 'upstream'), downstream = walk(record.id, 'downstream');
    const ids = new Set([record.id, ...upstream.map(item => item.id), ...downstream.map(item => item.id)]);
    const sources = [...ids].flatMap(id => {
      const item = records.get(id)!;
      return item.kind === 'evidence' && (!taskEvidence || materials?.(id) === 'current') ? [sourceLocation(item as Evidence)] : [];
    });
    if (!request.operation || !workflow || record.kind !== 'workflow') return { ...common, upstream, downstream, sources };
    const result = traceOperation(workflow, record as Workflow, request.operation);
    const grant = 'authorization' in result ? result.authorization : undefined;
    const grantSources = grant ? walk(grant.id, 'upstream').flatMap(item =>
      item.kind === 'evidence' ? [sourceLocation(records.get(item.id) as Evidence)] : []) : [];
    const relevantSources = [...new Map([...sources, ...grantSources].map(source => [source.id, source])).values()];
    const operation = needsReview || relevantSources.some(source => changed.has(source.id)) ? { decision: 'unknown', reason: 'RECONCILE_REQUIRED' }
      : view && result.decision === 'denied' ? { decision: 'unknown', reason: 'AUTHORIZATION_SCOPE_UNCONFIRMED' }
      : result;
    return { ...common, upstream, downstream, sources: relevantSources,
      operation: { ...operation, verification: operation.decision === 'duplicate' ? 'recorded_observation' : 'unverified' } };
  };
  const hits = [];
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
      const replay = await replayKnowledge(root, id, request.time, { snapshots, projectTrace: view || taskEvidence ? (snapshot, trace) => {
        const graph = graphs.get(snapshot.digest);
        if (!graph?.records.has(id)) return;
        const visible = taskEvidence ? new Map([...graph.records].filter(([key, record]) =>
          record.kind !== 'evidence' || graph.materials?.(key) === 'current')) : graph.records;
        return authorizedTrace(trace, visible);
      } : undefined });
      if ('answer' in replay && replay.answer === 'known') {
        const key = String(replay.digest);
        const match = versions.get(key);
        const record = view ? graphs.get(key)?.records.get(id) : replay.record;
        if (match && record && matchesScope(record)) hits.push({ rank: match.rank, score: match.score ?? 0,
          result: { ...makeHit(pins.get(key)!, match, record),
            evidence_trace: replay.evidence_trace } });
      }
    }
    // 同名旧规则可能已在请求时点更正，未命中时不返回其他时点的名称或编号。
  } else {
    const graph = graphs.get(selected.digest)!;
    const candidates = matches.get(selected.digest)!;
    for (const match of candidates) {
      const record = graph.records.get(match.id);
      if (!record || request.kind && record.kind !== request.kind || !matchesScope(record)
          || taskEvidence && record.kind === 'evidence') continue;
      hits.push({ rank: match.rank, score: match.score ?? 0, result: makeHit(selected, match, record) });
    }
    const matched = new Set(hits.map(({ result }) => result.record.id));
    for (const id of task?.rules ?? required) {
      const record = graph.records.get(id);
      if (record?.kind === 'claim' && !matched.has(id) && matchesScope(record)) {
        const result = makeHit(selected, { id, rank: matchNames.length }, record, true);
        if (!task && (!('freshness' in result) || result.freshness !== 'effective' || !result.basis?.some(source => source.relation === 'supports' &&
          (source.original || source.roots?.length)))) {
          required.delete(id);
          continue;
        }
        hits.push({ rank: matchNames.length, score: -1, result });
      }
    }
  }
  hits.sort((a, b) => b.score - a.score || compareText(a.result.record.id, b.result.record.id));
  const best = hits.reduce<number>((rank, hit) => Math.min(rank, hit.rank), matchNames.length);
  const strongest = hits.filter(hit => hit.rank === best && hit.rank < matchNames.length);
  const recalled = hits.filter(hit => hit.rank === best || task?.rules?.has(hit.result.record.id));
  const selectedGraph = graphs.get(selected.digest);
  const requiredReview = hits.some(hit => hit.result.review_required) || Boolean(task?.rules && [...task.rules].some(id => covered.get(id)));
  const taskHealth = task && {
    invalid: recalled.some(({ result }) => {
      if (result.record.kind !== 'claim' || result.basis?.some(item => item.relation === 'supports')) return false;
      const support = selectedGraph?.details?.(result.record)?.basis?.filter(item => item.relation === 'supports');
      return !request.time && Boolean(support?.length && support.every(item => selectedGraph?.invalid?.(item.id) === 'changed'));
    }),
    conflict: recalled.some(({ result }) => 'conflict' in result && result.conflict),
    stale: scopeReview || requiredReview || !request.time && recalled.some(({ result }) =>
      selectedGraph?.details?.(result.record)?.basis?.some(item => item.relation === 'refutes' &&
        selectedGraph.materials?.(item.id) !== 'current')),
    optional: !request.time && recalled.some(({ result }) => task.rules?.has(result.record.id) &&
      selectedGraph?.details?.(result.record)?.basis?.some(item => item.relation === 'supports' &&
        selectedGraph.materials?.(item.id) === 'changed')),
    exclusion: task.exclusionSources?.some(id => selectedGraph?.invalid?.(id) === 'changed') ? 'failed'
      : task.exclusionSources?.every(id => selectedGraph?.materials?.(id) === 'current') ? 'met' : 'unknown',
  };
  // 必查规则只剩反例时也要交还依据，由分题回执继续标出支持材料缺失。
  const eligible = taskEvidence ? recalled.filter(({ result }) => result.record.kind === 'claim'
    ? result.basis?.some(item => item.relation === 'supports') || task?.rules?.has(result.record.id) && result.basis?.length
    : 'sources' in result && result.sources.length) : hits;
  const results = eligible.map(hit => hit.result);
  const judged = results.filter(hit => hit.decision?.status === 'allowed' || hit.decision?.status === 'rejected');
  const compared = judged.some(hit => judged.some(other => hit.record.subject === other.record.subject &&
    hit.record.predicate === other.record.predicate && hit.record.perspective !== other.record.perspective &&
    'limit' in hit.decision! && 'limit' in other.decision! &&
    (hit.decision.limit !== other.decision.limit || hit.decision.status !== other.decision.status)));
  const outcome = { ...summary, ...review(requiredReview),
    ...(request.time ? { time: request.time, answer: hits.length ? 'known' : 'unknown' } : {}),
    ...(taskHealth ? { task_health: taskHealth } : {}),
    ambiguous: Boolean(query) && eligible.length > 0 && strongest.length > 1,
    ...(impact ? { impact } : {}),
    ...(request.receipt || request.operation ? { match_status: results.length ? 'matched' : 'unmatched' } : {}),
    ...(request.receipt ? { comparison: compared ? 'deviation' : 'none',
      verification: results.some(hit => hit.decision?.verification === 'recorded_observation') ? 'recorded_observation' : 'unverified' } : {}) };
  const requiredProgress = required.size ? (next: number) => results.slice(next).some(hit => required.has(hit.record.id))
    ? { more_required: true, next_action: 'CONTINUE_QUERY' } : {} : undefined;
  return finalize(seal ? paginate(outcome, results, compactHit, request.maxTokens, request.cursor, seal, requiredProgress)
    : { ...outcome, total: results.length, results });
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

type TaskEvidencePin = { at: number; digest: string; rules?: ReadonlySet<string>; facts?: Record<string, unknown>;
  excludedRules?: ReadonlySet<string>; exclusionSources?: string[]; strictReadOnly?: boolean };

export function queryTaskEvidence(root: string, request: QueryRequest, pin: TaskEvidencePin, host?: QueryHost) {
  return executeQuery(root, request, host, pin).catch(unavailable);
}

async function executeQuery(root: string, request: QueryRequest, host?: QueryHost, task?: TaskEvidencePin) {
  if (request.impactFrom !== undefined) {
    if (host || request.role !== undefined || request.purpose === 'delivery') return unavailable();
    if (typeof request.impactFrom !== 'string' || !/^run_[0-9a-f-]{36}$/.test(request.impactFrom) || !request.locate ||
        request.revision || request.time || request.overview || request.receipt || request.operation || request.cursor || request.maxTokens !== undefined) {
      return { status: 'blocked', code: 'INVALID_IMPACT_QUERY', message: '影响查询须使用现行定位命令并指定本地任务编号' };
    }
  }
  if (request.receipt !== undefined && (!validReceipt(request.receipt) || request.overview || request.kind && request.kind !== 'claim')) return invalidReceipt();
  if (request.operation !== undefined) {
    const parsed = parseWorkflowTrace(request.operation, 'project');
    if (!parsed.request || request.time || request.overview || request.receipt || request.kind && request.kind !== 'workflow') {
      return { status: 'blocked', code: 'INVALID_OPERATION_QUERY', diagnostics: parsed.diagnostics,
        message: '操作判断须指定有效的流程场景，可用固定修订选择规则版本' };
    }
    request = { ...request, operation: parsed.request, kind: 'workflow' };
  }
  if (request.receipt) request = { ...request, kind: 'claim' };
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
    now: task?.at ?? (host?.now?.() ?? new Date()).getTime() };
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
  if (task && selected.digest !== task.digest) return unavailable();
  const runIndexed = async (index: QueryIndex, recovery?: { attempts: 1; status: 'recovered'; reason: string }) => {
    try { return await searchSnapshots(root, request, snapshots, selected, access, index, undefined, recovery, task); }
    catch (error) { if (!(error instanceof QueryIndexReadError)) throw error; }
    finally { index.close(); }
  };
  const index = task?.strictReadOnly ? { reason: 'unavailable' } as const : await openQueryIndex(root, snapshots);
  if (!('reason' in index)) {
    const answer = await runIndexed(index);
    if (answer) return answer;
  }
  const reason = index.reason ?? 'unavailable';
  // 受限调用入口维持只读，不以共享索引恢复扩张其访问范围。
  if (host || task?.strictReadOnly) return searchSnapshots(root, request, snapshots, selected, access, undefined, reason, undefined, task);
  const deadline = performance.now() + 2_000;
  const checkBudget = () => {
    if (performance.now() >= deadline) throw new Error('查询索引恢复预算已耗尽');
  };
  let rebuilt;
  try {
    rebuilt = await withQueryIndexWriter(root, () => rebuildIndex(root, checkBudget));
  } catch { /* 写入受限、索引竞争或预算用尽时直接读取持久资料。 */ }
  if (rebuilt?.status === 'completed') {
    const repaired = await openQueryIndex(root, snapshots);
    if (!('reason' in repaired)) {
      const answer = await runIndexed(repaired, { attempts: 1, status: 'recovered', reason });
      if (answer) return answer;
    }
  }
  return searchSnapshots(root, request, snapshots, selected, access, undefined, reason,
    { attempts: 1, status: 'deferred', reason }, task);
}
