import { mkdir, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { digest } from '../../adapters/sources/selection.ts';
import { canonicalProjectPath } from '../paths.ts';
import { readOptional, worktreePin, writeJsonOnce } from '../knowledge/transaction.ts';

const area = '.product-docs/source-watch';
const failure = area + '/gap.json';
type RawChange = { source: string; path: string; project_path: string | null };
type ReviewChange = Pick<RawChange, 'source' | 'path'> & { sequence: number };
type MergedChange = RawChange & { state: 'present' | 'removed' | 'scope'; sha256: string | null };
export type WatchManifest = { id: string; kind: 'git' | 'directory'; commit: string | null; branch: string | null;
  project_path: string | null; rules: string; staged: string; files: { path: string; hash: string; project_path: string | null }[] };
type Recovery = { state: 'pending' | 'complete' | 'failed'; code: string | null; attempts: number;
  reconciled_at: string | null; reconciled_sequence: number | null; manifests: string | null };
type Window = {
  sequence: number; merged_sequence: number; batch_count: number; pid: number; worktree: string;
  started: number; last_event_at: string | null;
};
const empty: Window = {
  sequence: 0, merged_sequence: 0, batch_count: 0, pid: 0, worktree: '', started: 0, last_event_at: null,
};
const readWindow = (db: DatabaseSync) => (db.prepare(`
  SELECT worktree, pid, started, merged_sequence, batch_count,
    (SELECT detected_at FROM event ORDER BY sequence DESC LIMIT 1) AS last_event_at,
    (SELECT COALESCE(MAX(sequence), 0) FROM event) AS sequence FROM progress WHERE id = 1
`).get() as Window | undefined) ?? empty;

function readRecovery(db: DatabaseSync, includeManifests = true) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'recovery' AND type = 'table'").get()) {
    return db.prepare(`SELECT state, code, attempts, reconciled_at, reconciled_sequence,
      ${includeManifests ? 'manifests' : 'NULL AS manifests'} FROM recovery WHERE id = 1`).get() as Recovery | undefined;
  }
}

function manifestChanges(previous: WatchManifest[], current: WatchManifest[]) {
  const oldById = new Map(previous.map(source => [source.id, source]));
  const newById = new Map(current.map(source => [source.id, source]));
  const changes: MergedChange[] = [];
  for (const source of new Set([...oldById.keys(), ...newById.keys()])) {
    const before = oldById.get(source), after = newById.get(source);
    const oldFiles = new Map(before?.files.map(file => [file.path, file]));
    const newFiles = new Map(after?.files.map(file => [file.path, file]));
    for (const path of [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort()) {
      const old = oldFiles.get(path), file = newFiles.get(path);
      if (old?.hash === file?.hash) continue;
      changes.push({ source, path, project_path: (file ?? old)!.project_path,
        state: file ? 'present' : 'removed', sha256: file?.hash ?? null });
    }
    if (!before || !after || before.commit !== after.commit || before.branch !== after.branch || before.rules !== after.rules ||
        before.staged !== after.staged) {
      changes.push({ source, path: '.', project_path: (after ?? before)!.project_path, state: 'scope', sha256: null });
    }
  }
  return changes;
}

export async function watchDirectory(root: string) {
  const directory = await canonicalProjectPath(root, area);
  await mkdir(directory, { recursive: true });
  return directory;
}

// 独立的 SQLite 文件只持有进程锁。进程强退后由操作系统释放，读者仍可读变化日志。
export async function acquireWatchWriter(root: string) {
  const { DatabaseSync } = await import('node:sqlite');
  const path = await canonicalProjectPath(root, area + '/writer.sqlite');
  const db = new DatabaseSync(path, { timeout: 0 });
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return;
    throw error;
  }
  return () => db.close();
}

export async function recordWatchGap(root: string, code: string) {
  await writeJsonOnce(root, failure, { code, worktree: await worktreePin(root), detected_at: new Date().toISOString() });
}

export async function clearWatchGap(root: string) {
  await rm(await canonicalProjectPath(root, failure), { force: true });
}

export async function openWatchJournal(root: string) {
  const { DatabaseSync } = await import('node:sqlite');
  const path = await canonicalProjectPath(root, area + '/events.sqlite');
  const worktree = await worktreePin(root);
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    const initialized = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'progress' AND type = 'table'").get();
    const owner = initialized ? readWindow(db).worktree : '';
    if (owner && owner !== worktree) throw new Error('变化日志属于其他工作树');
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS progress (
        id INTEGER PRIMARY KEY CHECK(id = 1), worktree TEXT NOT NULL, pid INTEGER NOT NULL,
        merged_sequence INTEGER NOT NULL DEFAULT 0, batch_count INTEGER NOT NULL DEFAULT 0,
        started INTEGER NOT NULL DEFAULT 0, last_batch TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS event (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, path TEXT NOT NULL,
        project_path TEXT, kind TEXT NOT NULL, detected_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS merged (
        source TEXT NOT NULL, path TEXT NOT NULL, project_path TEXT, state TEXT NOT NULL, sha256 TEXT,
        PRIMARY KEY (source, path)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS recovery (
        id INTEGER PRIMARY KEY CHECK(id = 1), state TEXT NOT NULL, code TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        reconciled_at TEXT, reconciled_sequence INTEGER, manifests TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS review_checkpoint (id INTEGER PRIMARY KEY CHECK(id = 1), generation TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS review_change (
        source TEXT NOT NULL, path TEXT NOT NULL, sequence INTEGER NOT NULL, PRIMARY KEY (source, path)
      ) STRICT;
    `);
    db.prepare('INSERT OR IGNORE INTO progress(id, worktree, pid) VALUES (1, ?, 0)').run(worktree);
    db.prepare('INSERT OR IGNORE INTO review_checkpoint(id, generation) VALUES (1, ?)').run(randomUUID());
    const insert = db.prepare('INSERT INTO event(source, path, project_path, kind, detected_at) VALUES (?, ?, ?, ?, ?)');
    const upsert = db.prepare('REPLACE INTO merged(source, path, project_path, state, sha256) VALUES (?, ?, ?, ?, ?)');
    const hasEvent = db.prepare('SELECT 1 FROM event WHERE sequence > ? AND sequence <= ? AND source = ? AND path = ? LIMIT 1');
    const changedAt = db.prepare('REPLACE INTO review_change(source, path, sequence) VALUES (?, ?, ?)');
    return {
      start: () => db.prepare('UPDATE progress SET pid = ? WHERE id = 1').run(process.pid),
      stop: () => db.prepare('UPDATE progress SET pid = 0 WHERE id = 1').run(),
      close: () => db.close(),
      window: () => readWindow(db),
      record(change: RawChange, kind: string) {
        insert.run(change.source, change.path, change.project_path, kind, new Date().toISOString());
      },
      pending: () => db.exec(`INSERT INTO recovery(id, state) VALUES (1, 'pending')
        ON CONFLICT(id) DO UPDATE SET state = 'pending', code = NULL, attempts = 0`),
      failed: (code: string) => db.prepare(`INSERT INTO recovery(id, state, code, attempts) VALUES (1, 'failed', ?, 1)
        ON CONFLICT(id) DO UPDATE SET state = 'failed', code = excluded.code,
          attempts = CASE WHEN recovery.state = 'failed' THEN attempts + 1 ELSE 1 END`).run(code),
      compensated: () => readRecovery(db, false)?.state === 'complete',
      baseline() {
        const value = readRecovery(db);
        if (value?.state === 'complete' && value.manifests) return JSON.parse(value.manifests) as WatchManifest[];
      },
      unmerged(after: number, through: number) {
        return db.prepare('SELECT DISTINCT source, path, project_path FROM event WHERE sequence > ? AND sequence <= ?')
          .all(after, through) as RawChange[];
      },
      reconcile(sequence: number, manifests: WatchManifest[], incremental = false) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const window = readWindow(db);
          if (!incremental && window.sequence !== sequence) throw new Error('来源变化日志已推进');
          const recovery = readRecovery(db);
          const candidates = recovery?.manifests ? manifestChanges(JSON.parse(recovery.manifests), manifests)
            : window.started ? manifests.map(({ id, project_path }): MergedChange =>
              ({ source: id, path: '.', project_path, state: 'scope', sha256: null }))
              : db.prepare('SELECT DISTINCT source, path, project_path FROM event WHERE sequence > ?').all(window.merged_sequence)
                .map(row => ({ ...(row as RawChange), state: 'scope', sha256: null }) satisfies MergedChange);
          const changes = [];
          for (const { source, path, project_path, state, sha256 } of candidates) {
            if (!hasEvent.get(window.merged_sequence, sequence, source, path)) {
              if (incremental) throw new Error('增量检查遇到未经登记的变化');
              insert.run(source, path, project_path, 'reconcile', new Date().toISOString());
            }
            upsert.run(source, path, project_path, state, sha256);
            changes.push({ source, path, state });
          }
          const through = incremental ? sequence : readWindow(db).sequence;
          // 同一路径恢复原样也属于一次变化。此记录与扫描基线一起提交。
          for (const { source, path } of changes) changedAt.run(source, path, through);
          if (through !== window.merged_sequence) {
            const batch = { from_sequence: window.merged_sequence + 1, through_sequence: through,
              events: through - window.merged_sequence, changed_paths: changes.length, changes: changes.slice(0, 40) };
            db.prepare('UPDATE progress SET merged_sequence = ?, batch_count = batch_count + 1, last_batch = ? WHERE id = 1')
              .run(through, JSON.stringify(batch));
          }
          if (incremental) db.prepare('UPDATE recovery SET manifests = ? WHERE id = 1').run(JSON.stringify(manifests));
          else db.prepare(`INSERT INTO recovery(id, state, reconciled_at, reconciled_sequence, manifests) VALUES (1, 'complete', ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET state = 'complete', code = NULL, reconciled_at = excluded.reconciled_at,
              reconciled_sequence = excluded.reconciled_sequence, manifests = excluded.manifests`)
            .run(new Date().toISOString(), through, JSON.stringify(manifests));
          if (!window.started) db.exec('UPDATE progress SET started = 1 WHERE id = 1');
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function alive(pid: number) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export const describeWatchManifests = (manifests: WatchManifest[]) => manifests.map(({ files, ...source }) => ({ ...source,
  files: files.length, manifest_sha256: digest(JSON.stringify(files.map(({ path, hash }) => ({ path, hash })))) }));

async function stableJournalStamp(path: string) {
  const [main, wal] = await Promise.all([
    stat(path, { bigint: true }),
    stat(path + '-wal', { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    }),
  ]);
  if (wal && wal.size > 0n) throw new Error('变化日志还有未固定的 WAL 内容');
  return [main.dev, main.ino, main.size, main.ctimeNs, main.mtimeNs].join(':');
}

export async function readSourceWatch(root: string, evidencePaths?: ReadonlySet<string>, changesAfter?: number, reviewSince?: number,
  strictReadOnly = false) {
  let window = empty;
  let status: 'not_started' | 'listening' | 'stopped' | 'degraded' = 'not_started';
  let code: string | undefined;
  let uncovered = false;
  let last_batch: unknown;
  let recovery: Recovery | undefined;
  let changes: RawChange[] = [];
  let review: { generation: string; changes: ReviewChange[] } | undefined;
  try {
    const gap = await readOptional(root, failure);
    const worktree = await worktreePin(root);
    const gapRecord = gap ? JSON.parse(gap) : undefined;
    if (gapRecord && (!gapRecord.worktree || gapRecord.worktree === worktree)) {
      status = 'degraded';
      code = gapRecord.code;
    }
    const path = await canonicalProjectPath(root, area + '/events.sqlite');
    if (await stat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })) {
      const { DatabaseSync } = await import('node:sqlite');
      // SQLite 的普通只读连接也可能创建 WAL 附属文件。只读汇总只读取已写回主文件且读取期间稳定的日志。
      const stamp = strictReadOnly ? await stableJournalStamp(path) : undefined;
      const database = strictReadOnly ? pathToFileURL(path).href + '?immutable=1' : path;
      const db = new DatabaseSync(database, { readOnly: true, timeout: 200 });
      try {
        db.exec('BEGIN');
        const current = readWindow(db);
        if (current.worktree !== worktree) throw new Error('变化日志属于其他工作树');
        window = current;
        recovery = readRecovery(db, !evidencePaths);
        if (recovery?.state === 'failed') {
          status = 'degraded';
          code = recovery.code ?? 'WATCH_RECONCILE_FAILED';
        } else if (!code) status = alive(window.pid) ? 'listening' : 'stopped';
        if (evidencePaths) {
          const pending = db.prepare(`SELECT DISTINCT project_path FROM event WHERE sequence > ?
            UNION SELECT DISTINCT project_path FROM merged`).iterate(window.merged_sequence);
          for (const { project_path } of pending) {
            if (typeof project_path !== 'string' || !evidencePaths.has(project_path)) { uncovered = true; break; }
          }
        } else {
          const batch = db.prepare('SELECT last_batch FROM progress WHERE id = 1').get()?.last_batch;
          if (typeof batch === 'string') last_batch = JSON.parse(batch);
        }
        if (changesAfter !== undefined) {
          changes = db.prepare(`SELECT DISTINCT source, path, project_path FROM event
            WHERE sequence > ? AND sequence <= ? ORDER BY source, path, project_path`).all(changesAfter, window.merged_sequence) as RawChange[];
        }
        if (reviewSince !== undefined && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'review_checkpoint'").get()) {
          const checkpoint = db.prepare('SELECT generation FROM review_checkpoint WHERE id = 1').get();
          if (typeof checkpoint?.generation === 'string') review = { generation: checkpoint.generation,
            changes: db.prepare('SELECT source, path, sequence FROM review_change WHERE sequence > ? ORDER BY source, path')
              .all(reviewSince) as ReviewChange[] };
        }
      } finally { db.close(); }
      if (stamp !== undefined && stamp !== await stableJournalStamp(path)) throw new Error('读取期间变化日志已更新');
    }
  } catch {
    status = 'degraded';
    code = 'WATCH_JOURNAL_UNAVAILABLE';
  }
  const { sequence, merged_sequence, batch_count, last_event_at } = window;
  const compensation = recovery?.state ?? (status === 'not_started' ? 'not_started' : 'pending');
  const manifests = !evidencePaths && recovery?.manifests ? JSON.parse(recovery.manifests) as WatchManifest[] : [];
  return { status, ...(code ? { code } : {}), checked_at: new Date().toISOString(),
    sequence, merged_sequence, batch_count, uncovered, compensation, writer_active: alive(window.pid),
    reconciled_sequence: recovery?.reconciled_sequence ?? null,
    ...(!evidencePaths ? { last_batch, last_event_at, attempts: recovery?.attempts ?? 0,
      reconciled_at: recovery?.reconciled_at ?? null, sources: describeWatchManifests(manifests) } : {}),
    ...(changesAfter === undefined ? {} : { changes }),
    ...(review === undefined ? {} : { review }) };
}
