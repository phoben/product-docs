import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { writeDependencyFile } from '../../dependencies/project-lock.ts';
import { digest, object } from '../../schema/knowledge.ts';
import { queryRevisions } from '../knowledge/store.ts';
import { readOptional, worktreePin } from '../knowledge/transaction.ts';
import { parseObservationTarget, verifyObservation } from '../observation.ts';
import { canonicalProjectPath } from '../paths.ts';
import { describeWatchManifests, readSourceWatch } from '../sync/journal.ts';
import { captureWatchManifests, reconcileStoppedWatch, watchSources } from '../sync/reconcile.ts';

const area = '.product-docs/reviews';
const ledger = area + '/checkpoints.sqlite';
const blocked = (code: string) => ({ status: 'blocked', code });
const idFormat = /^[a-f0-9]{64}$/;
const tokenFormat = /^[a-f0-9]{32}$/;
const dispositions = ['unchanged', 'changed', 'discovery', 'retire_candidate', 'decision_required'];
const inputPath = (token: string) => '.product-docs/inputs/review-' + token + '.json';
type Sources = ReturnType<typeof describeWatchManifests>;
type Pin = { sequence: number; sources: Sources; knowledge: string | null; worktree: string };
type Lease = { id: string; token: string; host: string; expires: number; pin: string; receipt: string | null;
  draft: string | null; required_target: string | null };

async function readLedger(root: string, write: boolean) {
  const file = await canonicalProjectPath(root, ledger);
  const worktree = await worktreePin(root);
  if (write) await mkdir(await canonicalProjectPath(root, area), { recursive: true });
  else if (!await stat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) return;
  const { DatabaseSync } = await import('node:sqlite');
  // 即使只查询复核，也允许 SQLite 在上一个进程强退后恢复本地检查点日志。
  const db = new DatabaseSync(file, { timeout: 15000 });
  try {
    if (write) db.exec(`
      CREATE TABLE IF NOT EXISTS review (
        id TEXT NOT NULL, worktree TEXT NOT NULL, token TEXT PRIMARY KEY, host TEXT NOT NULL,
        expires INTEGER NOT NULL, pin TEXT NOT NULL, sequence INTEGER NOT NULL, receipt TEXT, draft TEXT,
        required_target TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS review_id ON review(id);
    `);
    else if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'review' AND type = 'table'").get()) {
      db.close();
      return;
    }
    if (db.prepare('SELECT 1 FROM review WHERE worktree <> ? LIMIT 1').get(worktree)) {
      throw new Error('复核检查点属于其他工作树');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

function lease(db: DatabaseSync | undefined, id: string) {
  return db?.prepare('SELECT * FROM review WHERE id = ? ORDER BY rowid DESC LIMIT 1').get(id) as Lease | undefined;
}

async function snapshot(root: string, db?: DatabaseSync) {
  const last = db?.prepare('SELECT sequence, pin FROM review WHERE receipt IS NOT NULL ORDER BY sequence DESC, rowid DESC LIMIT 1')
    .get() as { sequence: number; pin: string } | undefined;
  let state = await readSourceWatch(root, undefined, last?.sequence ?? 0);
  if (!state.writer_active) {
    await reconcileStoppedWatch(root);
    state = await readSourceWatch(root, undefined, last?.sequence ?? 0);
  }
  if (state.status === 'degraded' || state.compensation !== 'complete' || state.sequence !== state.merged_sequence || !state.sources?.length) {
    return { status: 'unknown' as const, code: state.code ?? 'SOURCE_RECONCILIATION_PENDING', sequence: state.sequence };
  }
  const history = await queryRevisions(root, false);
  if (history.failure && history.failure.diagnostics[0]?.code !== 'KNOWLEDGE_NOT_FOUND') {
    return { status: 'unknown' as const, code: 'REVIEW_KNOWLEDGE_UNAVAILABLE' };
  }
  const pin: Pin = { sequence: state.sequence, sources: state.sources,
    knowledge: history.snapshots?.[0]?.digest ?? null, worktree: await worktreePin(root) };
  const review_id = digest(pin);
  const previous: Pin | undefined = last ? JSON.parse(last.pin) : undefined;
  const existing = lease(db, review_id);
  const unchanged = previous ? previous.sequence === pin.sequence && digest(previous.sources) === digest(pin.sources)
    : pin.sequence === 0 && !pin.knowledge;
  const status = existing?.receipt || unchanged ? 'current' as const : 'pending' as const;
  const changes = status === 'current' ? [] : state.changes?.length ? state.changes
    : pin.sources.map(source => ({ source: source.id, path: '.', project_path: source.project_path }));
  const source_versions = Object.fromEntries(pin.sources.map(source => [source.id, digest(source)]));
  return { status, review_id, pin, changes, source_versions,
    ...(existing?.receipt ? { result: JSON.parse(existing.receipt).result } : {}),
    ...(existing?.draft && !existing.receipt ? { draft: existing.draft } : {}),
    ...(existing?.required_target && !existing.receipt ? { required_runtime: JSON.parse(existing.required_target) } : {}),
    ...(existing && !existing.receipt && existing.expires > Date.now() ? { holder: existing.host, expires_at: new Date(existing.expires).toISOString() } : {}) };
}

async function submission(root: string, db: DatabaseSync, id: string, token: string) {
  const current = db.prepare('SELECT * FROM review WHERE id = ? AND token = ?').get(id, token) as Lease | undefined;
  if (!current) return blocked('REVIEW_LEASE_INVALID');
  const path = inputPath(token);
  const text = await readOptional(root, path);
  if (current.receipt) {
    const { request_digest, result } = JSON.parse(current.receipt);
    return text === undefined || request_digest === digest(JSON.parse(text)) ? result : blocked('REVIEW_RESULT_ALREADY_ACCEPTED');
  }
  const raw: unknown = text === undefined ? undefined : JSON.parse(text);
  if (!object(raw) || typeof raw.disposition !== 'string' || !dispositions.includes(raw.disposition) ||
      typeof raw.reason !== 'string' || !raw.reason.trim() || raw.reason.length > 8000 ||
      !Object.hasOwn(raw, 'runtime') || raw.runtime !== null && !object(raw.runtime) ||
      Object.keys(raw).some(key => !['disposition', 'reason', 'runtime'].includes(key))) {
    return { ...blocked('REVIEW_RESULT_INVALID'), input: path, dispositions,
      message: '请填写复核类型 disposition、依据 reason 和运行核验 runtime。仅做源码复核时，runtime 填 null。' };
  }
  const draft = area + '/drafts/' + token + '-' + digest(raw) + '.json';
  const draftText = JSON.stringify({ review_id: id, pin: JSON.parse(current.pin), request: raw }, null, 2) + '\n';
  const savedDraft = await readOptional(root, draft);
  // 检查点事务已经串行化同一工作树的写入，草稿用临时文件原子落盘。
  if (savedDraft === undefined) await writeDependencyFile(root, draft, draftText, null);
  else if (savedDraft !== draftText) return { ...blocked('REVIEW_DRAFT_CONFLICT'), review_id: id, input: path, draft };
  db.prepare('UPDATE review SET draft = ? WHERE token = ?').run(draft, token);
  const pending = (code: string) => ({ ...blocked(code), review_id: id, draft });
  if (current.expires <= Date.now()) return pending('REVIEW_LEASE_EXPIRED');
  const fixed = await snapshot(root, db);
  if (fixed.status === 'unknown') return pending(fixed.code);
  if (fixed.review_id !== id) return pending('REVIEW_SOURCE_OR_KNOWLEDGE_CHANGED');

  let runtime: { status: string; code: string | null; observation_id?: string } = { status: 'unverified', code: 'OBSERVATION_NOT_RUN' };
  if (object(raw.runtime)) {
    let target;
    try { target = parseObservationTarget(raw.runtime.target); }
    catch { return pending('OBSERVATION_TARGET_INVALID'); }
    if (digest(target.sources) !== digest(fixed.source_versions)) return pending('SOURCE_MISMATCH');
    if (current.required_target && digest(target) !== digest(JSON.parse(current.required_target))) return pending('OBSERVATION_TARGET_CHANGED');
    db.prepare('UPDATE review SET required_target = ? WHERE token = ?').run(JSON.stringify(target), token);
    const observation_id = raw.runtime.observation_id;
    if (typeof observation_id !== 'string' || !/^observation_[0-9a-f-]{36}$/.test(observation_id)) return pending('OBSERVATION_NOT_RUN');
    const observed = await verifyObservation(root, target.runner, { target, observation_id }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!observed) return pending('OBSERVATION_NOT_RUN');
    if (observed.status !== 'passed') return pending(observed.code ?? 'OBSERVATION_NOT_PASSED');
    runtime = { status: 'passed', code: null, observation_id };
  } else if (current.required_target) return pending('OBSERVATION_REQUIRED');
  if (raw.disposition === 'decision_required') return { status: 'needs_user', review_id: id, draft, reason: raw.reason, runtime };

  const manifests = await captureWatchManifests(root, await watchSources(root)).catch(() => undefined);
  if (!manifests) return pending('SOURCE_RECONCILIATION_PENDING');
  const watch = await readSourceWatch(root, new Set());
  const latest = await queryRevisions(root, false);
  if (digest(describeWatchManifests(manifests)) !== digest(fixed.pin.sources) ||
      watch.sequence !== fixed.pin.sequence || watch.merged_sequence !== fixed.pin.sequence || watch.compensation !== 'complete' ||
      watch.status === 'degraded' || (latest.snapshots?.[0]?.digest ?? null) !== fixed.pin.knowledge ||
      latest.failure && latest.failure.diagnostics[0]?.code !== 'KNOWLEDGE_NOT_FOUND') {
    return pending('REVIEW_SOURCE_OR_KNOWLEDGE_CHANGED');
  }
  if (current.expires <= Date.now()) return pending('REVIEW_LEASE_EXPIRED');
  const result = { status: 'completed', review_id: id, pin: fixed.pin, disposition: raw.disposition, reason: raw.reason, runtime };
  db.prepare('UPDATE review SET receipt = ? WHERE token = ?').run(JSON.stringify({ request_digest: digest(raw), result }), token);
  return result;
}

export async function reviewCommand(root: string, args: string[]) {
  const [action, value, extra] = args;
  if (action === 'status' && args.length === 1) {
    const db = await readLedger(root, false);
    try { return await snapshot(root, db); } finally { db?.close(); }
  }
  const seconds = extra === undefined ? 300 : Number(extra);
  const claim = action === 'claim' && (args.length === 2 || args.length === 3) && ['codex', 'claude'].includes(value)
    && Number.isInteger(seconds) && seconds >= 1 && seconds <= 900;
  const submit = action === 'submit' && args.length === 3 && idFormat.test(value) && tokenFormat.test(extra);
  if (!claim && !submit) throw new Error('请使用 review status、review claim <codex|claude> [租约秒数] 或 review submit <复核编号> <令牌>');
  const db = (await readLedger(root, true))!;
  try {
    db.exec('BEGIN IMMEDIATE');
    let result;
    if (submit) result = await submission(root, db, value, extra);
    else {
      const current = await snapshot(root, db);
      if (current.status !== 'pending') result = current;
      else if (current.holder) result = { ...current, status: 'claimed' };
      else {
        const expires = Date.now() + seconds * 1000;
        const token = randomUUID().replaceAll('-', '');
        const { review_id, pin } = current;
        const previous = lease(db, review_id);
        db.prepare(`INSERT INTO review(id, worktree, token, host, expires, pin, sequence, draft, required_target) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(review_id, pin.worktree, token, value, expires, JSON.stringify(pin), pin.sequence, previous?.draft ?? null, previous?.required_target ?? null);
        result = { ...current, status: 'claimed', holder: value, expires_at: new Date(expires).toISOString(), token,
          input: inputPath(token), dispositions };
      }
    }
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}
