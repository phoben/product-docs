import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { digest, knowledgeInstant, object } from '../../schema/knowledge.ts';
import { reportPin, validateEvaluationReport, type EvaluationReport, type ReliabilityBaseline, type ReliabilityScope, type Risk,
  type ScopeReport } from '../../schema/reliability.ts';

export type EvaluationAuthority = {
  version: 1;
  host?: ReliabilityScope['host'];
  entries: readonly {
    baseline: ReliabilityBaseline;
    scope_digest: string;
    report: unknown;
    visibility?: 'reference' | 'restricted';
    review_digest?: string;
    suspension?: { reason: 'CRITICAL_EVALUATION_FINDING' | 'EVALUATION_WITHDRAWN'; digest: string; trigger?: string };
  }[];
};

// 本机独立评测入口通过项目目录之外的受控文件授予信任。请求输入和项目资料都不能授予信任。
export async function localEvaluationAuthority(root: string): Promise<EvaluationAuthority | undefined> {
  const value = await readExternalAuthority(root, process.env.ONTOWICK_EVALUATION_TRUST);
  return object(value) && value.version === 1 && Array.isArray(value.entries) ? value as EvaluationAuthority : undefined;
}

export async function readExternalAuthority(root: string, file?: string): Promise<unknown> {
  if (!file || !isAbsolute(file)) return;
  try {
    const target = await realpath(file);
    const fromRoot = relative(await realpath(root), target);
    if (fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot)) return;
    return JSON.parse(await readFile(target, 'utf8'));
  } catch { return undefined; }
}

type Assessment = { status: 'validated' | 'unverified' | 'suspended'; reason: string;
  report?: ReturnType<typeof reportPin>; calibration?: EvaluationReport['calibration'] };

export async function assessEvaluation(authority: unknown, review: ScopeReport | undefined, risk: Risk | undefined,
  at: number, declaredHost?: string, current?: EvaluationAuthority,
  activeModel = process.env.ONTOWICK_EVALUATION_ACTIVE_MODEL): Promise<Assessment> {
  const unverified = (reason: string): Assessment => ({ status: 'unverified', reason });
  if (!review || !risk) return unverified('EVALUATION_UNAVAILABLE');
  if (!object(authority) || authority.version !== 1 || !Array.isArray(authority.entries)) {
    return unverified('EVALUATION_PUBLICATION_UNVERIFIED');
  }
  const { baseline, scope } = review;
  const scopeDigest = digest([scope, risk]);
  const withinScope = (entry: unknown): entry is EvaluationAuthority['entries'][number] =>
    object(entry) && object(entry.baseline) && entry.baseline.project_id === baseline.project_id && entry.scope_digest === scopeDigest;
  const managed = current?.entries.filter(entry =>
    withinScope(entry) && (entry.review_digest !== undefined || entry.suspension !== undefined)) ?? [];
  if (current !== authority && (managed.length > 1 || managed.some(entry => entry.suspension !== undefined))) {
    return { status: 'suspended', reason: 'EVALUATION_SUSPENDED' };
  }
  if (scope.host && (digest(scope.host) !== digest(authority.host ?? null) || declaredHost && scope.host.id !== declaredHost ||
      activeModel && scope.host.model !== activeModel)) {
    return unverified('EVALUATION_HOST_MISMATCH');
  }
  const matching = authority.entries.filter(withinScope);
  if (!matching.length) return unverified('EVALUATION_MISSING');
  if (matching.length !== 1) return { status: 'suspended', reason: 'EVALUATION_AUTHORITY_CONFLICT' };
  const entry = matching[0];
  if (current !== authority && (managed.length || entry.review_digest !== undefined) &&
      !managed.some(active => digest([active.report, active.review_digest, active.baseline]) ===
        digest([entry.report, entry.review_digest, entry.baseline]))) return unverified('EVALUATION_VERSION_MISMATCH');
  if (entry.suspension !== undefined) {
    const reason = object(entry.suspension) && entry.suspension.reason === 'CRITICAL_EVALUATION_FINDING'
      ? 'CRITICAL_EVALUATION_FINDING' : 'EVALUATION_SUSPENDED';
    return { status: 'suspended', reason };
  }
  const report = await validateEvaluationReport(entry.report);
  if (!report || (entry.visibility !== undefined && entry.visibility !== 'reference' && entry.visibility !== 'restricted')) {
    return unverified('EVALUATION_FIELDS_INCOMPLETE');
  }
  const { digest: reportedDigest, ...body } = report;
  const reference = entry.visibility === undefined || entry.visibility === 'reference' ? { report: reportPin(report) } : {};
  const suspended = (reason: string): Assessment => ({ status: 'suspended', reason, ...reference });
  if (digest(body) !== reportedDigest) return { status: 'suspended', reason: 'EVALUATION_DIGEST_MISMATCH' };
  if (report.project_id !== baseline.project_id || digest(report.scope) !== digest(scope)) {
    return unverified('EVALUATION_SCOPE_MISMATCH');
  }
  const { samples, adjudicated, critical_false_accepts, false_rejects } = report.statistics;
  if (report.status === 'suspended' || critical_false_accepts > 0) return suspended('EVALUATION_SUSPENDED');
  // 当前查询和第一层判定支持版本 1。评测和范围报告自报同一个未知版本也不能获得采用权限。
  const matchesPin = review.evaluation && report.id === review.evaluation.id && report.revision === review.evaluation.revision;
  const matchesManagedReview = !review.evaluation && entry.review_digest === review.digest && report.review_digest === review.digest;
  if (scope.judge_version !== '1' || scope.retrieval_version !== '1' || digest(entry.baseline) !== digest(baseline) ||
    !(matchesPin || matchesManagedReview) ||
    !review.inventory.questions || digest(report.benchmark) !== digest(review.inventory.questions)) {
    return unverified('EVALUATION_VERSION_MISMATCH');
  }
  if (review.evaluation && reportedDigest !== review.evaluation.digest) return suspended('EVALUATION_DIGEST_MISMATCH');
  const opened = knowledgeInstant(report.published_at), expires = knowledgeInstant(report.expires_at);
  if (!(opened <= at && at < expires)) return { ...unverified('EVALUATION_OUTSIDE_VALIDITY'), ...reference };
  if (report.status !== 'validated' || ![samples, adjudicated, false_rejects].every(Number.isSafeInteger) ||
    adjudicated < 1 || adjudicated > samples || false_rejects > adjudicated) {
    return { ...unverified('EVALUATION_UNVERIFIED'), ...reference };
  }
  const calibration = reference.report && report.calibration && report.summary_digest && matchesManagedReview &&
    scope.host && activeModel === scope.host.model && digest(scope.host) === digest(current?.host ?? null) &&
    report.calibration.holdout_direct <= adjudicated ? report.calibration : undefined;
  return { status: 'validated', reason: 'EVALUATION_VALIDATED', ...reference, ...(calibration && { calibration }) };
}

export function reuseDecision(level: 'A' | 'B' | 'C' | 'D', assessment: Assessment, purpose: string) {
  const may_rely_on_scope = level === 'A' && assessment.status === 'validated';
  const { calibration, ...status } = assessment;
  const next_action = assessment.status === 'suspended'
    ? level === 'D' ? '暂停直接采用。独立核对冲突或失效依据，登记裁定并重新评测。'
      : '暂停直接采用。独立核对当前范围的原件与必要检查，保留发现并等待重新评测。'
    : level !== 'A' ? undefined
    : !may_rely_on_scope ? '先独立核对本次操作所需的关键原件，缺证时继续补查。'
    : purpose === 'development' ? '可复用已验证范围的知识。修改代码后仍需执行必要回归并记录结果。'
    : '可复用已验证范围的结论及其适用条件。';
  return { assessment: may_rely_on_scope && calibration ? { ...status, calibration } : status,
    may_rely_on_scope, ...(next_action ? { next_action } : {}) };
}
