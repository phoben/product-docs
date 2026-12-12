import { mkdir, stat } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { canonicalProjectPath } from '../paths.ts';
import { readOptional, worktreePin, writeJsonOnce } from '../knowledge/transaction.ts';

const area = '.product-docs/source-watch';
const failure = area + '/gap.json';
type RawChange = { source: string; path: string; project_path: string | null };
export type MergedChange = RawChange & { state: 'present' | 'removed' | 'scope' | 'excluded'; sha256: string | null };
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
  await writeJsonOnce(root, failure, { code, detected_at: new Date().toISOString() });
}

export async function openWatchJournal(root: string) {
  const { DatabaseSync } = await import('node:sqlite');
  const path = await canonicalProjectPath(root, area + '/events.sqlite');
  const worktree = await worktreePin(root);
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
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
    `);
    db.prepare('INSERT OR IGNORE INTO progress(id, worktree, pid) VALUES (1, ?, 0)').run(worktree);
    if (readWindow(db).worktree !== worktree) throw new Error('变化日志属于其他工作树');
    const insert = db.prepare('INSERT INTO event(source, path, project_path, kind, detected_at) VALUES (?, ?, ?, ?, ?)');
    const previous = db.prepare('SELECT state, sha256 FROM merged WHERE source = ? AND path = ?');
    const upsert = db.prepare('REPLACE INTO merged(source, path, project_path, state, sha256) VALUES (?, ?, ?, ?, ?)');
    const remove = db.prepare('DELETE FROM merged WHERE source = ? AND path = ?');
    return {
      start: () => db.prepare('UPDATE progress SET pid = ?, started = 1 WHERE id = 1').run(process.pid),
      stop: () => db.prepare('UPDATE progress SET pid = 0 WHERE id = 1').run(),
      close: () => db.close(),
      window: () => readWindow(db),
      record(change: RawChange, kind: string) {
        insert.run(change.source, change.path, change.project_path, kind, new Date().toISOString());
      },
      unmerged(after: number, through: number) {
        return db.prepare('SELECT DISTINCT source, path, project_path FROM event WHERE sequence > ? AND sequence <= ?')
          .all(after, through) as RawChange[];
      },
      merge(after: number, through: number, candidates: MergedChange[]) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const changes = [];
          for (const { source, path, project_path, state, sha256 } of candidates) {
            const old = previous.get(source, path);
            if (state === 'excluded' || state === 'removed' && !old) {
              remove.run(source, path);
              continue;
            }
            if (old?.state === state && old.sha256 === sha256) continue;
            upsert.run(source, path, project_path, state, sha256);
            changes.push({ source, path, state });
          }
          const batch = { from_sequence: after + 1, through_sequence: through, events: through - after,
            changed_paths: changes.length, changes: changes.slice(0, 40) };
          db.prepare('UPDATE progress SET merged_sequence = ?, batch_count = batch_count + 1, last_batch = ? WHERE id = 1')
            .run(through, JSON.stringify(batch));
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

export async function readSourceWatch(root: string, evidencePaths?: ReadonlySet<string>) {
  let window = empty;
  let status: 'not_started' | 'listening' | 'stopped' | 'degraded' = 'not_started';
  let code: string | undefined;
  let uncovered = false;
  let last_batch: unknown;
  try {
    const gap = await readOptional(root, failure);
    if (gap) {
      status = 'degraded';
      code = JSON.parse(gap).code;
    }
    const path = await canonicalProjectPath(root, area + '/events.sqlite');
    if (await stat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })) {
      const { DatabaseSync } = await import('node:sqlite');
      const worktree = await worktreePin(root);
      const db = new DatabaseSync(path, { readOnly: true, timeout: 200 });
      try {
        db.exec('BEGIN');
        window = readWindow(db);
        if (window.worktree !== worktree) throw new Error('变化日志属于其他工作树');
        if (!gap) status = alive(window.pid) ? 'listening' : 'stopped';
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
      } finally { db.close(); }
    }
  } catch {
    status = 'degraded';
    code = 'WATCH_JOURNAL_UNAVAILABLE';
  }
  const { sequence, merged_sequence, batch_count, last_event_at } = window;
  return { status, ...(code ? { code } : {}), checked_at: new Date().toISOString(),
    sequence, merged_sequence, batch_count, uncovered,
    ...(!evidencePaths ? { last_batch, last_event_at, writer_active: alive(window.pid) } : {}) };
}
