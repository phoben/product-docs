import { randomUUID } from 'node:crypto';
import { mkdir, rm, rmdir } from 'node:fs/promises';
import { object } from '../../schema/knowledge.ts';
import { blocked, prepareRelease } from './distribution.ts';
import { readProjectJson, writeProjectJson } from './distribution-state.ts';
import { ragPolicyConfigured, readRagReaderPolicy, policyAllowsRelease } from './reader-policy.ts';
import { currentPointerPath } from './ragflow.ts';
import { readOptional } from '../knowledge/transaction.ts';
import { canonicalProjectPath } from '../paths.ts';
import { withWriteOnceLock } from '../knowledge/write-once-lock.ts';

const configFile = '.product-docs/rag-feedback.json';
const ledgerFile = '.product-docs/rag-feedback/ledger.json';
const categories = ['no_hit', 'repeated_clarification', 'correction'] as const;
type Category = typeof categories[number];
type FeedbackItem = {
  id: string; category: Category; project: string; scope: string; role: string;
  knowledge_revision: number; permission_version: string; subject: string;
  association?: { target?: string; reference?: string }; recorded_at: string;
  review?: { decision: 'accept' | 'reject'; reason: string; reviewed_at: string };
};

export async function feedbackEnabled(root: string) {
  try {
    const value = await readProjectJson(root, configFile);
    return object(value) && value.version === 1 && value.enabled === true;
  } catch {
    return false;
  }
}

function publicItem(value: unknown): FeedbackItem | undefined {
  if (!object(value) || typeof value.id !== 'string' || !categories.includes(value.category as Category) ||
      typeof value.project !== 'string' || typeof value.scope !== 'string' || typeof value.role !== 'string' ||
      !Number.isSafeInteger(value.knowledge_revision) || typeof value.permission_version !== 'string' ||
      typeof value.recorded_at !== 'string') return;
  const association = object(value.association) ? {
    ...(typeof value.association.target === 'string' ? { target: value.association.target } : {}),
    ...(typeof value.association.reference === 'string' ? { reference: value.association.reference } : {}),
  } : undefined;
  const review = object(value.review) && (value.review.decision === 'accept' || value.review.decision === 'reject') &&
    typeof value.review.reason === 'string' && typeof value.review.reviewed_at === 'string'
    ? { decision: value.review.decision as 'accept' | 'reject', reason: value.review.reason, reviewed_at: value.review.reviewed_at } : undefined;
  return {
    id: value.id, category: value.category as Category, project: value.project, scope: value.scope, role: value.role,
    knowledge_revision: value.knowledge_revision as number, permission_version: value.permission_version,
    subject: typeof value.subject === 'string' ? value.subject : 'unknown',
    ...(association && (association.target || association.reference) ? { association } : {}),
    recorded_at: value.recorded_at, ...(review ? { review } : {}),
  };
}

async function readLedger(root: string): Promise<FeedbackItem[]> {
  const text = await readOptional(root, ledgerFile);
  if (text === undefined) return [];
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error('RAG_FEEDBACK_LEDGER_CORRUPT'); }
  if (!object(value) || value.version !== 1 || !Array.isArray(value.items)) throw new Error('RAG_FEEDBACK_LEDGER_CORRUPT');
  const items = value.items.map(publicItem);
  if (items.some(item => !item)) throw new Error('RAG_FEEDBACK_LEDGER_CORRUPT');
  return items as FeedbackItem[];
}

async function withFeedbackLock<T>(root: string, operation: () => Promise<T>) {
  const parent = '.product-docs/rag-feedback';
  await mkdir(await canonicalProjectPath(root, parent), { recursive: true });
  const until = Date.now() + 20000;
  for (;;) {
    const id = randomUUID();
    const staging = parent + '/' + id + '.claim';
    const stagingPath = await canonicalProjectPath(root, staging);
    const owner = 'owner-' + process.pid + '-' + id;
    await mkdir(stagingPath);
    try {
      return await withWriteOnceLock(root, ledgerFile, staging, owner, operation);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('只写一次') || Date.now() >= until) throw error;
    } finally {
      await rm(await canonicalProjectPath(root, staging + '/' + owner), { force: true });
      try { await rmdir(stagingPath); }
      catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanup; }
    }
  }
}

async function currentRelease(root: string) {
  const preview = await prepareRelease(root);
  if (preview.status !== 'ready') return undefined;
  const pointerText = await readOptional(root, currentPointerPath(preview.config));
  if (!pointerText) return undefined;
  const pointer: unknown = JSON.parse(pointerText);
  if (!object(pointer) || typeof pointer.receipt !== 'string' || typeof pointer.directory !== 'string') return undefined;
  const receiptText = await readOptional(root, pointer.receipt);
  if (!receiptText) return undefined;
  const indexed: unknown = JSON.parse(receiptText);
  if (!object(indexed)) return undefined;
  return { preview, indexed, receipt: pointer.receipt, directory: await canonicalProjectPath(root, pointer.directory) };
}

function validCategory(value: unknown): value is Category {
  return typeof value === 'string' && categories.includes(value as Category);
}

export async function submitRagFeedback(root: string, input: unknown) {
  if (!await feedbackEnabled(root)) return blocked('RAG_FEEDBACK_DISABLED');
  if (!ragPolicyConfigured()) return blocked('RAG_FEEDBACK_UNAUTHORIZED');
  if (!object(input) || !validCategory(input.category) ||
      input.question !== undefined && (typeof input.question !== 'string' || input.question.length > 600)) {
    return blocked('RAG_FEEDBACK_INVALID');
  }
  const current = await currentRelease(root);
  if (!current) return blocked('RAG_FEEDBACK_UNAUTHORIZED');
  let policy;
  try { policy = await readRagReaderPolicy(current.directory); }
  catch { return blocked('RAG_FEEDBACK_UNAUTHORIZED'); }
  const indexed = {
    seal: String(current.indexed.seal ?? ''), manifest_digest: String(current.indexed.manifest_digest ?? ''),
    dataset: String(current.indexed.dataset ?? ''), document: String(current.indexed.document ?? ''),
    knowledge_revision: Number(current.indexed.knowledge_revision),
  };
  if (!policyAllowsRelease(policy, current.preview.manifest, indexed)) return blocked('RAG_FEEDBACK_UNAUTHORIZED');
  const association = object(input.association) ? input.association : undefined;
  const allowedTargets = new Set(current.preview.config.items.map(item => item.target));
  const allowedRefs = new Set(current.preview.entries.map(entry => entry.reference));
  const target = typeof association?.target === 'string' ? association.target : undefined;
  const reference = typeof association?.reference === 'string' ? association.reference : undefined;
  if (target && !allowedTargets.has(target) || reference && !allowedRefs.has(reference)) {
    return blocked('RAG_FEEDBACK_SCOPE_UNCONFIRMED');
  }
  try {
    return await withFeedbackLock(root, async () => {
      const items = await readLedger(root);
      const item: FeedbackItem = {
        id: 'fb-' + randomUUID(), category: input.category as Category, project: current.preview.manifest.project,
        scope: current.preview.manifest.scope, role: current.preview.manifest.role,
        knowledge_revision: current.preview.manifest.knowledge_revision, permission_version: policy.permissionVersion,
        subject: policy.subject,
        ...(target || reference ? { association: { ...(target ? { target } : {}), ...(reference ? { reference } : {}) } } : {}),
        recorded_at: new Date().toISOString(),
      };
      items.push(item);
      await writeProjectJson(root, ledgerFile, { version: 1, items });
      return { status: 'completed' as const, id: item.id, category: item.category, stored: 'minimal' as const };
    });
  } catch (error) {
    if ((error as Error).message === 'RAG_FEEDBACK_LEDGER_CORRUPT') return blocked('RAG_FEEDBACK_LEDGER_CORRUPT');
    throw error;
  }
}

export async function reviewRagFeedback(root: string, input: unknown) {
  if (!object(input) || typeof input.id !== 'string' || (input.decision !== 'accept' && input.decision !== 'reject') ||
      typeof input.reason !== 'string' || !input.reason.trim()) {
    return blocked('RAG_FEEDBACK_REVIEW_INVALID');
  }
  const id = input.id;
  const decision = input.decision;
  const reason = input.reason.trim();
  try {
    return await withFeedbackLock(root, async () => {
      const items = await readLedger(root);
      const item = items.find(entry => entry.id === id);
      if (!item) return blocked('RAG_FEEDBACK_NOT_FOUND');
      item.review = { decision, reason, reviewed_at: new Date().toISOString() };
      await writeProjectJson(root, ledgerFile, { version: 1, items });
      return {
        status: 'completed' as const, id: item.id, decision,
        next_action: decision === 'accept'
          ? '业务事实仍须走现有正式知识审批，批准后再执行 rag release'
          : '保持现有已批准知识，不改写业务结论',
        knowledge_unchanged: true,
      };
    });
  } catch (error) {
    if ((error as Error).message === 'RAG_FEEDBACK_LEDGER_CORRUPT') return blocked('RAG_FEEDBACK_LEDGER_CORRUPT');
    throw error;
  }
}

export async function listRagFeedback(root: string) {
  try {
    const items = await readLedger(root);
    return {
      status: 'completed' as const, enabled: await feedbackEnabled(root),
      pending: items.filter(item => !item.review).length, items,
    };
  } catch (error) {
    if ((error as Error).message === 'RAG_FEEDBACK_LEDGER_CORRUPT') return blocked('RAG_FEEDBACK_LEDGER_CORRUPT');
    throw error;
  }
}
