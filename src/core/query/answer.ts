import { digest, knowledgeInstant, normalizeKnowledgeRatio, object, type Claim, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import { conditionMatch } from '../knowledge/relation-expansion.ts';

export function sourceLocation(record: Evidence) {
  const { id, revision, path, locator, source_id, source_version, source_commit, sha256, method, collected_at, perspective } = record;
  return { id, revision, path, locator, source_id, source_version, sha256, method, collected_at, perspective,
    ...(source_commit ? { source_commit } : {}),
    original: record.derived_from === undefined };
}

function claimBasis(record: KnowledgeRecord, records: ReadonlyMap<string, KnowledgeRecord>) {
  const basis = [];
  for (const id of record.evidence_ids as string[]) {
    const evidence = records.get(id) as Evidence | undefined;
    if (!evidence) continue;
    for (const relation of ['supports', 'refutes'] as const) {
      if (!evidence[relation]?.includes(record.id)) continue;
      const roots = [];
      const seen = new Set([id]);
      const pending = [...evidence.derived_from ?? []];
      for (const parent of pending) {
        if (seen.has(parent.id)) continue;
        seen.add(parent.id);
        const original = records.get(parent.id) as Evidence | undefined;
        if (!original || original.revision !== parent.revision) continue;
        if (original.derived_from !== undefined) pending.push(...original.derived_from);
        else roots.push(sourceLocation(original));
      }
      basis.push({ ...sourceLocation(evidence), relation, ...(roots.length ? { roots } : {}) });
    }
  }
  return basis;
}

function validWindow(record: KnowledgeRecord) {
  const period = record.valid_time;
  return { from: object(period) && typeof period.from === 'string' ? knowledgeInstant(period.from) : NaN,
    to: object(period) && typeof period.to === 'string' ? knowledgeInstant(period.to) : Infinity };
}

function claimGroup(record: KnowledgeRecord, compareScope: boolean) {
  const { subject, predicate, conditions, calculation, model_versions } = record;
  return record.kind === 'claim' && typeof subject === 'string'
    ? digest({ subject, predicate, conditions: compareScope ? undefined : conditions, calculation, model_versions }) : undefined;
}

function comparableValue(value: unknown) {
  return digest(object(value) ? normalizeKnowledgeRatio(value as Parameters<typeof normalizeKnowledgeRatio>[0]) : value);
}

export function describeClaims(records: ReadonlyMap<string, KnowledgeRecord>, at: number, facts?: Record<string, unknown>) {
  const groups = new Map<string, KnowledgeRecord[]>();
  for (const record of records.values()) {
    const group = claimGroup(record, facts !== undefined);
    if (!group) continue;
    const entries = groups.get(group) ?? [];
    entries.push(record);
    groups.set(group, entries);
  }
  return (record: KnowledgeRecord) => {
    if (record.kind !== 'claim') return {};
    const { from, to } = validWindow(record);
    const basis = claimBasis(record, records);
    const group = claimGroup(record, facts !== undefined);
    const competing = group ? groups.get(group) ?? [] : [];
    const value = comparableValue(record.value);
    const conflicting_claims = competing.filter(other => {
      if (other.id === record.id) return false;
      if (facts && (other.perspective !== record.perspective || conditionMatch(
        [(record as Claim).conditions ?? {}, (other as Claim).conditions ?? {}], facts) === undefined)) return false;
      const window = validWindow(other);
      return from < window.to && window.from < to && comparableValue(other.value) !== value;
    }).map(other => {
      const { id, name, revision, perspective, valid_time, record_time, value } = other;
      return { id, name, revision, perspective, valid_time, record_time, value, basis: claimBasis(other, records) };
    });
    const freshness = !Number.isFinite(from) ? 'unknown' : at < from ? 'not_yet_effective' : at >= to ? 'expired' : 'effective';
    return { basis, conflict: conflicting_claims.length > 0 || basis.some(item => item.relation === 'refutes'), conflicting_claims, freshness };
  };
}

export function compactHit<T extends { record: KnowledgeRecord }>(hit: T): T {
  const { description: _description, ...record } = hit.record;
  const { upstream: _upstream, downstream: _downstream, sources, ...result } =
    hit as T & { upstream?: unknown; downstream?: unknown; sources?: unknown };
  return { ...result, ...(record.kind === 'claim' ? {} : { sources }), record } as T;
}
