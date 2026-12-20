import { createHash, randomUUID } from 'node:crypto';
import { object } from '../../schema/knowledge.ts';
import { blocked, prepareRelease } from './distribution.ts';
import { readProjectJson, writeProjectJson } from './distribution-state.ts';
import { ragPolicyConfigured, readRagReaderPolicy, policyAllowsRelease } from './reader-policy.ts';
import { currentPointerPath } from './ragflow.ts';
import { readOptional } from '../knowledge/transaction.ts';
import { canonicalProjectPath } from '../paths.ts';

const configFile = '.product-docs/rag-feedback.json';
const ledgerFile = '.product-docs/rag-feedback/ledger.json';
const categories = ['no_hit', 'repeated_clarification', 'correction'] as const;
type Category = typeof categories[number];
type FeedbackItem = {
  id: string; category: Category; question_digest: string; question_redacted: string;
  project: string; scope: string; role: string; knowledge_revision: number; permission_version: string;
  association?: { target?: string; reference?: string }; recorded_at: string;
  review?: { decision: 'accept' | 'reject'; reason: string; reviewed_at: string };
};

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export function redactQuestion(text: string) {
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[已脱敏]')
    .replace(/\b1[3-9]\d{9}\b/g, '[已脱敏]')
    .replace(/\b\d{12,}\b/g, '[已脱敏]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export async function feedbackEnabled(root: string) {
  try {
    const value = await readProjectJson(root, configFile);
    return object(value) && value.version === 1 && value.enabled === true;
  } catch {
    return false;
  }
}

async function readLedger(root: string): Promise<FeedbackItem[]> {
  try {
    const value = await readProjectJson(root, ledgerFile);
    return object(value) && Array.isArray(value.items) ? value.items as FeedbackItem[] : [];
  } catch {
    return [];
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
  if (!object(input) || !validCategory(input.category) || typeof input.question !== 'string' ||
      !input.question.trim() || input.question.length > 600) {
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
  const item: FeedbackItem = {
    id: 'fb-' + randomUUID(), category: input.category, question_digest: sha(input.question.trim()),
    question_redacted: redactQuestion(input.question), project: current.preview.manifest.project,
    scope: current.preview.manifest.scope, role: current.preview.manifest.role,
    knowledge_revision: current.preview.manifest.knowledge_revision, permission_version: policy.permissionVersion,
    ...(target || reference ? { association: { ...(target ? { target } : {}), ...(reference ? { reference } : {}) } } : {}),
    recorded_at: new Date().toISOString(),
  };
  const items = await readLedger(root);
  items.push(item);
  await writeProjectJson(root, ledgerFile, { version: 1, items });
  return { status: 'completed' as const, id: item.id, category: item.category, stored: 'desensitized' as const };
}

export async function reviewRagFeedback(root: string, input: unknown) {
  if (!object(input) || typeof input.id !== 'string' || (input.decision !== 'accept' && input.decision !== 'reject') ||
      typeof input.reason !== 'string' || !input.reason.trim()) {
    return blocked('RAG_FEEDBACK_REVIEW_INVALID');
  }
  const items = await readLedger(root);
  const item = items.find(entry => entry.id === input.id);
  if (!item) return blocked('RAG_FEEDBACK_NOT_FOUND');
  item.review = { decision: input.decision, reason: input.reason.trim(), reviewed_at: new Date().toISOString() };
  await writeProjectJson(root, ledgerFile, { version: 1, items });
  return {
    status: 'completed' as const, id: item.id, decision: item.review.decision,
    next_action: item.review.decision === 'accept'
      ? '业务事实仍须走现有正式知识审批，批准后再执行 rag release'
      : '保持现有已批准知识，不改写业务结论',
    knowledge_unchanged: true,
  };
}

export async function listRagFeedback(root: string) {
  const items = await readLedger(root);
  return {
    status: 'completed' as const, enabled: await feedbackEnabled(root),
    items: items.map(({ question_redacted, ...item }) => ({ ...item, question_redacted })),
  };
}
