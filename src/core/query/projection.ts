import { posix } from 'node:path';
import { type Claim, type KnowledgeRecord, type NavigationRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import type { Workflow } from '../../schema/workflow.ts';
import type { PublishedRevision } from '../knowledge/store.ts';

type Interval = { from: string; to: string | null };
type Edge = { from: string; to: string; relation: string; valid_time?: Interval; reason?: string };
type SearchField = { id: string; rank: number; text: string };
type Document = { id: string; markdown_digest: string; markdown: string };
type ModelReference = { namespace: string; version: string; definition: string; digest: string };
type Dependency = { owner: { id: string }; reason: string; valid_time: Interval } & (
  { kind: 'direct'; target: { id: string } } |
  { kind: 'model'; target: ModelReference } |
  { kind: 'collection'; results: { id: string }[] }
);
export type Projection = { records: KnowledgeRecord[]; fields: SearchField[]; edges: Edge[] };
export type Match = { id: string; rank: number };

export const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const normalizeQuery = (value: string) => value.normalize('NFC').trim().toLowerCase();
export const matchNames = ['id', 'name', 'alias', 'source', 'text', 'listing'] as const;

export function projectKnowledge(snapshot: PublishedRevision, documents: Document[]): Projection {
  const records = (snapshot.raw.records as KnowledgeRecord[]).filter(record => record.lifecycle === 'active')
    .sort((a, b) => compareText(a.id, b.id));
  const fields = new Map<string, SearchField>();
  const edges = new Map<string, Edge>();
  const validIds = new Set(records.map(record => record.id));
  const field = (id: string, rank: number, value: string) => {
    const text = normalizeQuery(value);
    if (text) fields.set(JSON.stringify([id, rank, text]), { id, rank, text });
  };
  const edge = (from: string, to: string, relation: string, declaration?: Pick<Dependency, 'valid_time' | 'reason'>) => {
    if (from !== to && validIds.has(from) && validIds.has(to)) {
      const item = { from, to, relation, ...(declaration ? { valid_time: declaration.valid_time, reason: declaration.reason } : {}) };
      edges.set(JSON.stringify(item), item);
    }
  };
  for (const record of records) {
    const { id } = record;
    field(id, 0, id);
    field(id, 1, record.name);
    field(id, 4, record.name);
    if (typeof record.description === 'string') field(id, 4, record.description);
    switch (record.kind) {
      case 'feature':
      case 'term': {
        const navigation = record as NavigationRecord;
        for (const alias of navigation.aliases ?? []) if (alias.confirmed) field(id, 2, alias.name);
        for (const target of navigation.related_ids ?? []) edge(id, target, 'related');
        for (const reference of navigation.references ?? []) edge(id, reference.target, reference.relation);
        break;
      }
      case 'claim': {
        const claim = record as Claim;
        field(id, 0, claim.key);
        field(id, 3, claim.predicate);
        edge(id, claim.subject, 'subject');
        break;
      }
      case 'evidence': {
        const evidence = record as Evidence;
        field(id, 3, posix.normalize(evidence.path));
        field(id, 3, evidence.locator);
        for (const target of evidence.supports) edge(target, id, 'supported_by');
        for (const target of evidence.refutes ?? []) edge(target, id, 'refuted_by');
        for (const parent of evidence.derived_from ?? []) edge(id, parent.id, 'derived_from');
        break;
      }
      case 'workflow':
        for (const state of (record as Workflow).states) edge(id, state, 'state');
        for (const transition of (record as Workflow).transitions) {
          edge(id, transition.role_id, 'role');
          edge(id, transition.action_id, 'action');
        }
        break;
      case 'authorization':
        edge(id, record.role_id as string, 'role');
        for (const action of record.action_ids as string[]) edge(id, action, 'action');
        break;
      case 'operation_event':
        edge(id, record.authorization_id as string, 'authorization');
        edge(id, record.action_id as string, 'action');
        break;
    }
  }
  for (const dependency of (snapshot.raw.dependencies ?? []) as Dependency[]) {
    const owner = dependency.owner.id;
    if (!validIds.has(owner)) continue;
    if (dependency.kind === 'direct') edge(owner, dependency.target.id, 'direct', dependency);
    if (dependency.kind === 'collection') {
      for (const target of dependency.results) edge(owner, target.id, 'collection', dependency);
    }
    if (dependency.kind === 'model') {
      const model = dependency.target;
      const id = 'model:' + model.namespace + '@' + model.version + ':' + model.definition;
      if (!validIds.has(id)) {
        validIds.add(id);
        records.push({ id, kind: 'model', name: model.definition, domain: model.namespace, lifecycle: 'active',
          revision: Number(snapshot.raw.revision), model });
        field(id, 0, id);
        field(id, 1, model.definition);
      }
      edge(owner, id, 'model', dependency);
    }
  }
  for (const document of documents) {
    const id = 'document:' + document.id;
    records.push({ id, kind: 'document', name: document.id, revision: Number(snapshot.raw.revision),
      lifecycle: 'active', path: 'docs/knowledge/content/' + document.markdown_digest + '.md', sha256: document.markdown_digest });
    field(id, 0, document.id);
    field(id, 4, document.markdown);
  }
  return { records: records.sort((a, b) => compareText(a.id, b.id)),
    fields: [...fields].sort(([a], [b]) => compareText(a, b)).map(([, value]) => value),
    edges: [...edges].sort(([a], [b]) => compareText(a, b)).map(([, value]) => value) };
}

export function matchProjection(projection: Projection, query: string): Match[] {
  if (!query) return projection.records.map(record => ({ id: record.id, rank: 5 }));
  const matches = new Map<string, number>();
  for (const field of projection.fields) {
    if (field.rank === 4 ? field.text.includes(query) : field.text === query) {
      matches.set(field.id, Math.min(field.rank, matches.get(field.id) ?? 5));
    }
  }
  return [...matches].map(([id, rank]) => ({ id, rank }));
}

export function traceProjection(projection: Projection) {
  const records = new Map(projection.records.map(record => [record.id, record]));
  const outgoing = new Map<string, Edge[]>();
  const incoming = new Map<string, Edge[]>();
  for (const edge of projection.edges) {
    const next = outgoing.get(edge.from) ?? [];
    next.push(edge);
    outgoing.set(edge.from, next);
    const previous = incoming.get(edge.to) ?? [];
    previous.push(edge);
    incoming.set(edge.to, previous);
  }
  function walk(origin: string, direction: 'upstream' | 'downstream') {
    const visited = new Set([origin]);
    const queue = [origin];
    const relations = [];
    for (const id of queue) {
      const neighbors = (direction === 'upstream' ? outgoing : incoming).get(id) ?? [];
      for (const edge of neighbors) {
        const next = direction === 'upstream' ? edge.to : edge.from;
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
        const { kind, name, revision } = records.get(next)!;
        relations.push({ id: next, kind, name, revision, via: id, relation: edge.relation,
          ...(edge.valid_time ? { valid_time: edge.valid_time, reason: edge.reason } : {}) });
      }
    }
    return relations;
  }
  return { records, walk };
}
