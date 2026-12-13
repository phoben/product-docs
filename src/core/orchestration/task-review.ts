import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { digest, object } from '../../schema/knowledge.ts';
import { readOptional } from '../knowledge/transaction.ts';
import { canonicalProjectPath } from '../paths.ts';
import { taskReviewGaps } from './task.ts';

const area = '.product-docs/reviews';
const host = /^(codex|claude)$/;
const gapId = /^[a-f0-9]{64}$/;
const leaseToken = /^[a-f0-9]{32}$/;
const inputPath = (token: string) => '.product-docs/inputs/review-' + token + '.json';
const blocked = (code: string) => ({ status: 'blocked', code });
const dispositions = ['checked', 'candidate', 'deferred', 'decision_required'];
const reasonsForDecision = ['business_conflict', 'permission', 'cost', 'unrecoverable_dependency'];
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 8000;
type Lease = { gap: string; token: string; holder: string; expires: number; receipt: string | null; decision: string | null };
type Request = { disposition: string; reason: string; decision?: string };
type Receipt = Request & { status: string; gap_id: string; baseline: string; digest: string };

function lease(db: DatabaseSync | undefined, gap: string) {
  return db?.prepare('SELECT * FROM task_review WHERE gap = ? ORDER BY rowid DESC LIMIT 1').get(gap) as Lease | undefined;
}

function view(db: DatabaseSync | undefined, gap: string) {
  const current = lease(db, gap);
  const receipt: Receipt | undefined = current?.receipt ? JSON.parse(current.receipt) : undefined;
  const prior = db?.prepare(`SELECT receipt FROM task_review WHERE gap = ? AND receipt IS NOT NULL
    ORDER BY rowid DESC LIMIT 1`).get(gap) as { receipt: string } | undefined;
  const lastDecision = db?.prepare(`SELECT decision FROM task_review WHERE gap = ?
    AND json_extract(decision, '$.status') = 'resolved' ORDER BY rowid DESC LIMIT 1`).get(gap) as { decision: string } | undefined;
  const history = { ...(prior && { previous: JSON.parse(prior.receipt) as Receipt }),
    ...(lastDecision && { review: JSON.parse(lastDecision.decision) }) };
  if (receipt && receipt.status !== 'deferred' && !(receipt.status === 'awaiting_decision' && current?.decision)) {
    return { ...history, status: current?.decision ? 'accepted' : receipt.status, receipt,
      ...(current?.decision && { review: JSON.parse(current.decision) }) };
  }
  if (current && !receipt && current.expires > Date.now()) {
    return { ...history, status: 'claimed', holder: current.holder, expires_at: new Date(current.expires).toISOString() };
  }
  return { ...history, status: 'pending' };
}

async function submit(root: string, db: DatabaseSync, gap: string, token: string, baseline: string, authorization?: string) {
  const current = db.prepare('SELECT * FROM task_review WHERE gap = ? AND token = ?').get(gap, token) as Lease | undefined;
  if (!current) return blocked('REVIEW_LEASE_INVALID');
  if (!current.receipt && (current.expires <= Date.now() || lease(db, gap)?.token !== token)) return blocked('REVIEW_LEASE_EXPIRED');
  const text = await readOptional(root, inputPath(token));
  const raw: unknown = text === undefined ? undefined : JSON.parse(text);
  if (current.receipt) {
    const receipt: Receipt = JSON.parse(current.receipt);
    const { disposition, reason, decision } = receipt;
    return text === undefined || digest(raw) === digest({ disposition, reason, ...(decision && { decision }) })
      ? receipt : blocked('REVIEW_RESULT_ALREADY_ACCEPTED');
  }
  if (!object(raw) || typeof raw.disposition !== 'string' || !dispositions.includes(raw.disposition) || !nonempty(raw.reason) ||
      Object.keys(raw).some(key => !['disposition', 'reason', 'decision'].includes(key)) ||
      (raw.disposition === 'decision_required' ? typeof raw.decision !== 'string' || !reasonsForDecision.includes(raw.decision)
        : Object.hasOwn(raw, 'decision'))) {
    return { ...blocked('REVIEW_RESULT_INVALID'), input: inputPath(token) };
  }
  if (raw.disposition === 'candidate' && !authorization) return blocked('REVIEW_SUBMISSION_NOT_AUTHORIZED');
  if (current.expires <= Date.now()) return blocked('REVIEW_LEASE_EXPIRED');
  const { disposition, reason, decision } = raw as Request;
  const body = { gap_id: gap, baseline, disposition, reason, ...(decision && { decision }) };
  const statuses: Record<string, string> = { checked: 'completed', candidate: 'awaiting_review',
    deferred: 'deferred', decision_required: 'awaiting_decision' };
  const receipt: Receipt = { status: statuses[disposition], ...body, digest: digest([body, token]) };
  db.prepare('UPDATE task_review SET receipt = ? WHERE token = ?').run(JSON.stringify(receipt), token);
  return receipt;
}

function accept(db: DatabaseSync, gap: string, candidate: string, reviewer: string, authorized: boolean) {
  if (!authorized) return blocked('REVIEW_APPROVAL_REQUIRED');
  const current = lease(db, gap);
  const receipt: Receipt | undefined = current?.receipt ? JSON.parse(current.receipt) : undefined;
  if (!current || receipt?.status !== 'awaiting_review' || receipt.digest !== candidate) return blocked('REVIEW_CANDIDATE_CHANGED');
  if (current.holder === reviewer) return blocked('REVIEW_INDEPENDENT_REVIEW_REQUIRED');
  if (current.decision) return JSON.parse(current.decision);
  const decision = { status: 'accepted', gap_id: gap, candidate, reviewer, next: 'knowledge retry' };
  db.prepare('UPDATE task_review SET decision = ? WHERE token = ?').run(JSON.stringify(decision), current.token);
  return decision;
}

async function resolve(root: string, db: DatabaseSync, gap: string, receipt: string, authorized: boolean) {
  if (!authorized) return blocked('REVIEW_APPROVAL_REQUIRED');
  const current = db.prepare(`SELECT * FROM task_review WHERE gap = ? AND json_extract(receipt, '$.digest') = ?
    ORDER BY rowid DESC LIMIT 1`).get(gap, receipt) as Lease | undefined;
  if (!current?.receipt || (JSON.parse(current.receipt) as Receipt).status !== 'awaiting_decision') {
    return blocked('REVIEW_DECISION_CHANGED');
  }
  const input = '.product-docs/inputs/review-decision-' + gap + '.json';
  const text = await readOptional(root, input);
  const raw: unknown = text === undefined ? undefined : JSON.parse(text);
  if (current.decision) {
    const recorded = JSON.parse(current.decision);
    return raw === undefined || digest(raw) === digest({ answer: recorded.answer })
      ? recorded : blocked('REVIEW_DECISION_ALREADY_RECORDED');
  }
  if (!object(raw) || !nonempty(raw.answer) || Object.keys(raw).length !== 1) {
    return { ...blocked('REVIEW_DECISION_INVALID'), input };
  }
  if (lease(db, gap)?.token !== current.token) return blocked('REVIEW_DECISION_CHANGED');
  const decision = { status: 'resolved', gap_id: gap, receipt, answer: raw.answer };
  db.prepare('UPDATE task_review SET decision = ? WHERE token = ?').run(JSON.stringify(decision), current.token);
  return decision;
}

export async function taskReviewCommand(root: string, taskId: string, args: string[], authorized = false) {
  const [action, value, extra, duration] = args;
  const status = action === 'status' && args.length === 1;
  const seconds = duration === undefined ? 300 : Number(duration);
  const claim = action === 'claim' && [3, 4].includes(args.length) && host.test(value) && gapId.test(extra) &&
    Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 900;
  const submission = action === 'submit' && args.length === 3 && gapId.test(value) && leaseToken.test(extra);
  const approval = action === 'accept' && args.length === 4 && gapId.test(value) && gapId.test(extra) && host.test(duration);
  const resolution = action === 'resolve' && args.length === 3 && gapId.test(value) && gapId.test(extra);
  if ((!status && !claim && !submission && !approval && !resolution) || authorized && !approval && !resolution) {
    return blocked('REVIEW_ARGUMENT_INVALID');
  }

  try {
    const file = await canonicalProjectPath(root, area + '/task-checkpoints.sqlite');
    const present = await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!status && !present) await mkdir(await canonicalProjectPath(root, area), { recursive: true });
    const { DatabaseSync } = await import('node:sqlite');
    const db = present || !status ? new DatabaseSync(file, { timeout: 20000, readOnly: status }) : undefined;
    try {
      if (!status) {
        db!.exec('BEGIN IMMEDIATE');
        db!.exec(`CREATE TABLE IF NOT EXISTS task_review (
          gap TEXT NOT NULL, token TEXT PRIMARY KEY, holder TEXT NOT NULL, expires INTEGER NOT NULL, receipt TEXT, decision TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS task_review_gap ON task_review(gap);`);
      }
      const { baseline, versions, gaps, authorization } = await taskReviewGaps(root, taskId);
      if (status) {
        db?.exec('BEGIN');
        const ready = db?.prepare("SELECT 1 FROM sqlite_master WHERE name = 'task_review'").get() ? db : undefined;
        const items = gaps.map(gap => ({ ...gap, ...view(ready, gap.id) }));
        return { status: items.every(item => item.status === 'completed' || item.status === 'accepted') ? 'completed' : 'pending',
          baseline, versions, gaps: items };
      }
      const gap = gaps.find(item => item.id === (claim ? extra : value));
      if (!gap) return blocked('REVIEW_BASELINE_CHANGED');
      const current = view(db, gap.id);
      let result;
      if (submission) result = await submit(root, db!, gap.id, extra, baseline, authorization);
      else if (approval) result = accept(db!, gap.id, extra, duration, authorized);
      else if (resolution) result = await resolve(root, db!, gap.id, extra, authorized);
      else if (current.status !== 'pending') result = { ...gap, ...current };
      else {
        const token = randomUUID().replaceAll('-', '');
        const expires = Date.now() + seconds * 1000;
        db!.prepare('INSERT INTO task_review(gap, token, holder, expires) VALUES (?, ?, ?, ?)').run(gap.id, token, value, expires);
        result = { ...gap, ...current, status: 'claimed', holder: value, expires_at: new Date(expires).toISOString(), token,
          input: inputPath(token), dispositions: authorization ? dispositions : dispositions.filter(item => item !== 'candidate'),
          decision_reasons: reasonsForDecision };
      }
      db!.exec('COMMIT');
      return result;
    } finally {
      db?.close();
    }
  } catch (error) {
    const { code, message } = error as Error & { code?: string };
    return code && /^(TASK|REVIEW)_/.test(code) ? { ...blocked(code), message } : blocked('REVIEW_INPUT_OR_STORAGE_ERROR');
  }
}
