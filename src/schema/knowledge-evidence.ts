import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { canonicalProjectPath } from '../core/paths.ts';
import type { Diagnostic, KnowledgeRecord } from './knowledge.ts';

export type EvidencePerspective = 'required' | 'implemented' | 'observed';
type Reference = { id: string; revision: number };
type EvidenceClaim = { id: string; key: string; perspective: EvidencePerspective; evidence_ids: string[] };
export type Evidence = KnowledgeRecord & {
  source_id: string; source_version: string; path: string; locator: string;
  source_commit?: string;
  sha256: string; collected_at: string; method: string; collector?: string; perspective?: EvidencePerspective;
  supports: string[]; refutes?: string[]; derived_from?: Reference[];
};
type Link = {
  evidence: Evidence; relation: 'supports' | 'refutes'; perspective: EvidencePerspective;
  materials: Evidence[]; roots: Evidence[];
};
export type EvidenceTrace = { links: Link[]; roots: Evidence[] };

export function sourceRevisionKey(item: Evidence) {
  return JSON.stringify([item.source_id, item.source_version, posix.normalize(item.path)]);
}

export async function validateEvidence(
  root: string, evidence: Map<string, Evidence>, claims: Map<string, EvidenceClaim>, instant: (value: string) => number,
  verifyFiles: boolean,
) {
  const diagnostics: Diagnostic[] = [];
  const traces = new Map<string, EvidenceTrace>();
  const issuesByMaterial = new Map<string, Diagnostic[]>();
  const used = new Set<string>();
  for (const claim of claims.values()) for (const id of claim.evidence_ids) used.add(id);
  for (const item of evidence.values()) {
    for (const parent of item.derived_from ?? []) used.add(parent.id);
  }
  const flag = (item: Evidence, code: string, location: string, message: string) => {
    const issue = { code, target: item.id, location, message, affected_claims: [] as string[] };
    diagnostics.push(issue);
    const issues = issuesByMaterial.get(item.id) ?? [];
    issues.push(issue);
    issuesByMaterial.set(item.id, issues);
  };

  for (const item of evidence.values()) {
    if (!Number.isFinite(instant(item.collected_at))) flag(item, 'INVALID_TIME', '/collected_at', '采集时间不合法');
    if (item.lifecycle !== 'active' && used.has(item.id)) {
      flag(item, 'EVIDENCE_RETIRED', '/lifecycle', '依据已停用，需要重新核验');
    }
    if (verifyFiles && item.lifecycle === 'active') {
      try {
        const content = await readFile(await canonicalProjectPath(root, item.path));
        if (createHash('sha256').update(content).digest('hex') !== item.sha256) {
          flag(item, 'EVIDENCE_CHANGED', '/sha256', '依据文件与登记摘要不符');
        }
      } catch {
        flag(item, 'EVIDENCE_UNAVAILABLE', '/path', '无法读取登记的项目依据文件');
      }
    }
    for (const [index, parent] of (item.derived_from ?? []).entries()) {
      const source = evidence.get(parent.id);
      if (!source) flag(item, 'EVIDENCE_MISSING', '/derived_from/' + index, '缺少派生链原件或中间材料：' + parent.id);
      else if (source.revision !== parent.revision) {
        flag(item, 'EVIDENCE_REVISION_MISMATCH', '/derived_from/' + index, '派生材料引用的修订未找到：' + parent.id);
      }
    }
    for (const field of ['supports', 'refutes'] as const) {
      for (const [index, id] of (item[field] ?? []).entries()) {
        const claim = claims.get(id);
        if (!claim) flag(item, 'EVIDENCE_MISSING', '/' + field + '/' + index, '依据指向的结论不存在：' + id);
        else if (!claim.evidence_ids.includes(item.id)) {
          diagnostics.push({
            code: 'EVIDENCE_RELATION_MISMATCH', target: item.id, location: '/' + field + '/' + index,
            message: '结论未回引登记的依据', affected_claims: [id],
          });
        }
      }
    }
  }

  const graph = new Map<string, ReturnType<typeof follow>>();
  const checked = new Set<string>();
  for (const claim of claims.values()) {
    const trace: EvidenceTrace = { links: [], roots: [] };
    const roots = new Map<string, Evidence>();
    traces.set(claim.id, trace);
    const flagClaim = (code: string, location: string, message: string) => diagnostics.push({
      code, target: claim.key, location, message, affected_claims: [claim.id],
    });
    for (const [index, id] of claim.evidence_ids.entries()) {
      const location = '/evidence_ids/' + index;
      const item = evidence.get(id);
      if (!item) {
        flagClaim('EVIDENCE_MISSING', location, '结论引用的依据不存在：' + id);
        continue;
      }
      const supports = item.supports.includes(claim.id);
      const refutes = item.refutes?.includes(claim.id) ?? false;
      const chain = graph.get(id) ?? follow(item, evidence);
      graph.set(id, chain);
      for (const material of chain.materials) {
        checked.add(material.id);
        for (const issue of issuesByMaterial.get(material.id) ?? []) {
          if (!issue.affected_claims!.includes(claim.id)) issue.affected_claims!.push(claim.id);
        }
      }
      for (const cycle of chain.cycles) {
        flagClaim('EVIDENCE_CYCLE', location, '依据存在循环派生：' + cycle.join(' → '));
      }
      if (supports === refutes) {
        flagClaim('EVIDENCE_RELATION_MISMATCH', location, '须登记一种支持或反驳关系：' + id);
        continue;
      }
      const perspective = item.perspective ?? claim.perspective;
      if (item.derived_from && chain.materials.some(source => source.perspective !== perspective)) {
        flagClaim('EVIDENCE_PERSPECTIVE_MISMATCH', location, '派生链须逐份声明相同的证据类别：' + id);
      }
      trace.links.push({ evidence: item, relation: supports ? 'supports' : 'refutes', perspective, materials: chain.materials, roots: chain.roots });
      for (const original of chain.roots) {
        const key = sourceRevisionKey(original);
        if (!roots.has(key)) roots.set(key, original);
      }
    }
    trace.roots = [...roots.values()];
  }
  for (const item of evidence.values()) {
    if (checked.has(item.id)) continue;
    const chain = follow(item, evidence, checked);
    for (const material of chain.materials) checked.add(material.id);
    for (const cycle of chain.cycles) flag(item, 'EVIDENCE_CYCLE', '/derived_from', '依据存在循环派生：' + cycle.join(' → '));
  }
  return { diagnostics, traces };
}

function follow(start: Evidence, evidence: Map<string, Evidence>, checked?: Set<string>) {
  const materials = new Map<string, Evidence>();
  const roots = new Map<string, Evidence>();
  const cycles: string[][] = [];
  const path = new Set<string>();
  const pending = [{ item: start, leaving: false }];
  while (pending.length) {
    const { item, leaving } = pending.pop()!;
    if (leaving) {
      path.delete(item.id);
      continue;
    }
    if (path.has(item.id)) {
      const ancestors = [...path];
      cycles.push([...ancestors.slice(ancestors.indexOf(item.id)), item.id]);
      continue;
    }
    if (materials.has(item.id) || checked?.has(item.id)) continue;
    materials.set(item.id, item);
    if (!item.derived_from) {
      const key = sourceRevisionKey(item);
      if (!roots.has(key)) roots.set(key, item);
      continue;
    }
    path.add(item.id);
    pending.push({ item, leaving: true });
    for (const ref of [...item.derived_from].reverse()) {
      const parent = evidence.get(ref.id);
      if (parent?.revision === ref.revision) pending.push({ item: parent, leaving: false });
    }
  }
  return { materials: [...materials.values()], roots: [...roots.values()], cycles };
}
