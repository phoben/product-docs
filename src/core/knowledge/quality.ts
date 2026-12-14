import { readFile } from 'node:fs/promises';
import { digest, object, validateKnowledge, type Claim } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { compareReceiptRules, type ReceiptRule } from './decisions.ts';

export type QualityStage = 'development' | 'candidate' | 'delivery';
type QualityLevel = 'warning' | 'error' | 'blocked';
type Finding = {
  code: string; object: string; location: string; expected: string; actual: string;
  related?: unknown;
};

export const currentQualityVersion = '2.0';
const settingPath = '.product-docs/quality/check-set.json';
const checks: Record<string, [string, string, string]> = {
  MISSING_TARGET: ['target-presence', '独立清单中的对象存在', '按范围清单补查对象'],
  MISSING_TYPE: ['object-type', '声明对象类型', '按应检对象核对类型'],
  MISSING_BASIS: ['ratio-basis', '声明比例计算基数', '向规则负责人确认计算基数'],
  EVIDENCE_MISSING: ['evidence-link', '引用可解析到依据', '按依据编号找回原件'],
  RULE_CONFLICT: ['rule-overlap', '同一适用范围内的唯一上限一致', '核对交集和双方依据'],
  STALE_EVIDENCE: ['evidence-current', '依据覆盖固定来源版本', '保留历史依据并采集当前原件'],
};

function versionPin(version: string, stage: QualityStage) {
  if (version !== '1.0' && version !== currentQualityVersion) throw new Error('无法加载该版本的检查集');
  const rules = [
    ...Object.entries(checks).map(([code, [id, expected, follow_up]]) =>
      ({ code, id, version: code === 'RULE_CONFLICT' ? version : '1.0', expected, follow_up })),
    { code: '*', id: 'knowledge-contract', version: '1.0', expected: '符合知识格式和引用约定', follow_up: '按对象和位置核对' },
    ...(stage === 'development' ? [] : [{ code: 'SCOPE_REVIEW', id: 'scope-review', version: '2.0',
      expected: '符合独立盘点、必要关系、能力问题与所需的运行核验', follow_up: '按问题、线索、必要关系或操作编号补查' }]),
  ];
  return { version, stage, digest: digest({ version, stage, rules }), rules };
}

export async function loadQualityVersion(root: string) {
  let raw: string;
  try {
    raw = await readFile(await canonicalProjectPath(root, settingPath), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return currentQualityVersion;
    throw error;
  }
  const data: unknown = JSON.parse(raw);
  if (!object(data) || typeof data.version !== 'string' || Object.keys(data).length !== 1) {
    throw new Error('检查集配置须仅登记版本');
  }
  return data.version;
}

export async function qualityCheckPin(root: string, target: QualityStage = 'development') {
  const { version, stage, digest } = versionPin(await loadQualityVersion(root), target);
  return { version, stage, digest };
}

type Validation = Awaited<ReturnType<typeof validateKnowledge>>;

function receiptRule(claim: Claim, validation: Validation, definition: string): ReceiptRule | undefined {
  if (!validation.normalized.has(claim.id) || claim.perspective === 'observed' ||
      claim.lifecycle !== 'active' || !('from' in claim.valid_time) || !object(claim.value)) return;
  const { amount, unit, base } = claim.value;
  const { warehouse, supplier, role, configuration } = claim.conditions;
  const { aggregation, quantity_unit, rounding, comparison } = object(claim.calculation) ? claim.calculation : {};
  if (typeof amount !== 'string' || (unit !== 'percent' && unit !== 'ratio') || base !== 'ordered_quantity' ||
      typeof warehouse !== 'string' || (aggregation !== 'order_cumulative' && aggregation !== 'per_receipt') ||
      typeof quantity_unit !== 'string' || (rounding !== 'floor' && rounding !== 'exact') ||
      (comparison !== '<=' && comparison !== '<')) return;
  const qualifier = (value: unknown): ReceiptRule['scope']['supplier'] => {
    if (typeof value === 'string') return value;
    if (value === undefined) return { mode: 'any' };
    if (object(value) && (value.mode === 'any' || value.mode === 'not_applicable')) return { mode: value.mode };
    return { mode: 'unknown' };
  };
  const evidence = validation.evidenceTraces.get(claim.id)?.links
    .filter(link => link.relation === 'supports' && link.perspective === claim.perspective).flatMap(link => link.roots) ?? [];
  return { id: claim.key, revision: claim.revision, subject: claim.subject, predicate: claim.predicate, definition,
    perspective: claim.perspective, amount, unit, basis: base, aggregation, quantity_unit, rounding, comparison, evidence,
    scope: { warehouse, supplier: qualifier(supplier), role: qualifier(role), configuration: qualifier(configuration), time: claim.valid_time } };
}

function ruleConflicts(validation: Validation, version: string): Finding[] {
  const groups = new Map<string, ReceiptRule[]>();
  const findings: Finding[] = [];
  for (const claim of validation.claims.values()) {
    if (claim.record_time.to !== null || validation.diagnostics.some(issue => issue.target === claim.key || issue.target === claim.id ||
      issue.affected_claims?.includes(claim.id))) continue;
    const { warehouse, supplier, role, configuration, ...other } = claim.conditions;
    const definition = digest({ models: claim.model_versions, other });
    const rule = receiptRule(claim, validation, definition);
    if (!rule) continue;
    const key = digest([rule.subject, rule.perspective, definition]);
    const group = groups.get(key) ?? [];
    for (const previous of group) {
      const result = compareReceiptRules(previous, rule);
      if (result.status !== 'conflict') continue;
      findings.push({ code: result.code, object: rule.id, location: '/conditions', expected: checks.RULE_CONFLICT[1],
        actual: result.claims.map(item => item.amount + ' ' + item.unit).join(' / '),
        related: version === '1.0' ? { claims: result.claims, intersection: result.intersection } : {
          claims: result.claims, intersection: result.intersection, evidence: result.refs.map(({ id, evidence }) =>
            ({ object: id, sources: evidence.map(({ id, source_version }) => ({ id, source_version })) })),
        } });
    }
    group.push(rule);
    groups.set(key, group);
  }
  return findings;
}

export async function checkKnowledgeQuality<Review extends { passed: boolean }>(root: string, raw: unknown, stage: QualityStage, options: {
  version?: string; sources?: Record<string, string>; evidenceFiles?: boolean; scope?: string; bindings?: unknown;
  review?: (version: string) => Promise<Review>;
} = {}) {
  try {
    const pin = versionPin(options.version ?? await loadQualityVersion(root), stage);
    const validation = await validateKnowledge(root, raw, { verifyEvidenceFiles: options.evidenceFiles ?? true });
    const findings: Finding[] = validation.diagnostics.map(issue => ({ code: issue.code, object: issue.target,
      location: issue.location, expected: (checks[issue.code] ?? [null, '通过知识格式和引用校验'])[1], actual: issue.message }));
    for (const claim of validation.claims.values()) {
      if (claim.lifecycle !== 'active' || claim.record_time.to !== null) continue;
      for (const evidence of validation.evidenceTraces.get(claim.id)?.roots ?? []) {
        const version = options.sources && Object.hasOwn(options.sources, evidence.source_id) ? options.sources[evidence.source_id] : undefined;
        if (version !== undefined && evidence.source_version !== version) findings.push({ code: 'STALE_EVIDENCE', object: claim.key,
          location: '/evidence_ids', expected: version, actual: evidence.source_version,
          related: { id: evidence.id, source_id: evidence.source_id, locator: evidence.locator } });
      }
    }
    findings.push(...ruleConflicts(validation, pin.version));
    const review = await options.review?.(pin.version);
    if (review && !review.passed) findings.push({ code: 'SCOPE_REVIEW', object: options.scope ?? 'scope',
      location: '/scope', expected: '独立审核通过', actual: '存在未通过项目' });
    const diagnostics = findings.map(item => {
      const check = pin.rules.find(rule => rule.code === item.code) ?? pin.rules.find(rule => rule.code === '*')!;
      const level: QualityLevel = item.code === 'STALE_EVIDENCE' ? 'blocked' :
        item.code === 'RULE_CONFLICT' && stage === 'development' ? 'warning' : 'error';
      return { ...item, check_id: check.id, version: check.version, level, follow_up: check.follow_up };
    });
    const state = diagnostics.some(item => item.level === 'blocked') ? 'blocked' :
      diagnostics.some(item => item.level === 'error') ? 'failed' : 'passed';
    return { status: state, check_set: pin, diagnostics, review,
      ...(state === 'passed' ? { receipt: digest({ set: pin.digest, knowledge: raw, scope: options.scope ?? null,
        sources: options.sources ?? {}, bindings: options.bindings ?? null }) } : {}) } as const;
  } catch {
    return { status: 'blocked', code: 'CHECKER_UNAVAILABLE', stage, follow_up: '恢复受支持的检查集配置和检查器，再运行原命令' } as const;
  }
}
