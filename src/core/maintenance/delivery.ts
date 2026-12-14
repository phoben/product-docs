import { digest } from '../../schema/knowledge.ts';
import { deliverySummaryPreference } from '../config.ts';
import { readMaintenancePublicationStatus } from '../knowledge/investigation.ts';
import { readOptional, writeJsonOnce } from '../knowledge/transaction.ts';
import { readMaintenanceAuthorization, withMaintenanceAuthorization } from './authorization.ts';
import { closeoutAccess, type MaintenanceCloseoutBatch } from './closeout.ts';
import { findMaintenanceRelease } from './publication.ts';
import { readMaintenanceVerification } from './verification.ts';

type Publication = Extract<Awaited<ReturnType<typeof readMaintenancePublicationStatus>>, { status: 'published' }>;

export async function maintenanceDelivery(root: string, batch: MaintenanceCloseoutBatch) {
  const processing: string[] = [];
  const submitted: string[] = [];
  const awaiting_review: string[] = [];
  const awaiting_decision: string[] = [];
  const blocked: string[] = [];
  const published: Publication[] = [];
  for (const item of batch.items) {
    if (!item.request) {
      if (item.status === 'awaiting_review') awaiting_decision.push(item.id);
      if (item.status === 'blocked') blocked.push(item.id);
      continue;
    }
    const verification = await readMaintenanceVerification(root, batch.id, item.request.id, true);
    if (verification.status === 'blocked') continue;
    if (verification.status !== 'submitted') {
      processing.push(item.id);
      continue;
    }
    const release = await readMaintenancePublicationStatus(root, verification.receipt_id, true);
    if (release.status === 'published' && 'knowledge_digest' in release) published.push(release);
    else if (release.status === 'submitted') submitted.push(item.id);
    else if (release.status === 'awaiting_review') awaiting_review.push(item.id);
    else blocked.push(item.id);
  }
  return { processing, submitted, awaiting_review, awaiting_decision, blocked, published,
    published_count: new Set(published.map(release => release.knowledge_digest)).size,
    current: [...new Set(published.filter(release => release.current).map(release => release.knowledge_digest))] };
}

type Authorization = Awaited<ReturnType<typeof readMaintenanceAuthorization>>;
const presentationId = (batch: Pick<MaintenanceCloseoutBatch, 'id' | 'receipt'>) => digest([batch.id, batch.receipt.digest]);
const presentationPath = (id: string, status: 'generated' | 'displayed') => `.product-docs/maintenance/closeout/presentation/${id}-${status}.json`;
const canPresent = (authorization: Authorization) => authorization.status === 'active' && authorization.policy.mode === 'closeout' &&
  authorization.policy.actions.includes('dispatch');

function presentationAccess(batch: MaintenanceCloseoutBatch, model: string | undefined, authorization: Authorization) {
  if (!canPresent(authorization)) return;
  return batch.items.map(item => closeoutAccess(item, model, authorization)).find(access => access !== undefined);
}

export async function maintenancePresentationDisplayed(root: string, batch: Pick<MaintenanceCloseoutBatch, 'id' | 'receipt'>) {
  const id = presentationId(batch);
  const displayed = await readOptional(root, presentationPath(id, 'displayed'));
  return displayed !== undefined && displayed === await readOptional(root, presentationPath(id, 'generated'));
}

/** 启动只核对请求和正式发布记录，当前有效性由显式交付状态查询检查。 */
export async function maintenanceRecoveryPending(root: string, batch: MaintenanceCloseoutBatch, item: MaintenanceCloseoutBatch['items'][number]) {
  if (!item.request) return true;
  const verification = await readMaintenanceVerification(root, batch.id, item.request.id, true);
  if (verification.status === 'blocked') return false;
  if (verification.status !== 'submitted') return true;
  const release = await findMaintenanceRelease(root, { project_id: batch.project_id, worktree_id: batch.worktree_id,
    batch_id: batch.id, request_id: item.request.id, receipt_id: verification.receipt_id });
  return !release.failure && !release.report;
}

function summary(view: Awaited<ReturnType<typeof maintenanceDelivery>>, showCounts: boolean) {
  const progress = [
    [view.processing.length, '项处理中'], [view.submitted.length, '项查证已提交'],
    [view.awaiting_review.length, '项待独立审核'], [view.published_count, '个修订已正式发布'],
  ].filter(([count]) => count).map(([count, label]) => `${count} ${label}`);
  if (view.published_count) progress.push(`${view.current.length} 个修订当前有效`);
  const risks = [
    [view.awaiting_decision.length, '项待决定'], [view.blocked.length, '项待补查'],
    [view.published.filter(release => release.pending_checks.length > 0).length, '个发布范围仍有待核实事项'],
  ].filter(([count]) => count).map(([count, label]) => `${count} ${label}`);
  return [showCounts && progress.length ? `知识维护：${progress.join('，')}。` : '', risks.length ? `仍有 ${risks.join('，')}。` : ''].filter(Boolean);
}

export async function maintenancePresentation(root: string, batch: MaintenanceCloseoutBatch, model: string | undefined,
  authorization: Authorization, view: Awaited<ReturnType<typeof maintenanceDelivery>>, generate: boolean) {
  const access = presentationAccess(batch, model, authorization);
  const mode = await deliverySummaryPreference(root);
  if (!access || mode === 'off') return;
  const id = presentationId(batch);
  const path = presentationPath(id, 'generated');
  const stored = await readOptional(root, path);
  const binding = { id, authorization: access.authorization };
  if (stored !== undefined) {
    if (digest(JSON.parse(stored)) !== digest(binding)) return;
    const status = await maintenancePresentationDisplayed(root, batch) ? 'displayed' : 'generated';
    return { id, status, summary: [] };
  }
  if (!generate) return;
  const lines = summary(view, mode === 'helpful');
  if (!lines.length) return;
  const result = await withMaintenanceAuthorization(root, access, () => writeJsonOnce(root, path, binding));
  if (result.status === 'allowed' && result.value) return { id, status: 'generated', summary: lines };
}

export async function acknowledgeMaintenancePresentation(root: string, batch: MaintenanceCloseoutBatch, model: string | undefined, id: string) {
  const access = presentationAccess(batch, model, await readMaintenanceAuthorization(root));
  if (!access || await deliverySummaryPreference(root) === 'off') return { status: 'blocked', code: 'CLOSEOUT_PRESENTATION_UNAVAILABLE' };
  if (id !== presentationId(batch)) return { status: 'blocked', code: 'CLOSEOUT_PRESENTATION_INVALID' };
  const result = await withMaintenanceAuthorization(root, access, async () => {
    const stored = await readOptional(root, presentationPath(id, 'generated'));
    const binding = { id, authorization: access.authorization };
    if (stored === undefined || digest(JSON.parse(stored)) !== digest(binding)) return false;
    await writeJsonOnce(root, presentationPath(id, 'displayed'), binding);
    return true;
  });
  return result.status === 'allowed' && result.value
    ? { status: 'completed', presentation: { id, status: 'displayed', summary: [] } }
    : { status: 'blocked', code: 'CLOSEOUT_PRESENTATION_UNAVAILABLE' };
}
