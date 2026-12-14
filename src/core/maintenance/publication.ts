import { digest, object } from '../../schema/knowledge.ts';
import type { RunRecord } from '../runs.ts';
import { assessCoverage, readCoverage } from '../knowledge/coverage.ts';
import { queryRevisions } from '../knowledge/store.ts';
import { readMaintenanceCloseout } from './closeout.ts';
import { readMaintenanceAuthorization } from './authorization.ts';
import { readMaintenanceVerification, withMaintenanceCandidate, type MaintenanceCandidate } from './verification.ts';

export type MaintenancePublication = Pick<MaintenanceCandidate, 'project_id' | 'worktree_id' | 'batch_id' | 'request_id' | 'receipt_id'>;

export function maintenancePublication(candidate: MaintenanceCandidate): MaintenancePublication {
  const { project_id, worktree_id, batch_id, request_id, receipt_id } = candidate;
  return { project_id, worktree_id, batch_id, request_id, receipt_id };
}

export function publicationBlocked(code: string, follow_up: string) {
  return { status: 'blocked' as const, code, follow_up };
}

export function reviewRequired() {
  return publicationBlocked('MAINTENANCE_REVIEW_REQUIRED', '请由项目可信审核人使用固定查证回执和独立问题集提交范围审核');
}

export async function unboundMaintenanceGate(root: string, scope: string, project?: unknown) {
  const result = await readMaintenanceCloseout(root);
  if (!('batches' in result)) return;
  for (const batch of result.batches ?? []) {
    const item = batch.items.find(item => item.scope_id === scope && (!project || batch.project_id === project));
    if (!item) continue;
    if (item.reason === 'test_evidence_required') return publicationBlocked('MAINTENANCE_TEST_EVIDENCE_REQUIRED',
      '先在正式收尾补齐涉及规则的关键测试');
    if (!item.request) return reviewRequired();
    const value = await readMaintenanceVerification(root, batch.id, item.request.id);
    if (value.status === 'blocked') return { ...reviewRequired(), code: value.code };
    if (value.status !== 'submitted') return publicationBlocked('MAINTENANCE_VERIFICATION_REQUIRED', '等待固定范围的独立查证回执');
    if (!value.receipt_id) return reviewRequired();
    return withMaintenanceCandidate(root, value.receipt_id, 'read', async ({ candidate, required_tests, sourceCurrent }) =>
      !await sourceCurrent() ? sourceChanged() : checkTestEvidence(candidate, required_tests) ?? reviewRequired());
  }
}

export function checkTestEvidence(candidate: MaintenanceCandidate, required: string[]) {
  const missing = required.filter(id => !candidate.result.tests.some(test => test.evidence_id === id && test.result === 'passed'));
  if (!required.length || missing.length) return {
    ...publicationBlocked('MAINTENANCE_TEST_EVIDENCE_REQUIRED', '补齐正式收尾登记的关键测试，在固定来源重新查证后再提交审核'),
    missing_tests: missing,
  };
}

export function checkMaintenanceRun(candidate: MaintenanceCandidate, run: RunRecord) {
  return candidate.source.changes.every(change =>
    run.task.source_versions?.[change.source_id] === change.source_version);
}

export function matchesMaintenanceFindings(candidate: MaintenanceCandidate, run: RunRecord, findings: unknown[]) {
  return candidate.source.changes.filter(change => change.after !== null).every(change => {
    const file = run.sources.find(source => source.source_id === change.source_id)?.files.find(file => file.path === change.source_path);
    const lines = file?.content?.split(/\r\n|\n|\r/u);
    if (file?.hash !== change.after || !lines) return false;
    const citations = candidate.result.citations.filter(item => item.path === change.path && item.version === 'after');
    return findings.filter(object).filter(finding => finding.state === 'supported')
      .flatMap(finding => finding.sources as Record<string, unknown>[]).some(source =>
        source.source_id === change.source_id && source.path === change.source_path && typeof source.locator === 'string' &&
        citations.some(citation => lines[citation.line - 1]?.includes(source.locator as string)));
  });
}

// 只读已切换的修订。暂存的覆盖报告不参与状态判断或发布去重。
export async function findMaintenanceRelease(root: string, binding: MaintenancePublication) {
  const revisions = await queryRevisions(root, true);
  if (revisions.failure && revisions.failure.diagnostics[0]?.code !== 'KNOWLEDGE_NOT_FOUND') return { failure: revisions.failure };
  const history = revisions.snapshots ?? [];
  for (const revision of history) {
    const coverage = await readCoverage(root, revision);
    const report = coverage?.reports.find(report => report.maintenance?.receipt_id === binding.receipt_id &&
      digest(report.maintenance) === digest(binding));
    if (report) return { revision, report, latest: history.at(-1)! };
  }
  return {};
}

export async function maintenancePublicationStatus(root: string, receipt: string,
  reviewState: (candidate: MaintenanceCandidate) => Promise<'submitted' | 'awaiting_review' | 'blocked'>, readOnly = false) {
  return withMaintenanceCandidate(root, receipt, 'read', async ({ candidate, required_tests, sourceCurrent }) => {
    const binding = maintenancePublication(candidate);
    const { failure, revision, report, latest } = await findMaintenanceRelease(root, binding);
    if (failure) return failure;
    const pending_checks = candidate.result.pending;
    if (report) {
      const currentCoverage = await sourceCurrent() ? await assessCoverage(root, latest, Date.now(), true) : undefined;
      return { status: 'published' as const, ...binding, scope: report.scope, knowledge_revision: revision.raw.revision,
        knowledge_digest: revision.digest, publication_receipt: report.quality.receipt, pending_checks,
        current: !!currentCoverage?.reports.some(item => item.quality.receipt === report.quality.receipt &&
          !currentCoverage.stale.has(item.scope)) };
    }
    if (!await sourceCurrent()) return { ...sourceChanged(), ...binding };
    const tests = checkTestEvidence(candidate, required_tests);
    if (tests) return { ...tests, ...binding };
    const status = await reviewState(candidate);
    if (status === 'blocked') return { ...publicationBlocked('MAINTENANCE_REVIEW_BLOCKED', '运行 knowledge check 查看具体审核缺口'),
      ...binding, pending_checks };
    if (status === 'awaiting_review') {
      const authorization = await readMaintenanceAuthorization(root);
      if (authorization.status === 'active' && !authorization.policy.actions.includes('publish')) return {
        ...publicationBlocked('action_not_allowed', '请由项目负责人核对并授予发布权限，再按新授权重新登记维护任务'),
        ...binding, pending_checks,
      };
    }
    return { status, ...binding, pending_checks };
  }, readOnly);
}

export function sourceChanged() {
  return publicationBlocked('MAINTENANCE_SOURCE_CHANGED', '恢复原工作树与分支并核对原件，或按当前来源重新收尾和查证');
}
