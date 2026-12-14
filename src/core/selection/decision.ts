import { digest, knowledgeInstant, object } from '../../schema/knowledge.ts';
import { localEvaluationAuthority } from '../knowledge/evaluation.ts';
import type { PublishedRevision } from '../knowledge/store.ts';
import { readOptional } from '../knowledge/transaction.ts';
import { queryQuestions } from '../orchestration/task-query.ts';
import type { Grant, Item } from './request.ts';

export async function needsDeliveryDecision(root: string, selected: PublishedRevision, latest: PublishedRevision) {
  if (selected.raw.coverage_digest || latest.raw.coverage_digest) return true;
  for (const revision of new Set([selected.raw.revision, latest.raw.revision])) {
    const file = 'docs/knowledge/reliability/' + String(revision).padStart(16, '0') + '.json';
    if (await readOptional(root, file) !== undefined) return true;
  }
  return false;
}

export async function selectionDecisions(root: string, grant: Grant, snapshot: PublishedRevision, latest: PublishedRevision) {
  const authority = await localEvaluationAuthority(root);
  const now = new Date();
  const validAt = knowledgeInstant(grant.valid_at);
  const knownAt = knowledgeInstant(grant.known_at);
  const current = snapshot.digest === latest.digest &&
    validAt <= now.getTime() && knownAt <= now.getTime();
  const decision = async (item: Item) => {
    if (!item.decision || !authority || !current) return;
    const { bundleDigest, domain, ...checks } = item.decision;
    const { questions: [answer], plans: [{ plan }] } = await queryQuestions(root, [{
      id: item.target, text: item.target, purpose: 'delivery', domain, checks,
    }], { project_id: String(snapshot.raw.project_id), revision: grant.revision, digest: snapshot.digest }, {
      subject: grant.role, permissionVersion: grant.digest, records: grant.records, delivery: grant.records,
      cursorKey: new Uint8Array(), checkReports: [{ id: checks.report, bundleDigest }],
      evaluationAuthority: authority, now: () => now,
    });
    if (answer.status !== 'hit' || !answer.confidence?.may_rely_on_scope || plan?.scope.id !== grant.scope ||
        !answer.evidence.some(hit => hit.record.id === item.target) ||
        !plan.byRule.has(item.target) && !(plan.checks.some(({ check }) => check.action === item.target))) return;
    const contains = (period: unknown, at: number) => object(period) && typeof period.from === 'string' &&
      knowledgeInstant(period.from) <= at && (period.to === null || typeof period.to === 'string' && at < knowledgeInstant(period.to));
    if (!plan.review || knowledgeInstant(plan.review.reviewed_at) > knownAt || answer.evidence.some(hit =>
      plan.byRule.has(hit.record.id) && (!contains(hit.record.valid_time, validAt) || !contains(hit.record.record_time, knownAt) ||
        hit.basis?.some(source => [source, ...source.roots ?? []].some(part => knowledgeInstant(part.collected_at) > knownAt))))) return;
    // 生产锁固定采用时使用的授权和报告，读者正文不包含内部回执。
    return digest([item.decision, plan.review?.evaluation, answer.confidence]);
  };
  const stillAuthorized = async () => digest(await localEvaluationAuthority(root) ?? null) === digest(authority ?? null);
  return { decision, stillAuthorized };
}
