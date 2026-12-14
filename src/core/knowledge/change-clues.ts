import { mkdir, stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LocalSnapshot } from '../../adapters/sources/local.ts';
import { digest } from '../../schema/knowledge.ts';
import { documentationDirectory, knowledgeRevisionDirectories } from '../config.ts';
import { canonicalProjectPath } from '../paths.ts';
import { impactSourceSide, matchSourceChanges } from '../query/impact.ts';
import { projectKnowledge, traceProjection } from '../query/projection.ts';
import { activeAt } from '../query/semantic-impact.ts';
import { inspectRun } from '../runs.ts';
import { isOutside, slash } from '../sync/reconcile.ts';
import { queryRevisions } from './store.ts';
import { worktreePin } from './transaction.ts';

const directory = '.product-docs/knowledge-clues';
const unique = (items: readonly string[]) => [...new Set(items)].sort();
const label = (value: unknown): value is string => typeof value === 'string' &&
  value.length > 0 && value.length <= 512 && value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);
const relativePath = (value: unknown): value is string => label(value) && !/[:\\]/u.test(value) &&
  (value === '.' || value.split('/').every(part => part && part !== '.' && part !== '..'));

export type CluePersistence = 'allow' | 'deny';
export type ClueLocation = { path: string; line?: number; symbol?: string };
export type ClueContext = { project_id: string; task_id: string; scopes: readonly string[]; test_evidence: readonly string[] };
export type ClueInput = ClueContext & { source_id: string; source_version: string; location: ClueLocation;
  rule_id?: string; affected_records?: readonly string[] };
type ReviewedLocation = { source_id: string; source_version: string; path: string };
export type ReconcileCluesInput = ClueContext & { run_id: string; no_business_impact?: readonly ReviewedLocation[] };
export type KnowledgeClue = {
  id: string; project_id: string; worktree_id: string; source_id: string; source_version: string; rule_id?: string;
  status: 'pending'; action: 'discover' | 'review'; task_ids: string[]; scopes: string[];
  locations: ClueLocation[]; test_evidence: string[]; affected_records: string[];
};

async function openClues(root: string, worktree: string, write: boolean): Promise<DatabaseSync | undefined> {
  const file = await canonicalProjectPath(root, directory + '/clues.sqlite');
  if (write) await mkdir(await canonicalProjectPath(root, directory), { recursive: true });
  else if (!await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  })) return;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: !write, timeout: 5000 });
  try {
    if (write) {
      db.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), worktree TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS clue (id TEXT PRIMARY KEY, project TEXT NOT NULL, body TEXT NOT NULL) STRICT;
        CREATE INDEX IF NOT EXISTS clue_project ON clue(project);
      `);
      db.prepare('INSERT OR IGNORE INTO owner(slot, worktree) VALUES(1, ?)').run(worktree);
    }
    if (db.prepare('SELECT worktree FROM owner WHERE slot = 1').get()?.worktree !== worktree) {
      throw new Error('知识变更线索登记属于其他工作树');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

function makeClue(worktree_id: string, input: ClueInput): KnowledgeClue {
  const { project_id, task_id, source_id, source_version, rule_id, scopes, test_evidence,
    location: { path, line, symbol }, affected_records = [] } = input;
  if (![project_id, task_id, source_id, source_version].every(label) || !scopes.length ||
      ![scopes, test_evidence, affected_records].every(items => Array.isArray(items) && items.every(label)) ||
      !relativePath(path) || line !== undefined && (!Number.isSafeInteger(line) || line < 1) ||
      symbol !== undefined && !label(symbol) || rule_id !== undefined && !label(rule_id)) {
    throw new Error('知识变更线索缺少有效的任务范围、来源版本、位置或测试索引');
  }
  const id = digest([project_id, worktree_id, source_id, source_version, rule_id ? ['rule', rule_id] : ['path', path]]);
  return { id, project_id, worktree_id, source_id, source_version, ...(rule_id ? { rule_id } : {}),
    status: 'pending', action: affected_records.length ? 'review' : 'discover',
    task_ids: [task_id], scopes: unique(scopes), test_evidence: unique(test_evidence), affected_records: unique(affected_records),
    locations: [{ path, ...(line !== undefined ? { line } : {}), ...(symbol !== undefined ? { symbol } : {}) }] };
}

function saveClue(db: DatabaseSync, clue: KnowledgeClue) {
  const row = db.prepare('SELECT body FROM clue WHERE id = ?').get(clue.id);
  if (row) {
    const prior = JSON.parse(row.body as string) as KnowledgeClue;
    const locations = new Map([...prior.locations, ...clue.locations].map(item => [JSON.stringify(item), item]));
    clue = { ...clue, action: prior.action === 'review' ? 'review' : clue.action,
      task_ids: unique([...prior.task_ids, ...clue.task_ids]), scopes: unique([...prior.scopes, ...clue.scopes]),
      test_evidence: unique([...prior.test_evidence, ...clue.test_evidence]),
      affected_records: unique([...prior.affected_records, ...clue.affected_records]),
      locations: [...locations.keys()].sort().map(key => locations.get(key)!) };
  }
  const body = JSON.stringify(clue);
  if (row?.body !== body) db.prepare('INSERT OR REPLACE INTO clue(id, project, body) VALUES (?, ?, ?)').run(clue.id, clue.project_id, body);
  return clue;
}

async function recordClues(root: string, clues: KnowledgeClue[], persistence: CluePersistence) {
  if (!clues.length) return { status: 'recorded' as const, clues };
  if (persistence !== 'allow') return { status: 'report_only' as const, code: 'CLUE_PERSISTENCE_NOT_ALLOWED', clues };
  let db: DatabaseSync | undefined;
  try {
    db = (await openClues(root, clues[0].worktree_id, true))!;
    db.exec('BEGIN IMMEDIATE');
    const saved = new Map<string, KnowledgeClue>();
    for (const clue of clues) saved.set(clue.id, saveClue(db, clue));
    db.exec('COMMIT');
    return { status: 'recorded' as const, clues: [...saved.values()] };
  } catch {
    return { status: 'report_only' as const, code: 'CLUE_PERSISTENCE_FAILED', clues };
  } finally { db?.close(); }
}

/** 宿主已判定持久化权限后，以来源、规则与版本登记线索，只保存测试索引。 */
export async function recordKnowledgeClue(root: string, input: ClueInput, persistence: CluePersistence) {
  const result = await recordClues(root, [makeClue(await worktreePin(root), input)], persistence);
  return { status: result.status, ...('code' in result ? { code: result.code } : {}), clue: result.clues[0] };
}

export async function listKnowledgeClues(root: string, project_id: string): Promise<KnowledgeClue[]> {
  const db = await openClues(root, await worktreePin(root), false);
  try {
    return db?.prepare('SELECT body FROM clue WHERE project = ? ORDER BY id').all(project_id)
      .map(row => JSON.parse(row.body as string) as KnowledgeClue) ?? [];
  } finally { db?.close(); }
}

export async function knowledgeChangeFilter(root: string) {
  const managed = [await documentationDirectory(root), ...knowledgeRevisionDirectories(root),
    resolve(root, '.product-docs'), resolve(root, 'docs/knowledge/content'), resolve(root, 'docs/knowledge/reliability')];
  return (absolute: string) => absolute !== resolve(root, 'product-docs.lock.json') &&
    !managed.some(directory => !isOutside(slash(relative(directory, absolute))));
}

export function sourceGapAtPath(source: LocalSnapshot, path: string) {
  return Boolean(source.unavailable?.some(gap => gap.path === '.' || gap.path === path || path.startsWith(gap.path + '/')));
}

/** 从当前开发任务的固定来源重算差异，监听中断后仍可补查。 */
export async function reconcileKnowledgeClues(root: string, input: ReconcileCluesInput, persistence: CluePersistence,
  options?: { observeSource: (source: LocalSnapshot) => void; allowCompletePaths?: boolean }) {
  root = await canonicalProjectPath(root, '.');
  const observed = new Map<string, LocalSnapshot>();
  const run = await inspectRun(root, input.run_id, {
    verifyRun(record) {
      if (record.task.allowed_output !== resolve(root, '.product-docs/runs', input.run_id, 'result')) {
        throw new Error('固定来源任务属于其他工作树');
      }
    },
    observeSource(source) {
      observed.set(source.source_id, source);
      options?.observeSource(source);
    },
  }).catch(() => undefined);
  if (!run) return { status: 'report_only' as const, code: 'CLUE_BASELINE_UNAVAILABLE', clues: [], gaps: [] };
  const missing = (run.source_drift ?? []).filter(({ source_id }) => !observed.has(source_id)).map(({ source_id }) => source_id);
  const gaps = unique([...missing, ...[...observed].filter(([, source]) => source.unavailable?.length).map(([id]) => id)])
    .map(source_id => ({ source_id, code: 'CLUE_SOURCE_RECONCILIATION_INCOMPLETE' }));
  const { snapshots, failure } = await queryRevisions(root, false);
  if (failure && failure.diagnostics[0]?.code !== 'KNOWLEDGE_NOT_FOUND') {
    return { status: 'report_only' as const, code: 'CLUE_KNOWLEDGE_UNAVAILABLE', clues: [], gaps };
  }
  const selected = snapshots?.[0];
  if (selected && selected.raw.project_id !== input.project_id) {
    return { status: 'report_only' as const, code: 'CLUE_PROJECT_MISMATCH', clues: [], gaps };
  }
  const at = Date.now();
  const sides = [];
  if (selected) {
    const projection = projectKnowledge(selected, []);
    const graph = traceProjection({ ...projection, edges: projection.edges.filter(edge => !edge.valid_time || activeAt(edge.valid_time, at)) });
    sides.push(impactSourceSide(selected, graph, at));
  }
  const isBusinessPath = await knowledgeChangeFilter(root);
  const sources = new Map(run.sources.map(source => [source.source_id, source.root]));
  const worktree = await worktreePin(root);
  const clues = matchSourceChanges(root, run, sides, true).flatMap(file => {
    const current = observed.get(file.source_id);
    if (!current || (options?.allowCompletePaths ? sourceGapAtPath(current, file.path) : current.unavailable?.length)) return [];
    const absolute = resolve(sources.get(file.source_id)!, file.path);
    if (!isBusinessPath(absolute)) return [];
    if (input.no_business_impact?.some(reviewed => reviewed.source_id === file.source_id &&
        reviewed.path === file.path && reviewed.source_version === current.snapshot_id)) return [];
    const mappedScopes = file.scopes ?? [];
    const overlapping = input.scopes.filter(scope => mappedScopes.includes(scope));
    // 新入口尚未建立精确关系，集合映射无法覆盖当前任务时保留其申报范围。
    const scopes = overlapping.length || mappedScopes.length && file.basis === 'direct' ? overlapping : input.scopes;
    if (!scopes.length) return [];
    const affected_records = file.basis === 'direct' ? file.affected.map(record => record.id) : [];
    const rules = file.basis === 'direct' ? file.affected.filter(record => record.kind === 'claim') : [];
    return [makeClue(worktree, { project_id: input.project_id, task_id: input.task_id, test_evidence: input.test_evidence,
      scopes, source_id: file.source_id, source_version: current.snapshot_id,
      location: { path: file.path }, ...(rules.length === 1 ? { rule_id: rules[0].id } : {}), affected_records })];
  });
  return { ...await recordClues(root, clues, persistence), gaps };
}
