import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, toNamespacedPath } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { digest, type KnowledgeRecord } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import type { PublishedRevision } from '../knowledge/store.ts';
import type { Projection } from './projection.ts';
import { createFullText, fillFullText, searchFullText } from './full-text.ts';

const cachePath = '.product-docs/cache/knowledge.sqlite';
const indexVersion = 4;
const fullTextTable = (snapshot: PublishedRevision) => 'fts_' + snapshot.digest;

export class QueryIndexReadError extends Error {}

function indexedRead<T>(read: () => T) {
  try { return read(); }
  catch (cause) { throw new QueryIndexReadError('无法读取查询索引', { cause }); }
}

export async function scopedFullText() {
  const sqlite = await import('node:sqlite').catch(() => undefined);
  if (!sqlite) return;
  // 受限视图和带筛选的查询只让适用对象参与 BM25 统计。
  return (fields: Projection['fields'], tokens: string[]) => {
    const visible = new sqlite.DatabaseSync(':memory:');
    try {
      if (!createFullText(visible, 'visible_text')) return;
      fillFullText(visible, 'visible_text', fields);
      return searchFullText(visible, 'visible_text', tokens);
    } finally { visible.close(); }
  };
}

export async function withQueryIndexWriter<T>(root: string, write: () => Promise<T>) {
  const path = await canonicalProjectPath(root, cachePath + '.writer');
  await mkdir(dirname(path), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(toNamespacedPath(path), { timeout: 0 });
  try {
    db.exec('BEGIN EXCLUSIVE');
    return await write();
  } finally { db.close(); }
}

function readProjection(db: DatabaseSync, key: string, includeFields: boolean): Projection {
  return {
    records: db.prepare('SELECT body FROM records WHERE snapshot = ? ORDER BY id').all(key)
      .map(row => JSON.parse(String(row.body)) as KnowledgeRecord),
    fields: includeFields ? db.prepare('SELECT id, rank, text FROM fields WHERE snapshot = ? ORDER BY position').all(key)
      .map(row => ({ id: String(row.id), rank: Number(row.rank), text: String(row.text) })) : [],
    edges: db.prepare('SELECT body FROM edges WHERE snapshot = ? ORDER BY position').all(key)
      .map(row => JSON.parse(String(row.body)) as Projection['edges'][number]),
  };
}

export async function openQueryIndex(root: string, expected: PublishedRevision[]) {
  let db: DatabaseSync | undefined;
  try {
    const path = await canonicalProjectPath(root, cachePath);
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(toNamespacedPath(path), { readOnly: true });
    const index = db;
    const version = index.prepare('PRAGMA user_version').get()?.user_version;
    if (version !== indexVersion) throw new Error('索引格式版本不同');
    const rows = index.prepare('SELECT digest, projection FROM snapshots ORDER BY revision').all();
    const manifests = new Map(rows.map(row => [row.digest, row.projection]));
    const snapshots = [...manifests.keys()];
    const expectedDigests = expected.map(snapshot => snapshot.digest);
    if (snapshots.at(-1) !== expectedDigests.at(-1) || expected.length > 1 && digest(snapshots) !== digest(expectedDigests)) {
      index.close();
      return { reason: 'stale' } as const;
    }
    return {
      close: () => index.close(),
      projection: (snapshot: PublishedRevision, includeFields: boolean) => indexedRead(() => {
        const projection = readProjection(index, snapshot.digest, includeFields);
        if (includeFields && digest(projection) !== manifests.get(snapshot.digest)) throw new Error('查询索引与重建摘要不一致');
        return projection;
      }),
      fullText(snapshot: PublishedRevision) {
        const table = fullTextTable(snapshot);
        const exists = indexedRead(() => index.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(table));
        if (!exists) return;
        return (tokens: string[]) => indexedRead(() => {
          try { return searchFullText(index, table, tokens); }
          catch (error) {
            if (error instanceof Error && /no such module: fts5/i.test(error.message)) return;
            throw error;
          }
        });
      },
    };
  } catch {
    db?.close();
    return { reason: 'unavailable' } as const;
  }
}

const windowsReplaceBusy = (code?: string) =>
  process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '');

async function renameQueryIndex(temporary: string, path: string, beforeCutover?: () => Promise<void>, checkBudget?: () => void) {
  for (let attempt = 0; attempt < 8; attempt++) {
    await beforeCutover?.();
    checkBudget?.();
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!windowsReplaceBusy(code) || attempt === 7) throw error;
      await setTimeout(25);
    }
  }
}

export async function replaceQueryIndex(root: string, generations: { snapshot: PublishedRevision; projection: Projection }[],
  beforeCutover?: () => Promise<void>, checkBudget?: () => void) {
  const path = await canonicalProjectPath(root, cachePath);
  const temporary = path + '.' + randomUUID() + '.tmp';
  await mkdir(dirname(path), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const reserved = await open(temporary, 'wx');
  await reserved.close();
  let db: DatabaseSync | undefined;
  try {
    // SQLite 还要在临时库旁创建日志，Windows 深目录须沿用长路径。
    db = new DatabaseSync(toNamespacedPath(temporary));
    db.exec(`
      PRAGMA user_version = ${indexVersion};
      BEGIN;
      CREATE TABLE snapshots(revision INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL, projection TEXT NOT NULL) STRICT;
      CREATE TABLE records(snapshot TEXT, id TEXT, body TEXT, PRIMARY KEY(snapshot, id)) STRICT;
      CREATE TABLE fields(snapshot TEXT, position INTEGER, id TEXT, rank INTEGER, text TEXT, PRIMARY KEY(snapshot, position)) STRICT;
      CREATE INDEX fields_lookup ON fields(snapshot, text, rank, id);
      CREATE TABLE edges(snapshot TEXT, position INTEGER, body TEXT, PRIMARY KEY(snapshot, position)) STRICT;
    `);
    const snapshotRow = db.prepare('INSERT INTO snapshots VALUES (?, ?, ?)');
    const recordRow = db.prepare('INSERT INTO records VALUES (?, ?, ?)');
    const fieldRow = db.prepare('INSERT INTO fields VALUES (?, ?, ?, ?, ?)');
    const edgeRow = db.prepare('INSERT INTO edges VALUES (?, ?, ?)');
    for (const { snapshot, projection } of generations) {
      checkBudget?.();
      const key = snapshot.digest;
      const manifest = digest(projection);
      snapshotRow.run(Number(snapshot.raw.revision), key, manifest);
      for (const record of projection.records) {
        checkBudget?.();
        recordRow.run(key, record.id, JSON.stringify(record));
      }
      for (const [position, field] of projection.fields.entries()) {
        checkBudget?.();
        fieldRow.run(key, position, field.id, field.rank, field.text);
      }
      for (const [position, edge] of projection.edges.entries()) {
        checkBudget?.();
        edgeRow.run(key, position, JSON.stringify(edge));
      }
      const fullText = fullTextTable(snapshot);
      if (createFullText(db, fullText)) fillFullText(db, fullText, projection.fields, checkBudget);
      if (digest(readProjection(db, key, true)) !== manifest) throw new Error('索引记录或关系摘要不一致');
    }
    db.exec('COMMIT');
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('SQLite 索引校验失败');
    db.close();
    db = undefined;
    // 只切换已结束事务且关闭的库。中断留下的临时文件不会成为读取入口。
    await renameQueryIndex(temporary, path, beforeCutover, checkBudget);
  } finally {
    db?.close();
    await unlink(temporary).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
  return cachePath;
}
