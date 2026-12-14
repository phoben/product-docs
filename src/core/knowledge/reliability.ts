import { readFile } from 'node:fs/promises';
import { canonicalProjectPath } from '../paths.ts';
import { digest, knowledgeInstant, type Claim, type Diagnostic, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import {
  parseReliability, reportPin, type CheckItem, type Phase, type ReliabilityBaseline,
  type ReliabilityBundle, type ScopeReport,
} from '../../schema/reliability.ts';

export function pendingReliability() {
  return {
    version: 1,
    level: 'C',
    coverage: { unit: 'check_item', expected: null, verified: 0 },
    gaps: [{ reason: 'UNKNOWN_DENOMINATOR' }],
    assessment: { status: 'unverified', reason: 'EVALUATION_MISSING' },
    may_rely_on_scope: false,
  } as const;
}

type Knowledge = {
  baseline: ReliabilityBaseline;
  domainModels: { namespace: string; version: string; digest: string }[];
  records: Map<string, KnowledgeRecord>;
  claims: Map<string, Claim>;
  evidence: Map<string, Evidence>;
  diagnostics: Diagnostic[];
};

function index<T extends { id: string }>(records: T[]) {
  return new Map(records.map(record => [record.id, record]));
}

const active = (object: KnowledgeRecord | undefined) => object?.lifecycle === 'active';

export function validateBundle(bundle: ReliabilityBundle, knowledge: Knowledge, location: string) {
  const invalid = (code: string, path: string, message: string) => ({
    status: 'blocked' as const, diagnostics: [{ code, target: location, location: path, message }],
  });
  const { records, claims, evidence, baseline, domainModels } = knowledge;
  const { risks, phases, checks, relations, scope_reports: reports, evaluations } = bundle;
  if (digest(bundle.baseline) !== digest(baseline)) {
    return invalid('RELIABILITY_BASELINE_MISMATCH', '/baseline', '可信回执与知识修订不符');
  }

  const riskById = index(risks), phaseById = index(phases), checkById = index(checks);
  const identifiers = new Set(records.keys());
  for (const [field, entries] of Object.entries({ risks, phases, checks, relations, scope_reports: reports })) {
    for (const [i, { id }] of entries.entries()) {
      if (identifiers.has(id)) return invalid('DUPLICATE_RELIABILITY_ID', `/${field}/${i}/id`, '可信对象编号重复');
      identifiers.add(id);
    }
  }
  const evaluationKeys = new Set<string>();
  for (const [i, report] of evaluations.entries()) {
    const path = '/evaluations/' + i;
    const key = JSON.stringify([report.id, report.revision]);
    if (evaluationKeys.has(key)) return invalid('DUPLICATE_RELIABILITY_ID', path, '独立评测报告编号和修订重复');
    evaluationKeys.add(key);
    const opened = knowledgeInstant(report.published_at);
    const { samples, adjudicated, critical_false_accepts, false_rejects } = report.statistics;
    if (!Number.isFinite(opened) || !(knowledgeInstant(report.expires_at) > opened) ||
        ![samples, adjudicated, critical_false_accepts, false_rejects].every(Number.isSafeInteger) ||
        adjudicated > samples || critical_false_accepts > adjudicated || false_rejects > adjudicated) {
      return invalid('INVALID_EVALUATION', path, '评测有效期或样本计数不合法');
    }
  }

  const endpoint = (path: string) => invalid('INVALID_RELIABILITY_ENDPOINT', path, '引用的对象类型、范围或修订不符');
  for (const [i, phase] of phases.entries()) {
    if (!domainModels.some(model => model.namespace === phase.domain)) return endpoint('/phases/' + i + '/domain');
  }
  for (const [i, check] of checks.entries()) {
    const action = records.get(check.action);
    if (!phaseById.has(check.phase) || !riskById.has(check.risk) || action?.kind !== 'action' || !active(action) ||
        check.leads.some(lead => !active(evidence.get(lead.id)) || evidence.get(lead.id)?.revision !== lead.revision)) {
      return endpoint('/checks/' + i);
    }
  }

  const links = new Map<string, Set<string>>();
  const sameScope = (from: Phase | undefined, to: Phase | undefined) =>
    from && to && from.scope === to.scope && from.domain === to.domain;
  const ruleMatches = (check: CheckItem | undefined, rule: Claim | undefined) =>
    check && rule && active(rule) && check.action === rule.subject &&
    phaseById.get(check.phase)?.domain === rule.predicate.split(':')[0];
  for (const [i, relation] of relations.entries()) {
    const { type, from, to } = relation;
    const left = checkById.get(from), right = checkById.get(to);
    const valid = type === 'phase_successor' ? sameScope(phaseById.get(from), phaseById.get(to))
      : type === 'checks_rule' ? ruleMatches(left, claims.get(to))
        : sameScope(left && phaseById.get(left.phase), right && phaseById.get(right.phase));
    if (!valid || from === to || !relation.evidence.length || relation.evidence.some(id => !active(evidence.get(id)))) {
      return endpoint('/relations/' + i);
    }
    if (type === 'checks_rule') {
      const rules = links.get(from) ?? new Set<string>();
      rules.add(to);
      links.set(from, rules);
    }
  }

  for (const [i, report] of reports.entries()) {
    const path = '/scope_reports/' + i;
    const { scope, sources, items } = report;
    if (digest(report.baseline) !== digest(baseline)) {
      return invalid('RELIABILITY_BASELINE_MISMATCH', path + '/baseline', '范围报告与知识修订不符');
    }
    if (!riskById.has(scope.risk) || !domainModels.some(({ namespace, version, digest }) =>
      namespace === scope.domain && version === scope.domain_model.version && digest === scope.domain_model.digest)) {
      return endpoint(path + '/scope');
    }
    if (!Number.isFinite(knowledgeInstant(report.reviewed_at))) {
      return invalid('INVALID_RELIABILITY', path + '/reviewed_at', '范围审核时间无效');
    }
    const sourcesById = index(sources);
    if (sourcesById.size !== sources.length || sources.some(source => {
      const item = evidence.get(source.id);
      return !item || !active(item) || item.revision !== source.revision || item.sha256 !== source.digest;
    })) return endpoint(path + '/sources');
    const expected = new Set(checks.filter(check => {
      const phase = phaseById.get(check.phase)!;
      return phase.scope === scope.id && phase.domain === scope.domain && check.risk === scope.risk &&
        check.template_version === scope.template_version;
    }).map(check => check.id));
    for (const [index, item] of items.entries()) {
      const itemPath = path + '/items/' + index;
      if (!expected.delete(item.check)) return endpoint(itemPath + '/check');
      const ids = item.evidence ?? [];
      const leads = checkById.get(item.check)!.leads;
      if (item.status === 'not_applicable' && (!ids.length ||
        ids.some(id => !sourcesById.has(id) || !leads.some(lead => lead.id === id)))) {
        return invalid('UNSUPPORTED_EXCLUSION', itemPath + '/evidence', '排除检查项须提供可核对的依据');
      }
      if (ids.some(id => !sourcesById.has(id))) return endpoint(itemPath + '/evidence');
      if (item.status === 'verified') {
        const required = links.get(item.check);
        if (!required || item.rules.length !== required.size || item.rules.some(id => !required.has(id)) ||
            !item.rules.every(rule => ids.some(id => evidence.get(id)?.supports.includes(rule))) ||
            !ids.every(id => item.rules.some(rule => evidence.get(id)?.supports.includes(rule)))) {
          return endpoint(itemPath + '/rules');
        }
      }
    }
    if (expected.size) return invalid('INCOMPLETE_SCOPE_REPORT', path + '/items', '范围报告缺少已登记检查项');
  }
}

function assessment(bundle: ReliabilityBundle, report: ScopeReport, now: number) {
  const ref = report.evaluation;
  if (!ref) return { status: 'unverified', reason: 'EVALUATION_MISSING' };
  const result = bundle.evaluations.find(item => item.id === ref.id && item.revision === ref.revision);
  const unavailable = (reason: string) => ({ status: 'unverified', reason, report: ref });
  if (!result) return unavailable('EVALUATION_MISSING');
  if (result.digest !== ref.digest) return { status: 'suspended', reason: 'EVALUATION_DIGEST_MISMATCH', report: ref };
  if (result.project_id !== report.baseline.project_id || digest(result.scope) !== digest(report.scope) ||
      !report.inventory.questions || digest(result.benchmark) !== digest(report.inventory.questions)) {
    return unavailable('EVALUATION_SCOPE_MISMATCH');
  }
  if (result.status === 'suspended') return { status: 'suspended', reason: 'EVALUATION_SUSPENDED', report: ref };
  if (!result.status) return unavailable('EVALUATION_STATUS_MISSING');
  if (result.status !== 'validated') return unavailable('EVALUATION_UNVERIFIED');
  if (now < knowledgeInstant(result.published_at) || now >= knowledgeInstant(result.expires_at)) {
    return unavailable('EVALUATION_OUTSIDE_VALIDITY');
  }
  // 本地导入只能核对版本和内容。授权发布及采用判定由独立评测流程签发。
  return unavailable('EVALUATION_PUBLICATION_UNVERIFIED');
}

function scopeReceipt(bundle: ReliabilityBundle, report: ScopeReport, evidence: Map<string, Evidence>, claims: Map<string, Claim>, now: number) {
  const { scope, items, sources, inventory } = report;
  const checks = index(bundle.checks);
  const applicable = items.filter(item => item.status !== 'not_applicable');
  const verified = applicable.filter(item => {
    // 通用知识的 observed 视角没有可核对的部署、角色和配置绑定。
    if (item.status !== 'verified' || scope.purpose === 'runtime') return false;
    const required = checks.get(item.check)!.evidence_types;
    return item.rules.every(rule => required.every(kind => item.evidence.some(id => {
      const original = evidence.get(id)!;
      return original.supports.includes(rule) && (original.perspective ?? claims.get(rule)!.perspective) === kind;
    })));
  });
  const independent = inventory.independence === 'independent' && applicable.length > 0;
  const covered = new Set(verified.map(item => item.check));
  const gaps = applicable.filter(item => !covered.has(item.check)).map(item => ({
    id: item.check, required: true,
    reason: item.status === 'verified' ? scope.purpose === 'runtime' ? 'RUNTIME_OBSERVATION_REQUIRED' : 'VERIFICATION_INCOMPLETE' : item.status.toUpperCase(),
  }));
  if (!independent) gaps.unshift({ id: scope.id, required: true, reason: 'UNKNOWN_DENOMINATOR' });
  // 现阶段读回审核记录，最终等级和采用权限由后续判定器给出。
  return {
    id: report.id, scope, purpose: scope.purpose, level: 'C', report: reportPin(report), inventory, reviewed_at: report.reviewed_at,
    coverage: { unit: 'check_item', expected: independent ? applicable.length : null, verified: verified.length },
    dimensions: { denominator: independent ? 'met' : 'unknown', evidence: applicable.length && verified.length === applicable.length ? 'met' : 'unknown' },
    items, covered: [...covered], gaps, necessary_rules: [...new Set(items.flatMap(item => item.status === 'verified' ? item.rules : []))],
    evidence: sources.map(source => {
      const { locator, path, source_id, source_version } = evidence.get(source.id)!;
      return { ...source, locator, path, source_id, source_version };
    }),
    more_required: gaps.length > 0,
    assessment: assessment(bundle, report, now),
    may_rely_on_scope: false,
  };
}

export async function readReliability(root: string, file: string, knowledge: Knowledge) {
  const location = 'docs/knowledge/reliability/' + file;
  let raw: unknown;
  try { raw = JSON.parse(await readFile(await canonicalProjectPath(root, location), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { reliability: pendingReliability() };
    return { failure: { status: 'blocked', diagnostics: [{ code: 'INVALID_RELIABILITY', target: location,
      location: '/', message: '无法读取可信回执' }] } };
  }
  const parsed = await parseReliability(raw, location);
  if ('diagnostics' in parsed) return { failure: { status: 'blocked', diagnostics: parsed.diagnostics } };
  if (knowledge.diagnostics.length) return { failure: { status: 'blocked', diagnostics: knowledge.diagnostics } };
  const { bundle } = parsed;
  const failure = validateBundle(bundle, knowledge, location);
  if (failure) return { failure };
  const { version, digest, baseline, risks, phases, checks, relations } = bundle;
  const now = Date.now();
  return {
    scopeReports: bundle.scope_reports,
    reliability: { version, digest, baseline, risks, phases, checks, relations,
      questions: bundle.scope_reports.map(report => scopeReceipt(bundle, report, knowledge.evidence, knowledge.claims, now)) },
  };
}
