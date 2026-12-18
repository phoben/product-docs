import type { Claim, KnowledgeRecord, NavigationRecord } from '../../schema/knowledge.ts';
import type { Evidence, EvidenceTrace } from '../../schema/knowledge-evidence.ts';
import type { Workflow } from '../../schema/workflow.ts';
import type { EvaluationAuthority } from '../knowledge/evaluation.ts';
import { claimConclusionField, type Projection } from './projection.ts';

type RecordPin = { id: string; revision: number };
export type QueryPurpose = 'development' | 'delivery';

// 宿主在验证调用者身份后建立授权视图。授权覆盖正文及自由文本中的内容，按对象修订核发。
// delivery 只登记已采纳且经核对适合目标读者的材料，调用者不能自行提供这份授权。
export type QueryHost = {
  subject: string;
  permissionVersion: string;
  records: readonly RecordPin[];
  delivery?: readonly RecordPin[];
  roles?: Readonly<Record<string, readonly RecordPin[]>>;
  cursorKey: Uint8Array;
  sourceVersions?: Readonly<Record<string, string>>;
  checkProfile?: string;
  // 宿主单独核发检查项和关系元数据的授权，固定到报告编号及整份关系包的摘要。
  checkReports?: readonly { id: string; bundleDigest: string }[];
  // 分题输入本身也受授权，按文件摘要固定可交付的问题。
  taskContexts?: readonly { id: string; sha256: string }[];
  evaluationAuthority?: EvaluationAuthority;
  now?: () => Date;
};

const pin = ({ id, revision }: RecordPin) => JSON.stringify([id, revision]);

export function accessView(host: QueryHost | undefined, purpose: QueryPurpose, role?: string) {
  if (!host && purpose === 'development' && role === undefined) return undefined;
  const delivery = new Set(host?.delivery?.map(pin));
  const rolePins = new Set(role !== undefined && host?.roles && Object.hasOwn(host.roles, role) ? host.roles[role]?.map(pin) : []);
  return new Set((host?.records ?? []).map(pin).filter(key =>
    (purpose !== 'delivery' || delivery.has(key)) && (role === undefined || rolePins.has(key))));
}

function visibleRecord(record: KnowledgeRecord, records: ReadonlyMap<string, KnowledgeRecord>): KnowledgeRecord {
  const has = (id: string) => records.has(id);
  switch (record.kind) {
    case 'feature': case 'term': {
      const { related_ids, references, ...fields } = record as NavigationRecord;
      return { ...fields, related_ids: related_ids?.filter(has), references: references?.filter(ref => has(ref.target)) };
    }
    case 'claim': {
      const { subject, evidence_ids, ...fields } = record as Claim;
      return { ...fields, ...(has(subject) ? { subject } : {}), evidence_ids: evidence_ids.filter(has) };
    }
    case 'evidence': {
      const { derived_from, supports, refutes, ...fields } = record as Evidence;
      return { ...fields, supports: supports.filter(has), refutes: refutes?.filter(has),
        derived_from: derived_from?.filter(ref => records.get(ref.id)?.revision === ref.revision) };
    }
    case 'workflow': {
      const { start_state, end_states, states, authorization_coverage, transitions, ...fields } = record as Workflow;
      return { ...fields, ...(has(start_state) ? { start_state } : {}), end_states: end_states.filter(has), states: states.filter(has),
        authorization_coverage: authorization_coverage.filter(item => has(item.action_id)),
        transitions: transitions.filter(item => [item.from, item.to, item.action_id, item.role_id].every(has)
          && (item.handoff === null || has(item.handoff))) };
    }
    case 'authorization': {
      const { role_id, action_ids, ...fields } = record;
      return { ...fields, ...(has(role_id as string) ? { role_id } : {}), action_ids: (action_ids as string[]).filter(has) };
    }
    case 'operation_event': {
      const { action_id, authorization_id, ...fields } = record;
      return { ...fields, ...(has(action_id as string) ? { action_id } : {}), ...(has(authorization_id as string) ? { authorization_id } : {}) };
    }
    default: return record;
  }
}

export function visibleForPurpose(record: KnowledgeRecord, purpose: QueryPurpose) {
  return purpose !== 'delivery' || !['authorization', 'operation_event', 'model'].includes(record.kind) &&
      (record.kind !== 'claim' || record.perspective === 'required') &&
      (record.kind !== 'evidence' || record.perspective === undefined || record.perspective === 'required');
}

export function authorizedProjection(projection: Projection, view: ReadonlySet<string>, purpose: QueryPurpose): Projection {
  const records = new Map(projection.records.filter(record =>
    view.has(pin(record)) && visibleForPurpose(record, purpose)).map(record => [record.id, record]));
  const canSearchConclusion = (id: string) => (records.get(id) as Claim).evidence_ids.some(source => {
    const evidence = records.get(source) as Evidence | undefined;
    return evidence?.supports.includes(id);
  });
  return {
    records: [...records.values()].map(record => visibleRecord(record, records)),
    fields: projection.fields.filter(field => records.has(field.id) &&
      (field.rank !== claimConclusionField || canSearchConclusion(field.id))),
    edges: projection.edges.filter(edge => records.has(edge.from) && records.has(edge.to))
      .map(({ reason: _reason, ...edge }) => edge),
  };
}

export function authorizedTrace(trace: EvidenceTrace, visible: ReadonlyMap<string, KnowledgeRecord>): EvidenceTrace {
  const canRead = (item: Evidence) => visible.get(item.id)?.revision === item.revision;
  const redact = (item: Evidence) => visible.get(item.id)! as Evidence;
  const links = trace.links.filter(link => canRead(link.evidence) && link.materials.every(canRead) && link.roots.every(canRead))
    .map(link => ({ ...link, evidence: redact(link.evidence), materials: link.materials.map(redact), roots: link.roots.map(redact) }));
  const roots = new Set(links.flatMap(link => link.roots.map(item => item.id)));
  return { links, roots: trace.roots.filter(item => roots.has(item.id)).map(redact) };
}
