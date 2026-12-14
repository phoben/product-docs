import { randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { withProjectDependencyLock, optionalDependencyFile } from '../../dependencies/project-lock.ts';
import { canonicalPath, canonicalProjectPath } from '../paths.ts';
import { readOptional, writeJsonOnce } from '../knowledge/transaction.ts';
import { inspectQueryRevision, queryRevisions } from '../knowledge/store.ts';
import { rebuildQueryIndex } from '../query/index.ts';
import { blocked, migrationLock, previousReceipt, validMigrationId, workspace } from './apply.ts';
import { copyOriginals, firstRevision } from './convert.ts';
import { digest, inventory, missing, object, safeRelative, sha256, type Inventory } from './inventory.ts';
import { inspectMigration } from './plan.ts';

async function json(root: string, path: string): Promise<Record<string, unknown> | undefined> {
  const raw = await readOptional(root, path);
  if (raw === undefined) return;
  const value: unknown = JSON.parse(raw);
  if (!object(value)) throw new Error('迁移记录格式无效');
  return value;
}

function exited(pid: unknown) {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function exists(root: string, path: string) {
  try { return await lstat(await canonicalProjectPath(root, path)); }
  catch (error) { if (!missing(error)) throw error; }
}

async function move(root: string, from: string, to: string) {
  await rename(await canonicalProjectPath(root, from), await canonicalProjectPath(root, to));
}

async function releaseStale(root: string, directory: boolean) {
  const path = await canonicalProjectPath(root, migrationLock);
  if (directory) await rmdir(path);
  else await unlink(path);
}

const revisions = 'docs/knowledge/revisions';
const handoffPaths = [revisions, 'docs/knowledge/content', '.product-docs/inputs/knowledge.json', '.product-docs/knowledge-transactions'];
const watchJournal = '.product-docs/source-watch';
const evidencePaths = ['docs/knowledge/scope-reports', 'docs/knowledge/reliability', '.product-docs/tasks',
  '.product-docs/investigation', '.product-docs/inputs/investigation.json', '.product-docs/inputs/investigation-results',
  watchJournal, '.product-docs/observations'];
const taskInput = /^\.product-docs\/inputs\/task-[a-z0-9-]+\.json$/;
const isEvidencePath = (path: unknown): path is string =>
  typeof path === 'string' && (evidencePaths.includes(path) || taskInput.test(path));

async function addedEvidencePaths(root: string, original: unknown[]) {
  const inputs = await readdir(await canonicalProjectPath(root, '.product-docs/inputs')).catch(error => {
    if (missing(error)) return [];
    throw error;
  });
  const candidates = [...evidencePaths, ...inputs.map(name => '.product-docs/inputs/' + name).filter(path => taskInput.test(path))];
  // 升级前存在的文件仍按旧摘要核对；仅分离升级后新建的工作区。
  return candidates.filter(path => !original.some(entry => object(entry) && typeof entry.path === 'string' &&
    (entry.path === path || entry.path.startsWith(path + '/'))));
}

async function handoffInventory(root: string, additional: readonly string[]) {
  // 监听日志归原工作树，接手目录须从自己的来源重新对账。
  const transferable = additional.filter(path => path !== watchJournal);
  return inventory(await Promise.all([...handoffPaths, ...transferable].map(async label =>
    ({ path: await canonicalProjectPath(root, label), label }))), new Set());
}

async function originalDigest(root: string, entries: unknown) {
  if (!Array.isArray(entries) || !entries.length) return;
  const scopes = [];
  for (const entry of entries) {
    if (!object(entry) || typeof entry.path !== 'string' || !safeRelative(entry.path)) return;
    scopes.push({ path: await canonicalProjectPath(root, entry.path), label: entry.path });
  }
  return (await inventory(scopes, new Set())).sha256;
}
const changed = (expected_sha256: string, actual_sha256: string) => ({
  ...blocked('MIGRATION_EXTERNAL_EDIT', '原件摘要已变化，保留当前文件、隔离备份及日志，请人工核对'), expected_sha256, actual_sha256,
});
const invalid = () => blocked('MIGRATION_EVIDENCE_MISMATCH', '事务日志与实际修订或归档无法对应，保留两版并请人工核对');

async function rollbackState(root: string, local: string, planId: string, intent: Record<string, unknown>) {
  if (intent.plan_id !== planId || typeof intent.handoff !== 'string' ||
      !/^handoff-[0-9a-f-]{36}$/.test(intent.handoff) ||
      !sha256(intent.legacy_sha256) || !sha256(intent.knowledge_sha256) || !sha256(intent.revisions_sha256) ||
      !sha256(intent.revision_digest) || !Number.isSafeInteger(intent.revision)) return invalid();
  const handoff = local + '/' + intent.handoff;
  const additional = intent.evidence_paths ?? [];
  if (!Array.isArray(additional) || !additional.every(isEvidencePath) || new Set(additional).size !== additional.length) return invalid();
  const preserved = await handoffInventory(await canonicalProjectPath(root, handoff), additional);
  if (preserved.sha256 !== intent.knowledge_sha256) return invalid();
  // 新版输入和事务单独保存。核对旧备份时使用其独立目录，避免两种内容的共享父目录改变摘要。
  const legacyCopy = await canonicalProjectPath(root, local + '/original');
  if (await originalDigest(legacyCopy, intent.legacy_entries) !== intent.legacy_sha256) return invalid();
  const retired = local + '/retired-revisions';
  const snapshot = async (path: string) => inventory([{ path: await canonicalProjectPath(root, path), label: revisions }], new Set());
  if (await exists(root, retired)) {
    if (await exists(root, revisions) || (await snapshot(retired)).sha256 !== intent.revisions_sha256) return invalid();
  } else {
    const current = await inspectMigration(root, { recovery: true, lockingDependencies: true, handoffPaths: additional });
    if (current.original.sha256 !== intent.legacy_sha256) return changed(intent.legacy_sha256, current.original.sha256);
    if ((await snapshot(revisions)).sha256 !== intent.revisions_sha256 ||
        (await handoffInventory(root, additional)).sha256 !== intent.knowledge_sha256) return invalid();
    // 保存副本后，用同卷目录改名一次撤下全部新修订。旧资料及其原有配置始终可读。
    await move(root, revisions, retired);
  }
  return { status: 'completed', action: 'rolled_back', plan_id: planId, handoff, input_sha256: intent.legacy_sha256,
    revision: intent.revision, revision_digest: intent.revision_digest };
}

async function prepareRollback(root: string, local: string, planId: string, legacyFiles: Inventory, additional: string[]) {
  const history = await queryRevisions(root, true);
  if (history.failure) return invalid();
  for (const revision of history.snapshots) if ((await inspectQueryRevision(root, revision)).failure) return invalid();
  const original = await handoffInventory(root, additional);
  const active = await inventory([{ path: await canonicalProjectPath(root, revisions), label: revisions }], new Set());
  const handoff = 'handoff-' + randomUUID();
  const target = await canonicalProjectPath(root, local + '/' + handoff);
  await copyOriginals(legacyFiles, target);
  await copyOriginals(original, target);
  const saved = await queryRevisions(target, true);
  const head = history.snapshots.at(-1)!;
  if (saved.failure || saved.snapshots.at(-1)?.digest !== head.digest) return invalid();
  const intent = { plan_id: planId, handoff, legacy_sha256: legacyFiles.sha256, knowledge_sha256: original.sha256,
    revisions_sha256: active.sha256, revision: head.raw.revision, revision_digest: head.digest,
    legacy_entries: legacyFiles.entries, evidence_paths: additional, writer_pid: process.pid };
  if (!await writeJsonOnce(root, local + '/rollback.json', intent)) return invalid();
  return rollbackState(root, local, planId, intent);
}

export async function recoverMigration(project: string, planId: string, command: 'recover' | 'rollback', writers?: string) {
  if (!validMigrationId(planId)) return blocked('INVALID_MIGRATION_PLAN', '请指定本项目的完整迁移计划编号');
  if (writers !== 'paused') return blocked('LEGACY_WRITERS_UNCONFIRMED', '请先暂停本项目及共享来源的全部读写客户端中的写入，再确认 --legacy-writers paused');
  const root = await canonicalPath(project);
  const local = workspace + '/' + planId;
  try {
    const journal = await json(root, local + '/started.json');
    const lock = await exists(root, migrationLock);
    const owner = lock?.isDirectory() ? journal : await json(root, migrationLock);
    if (lock && (!owner || owner.plan_id !== planId || !exited(owner.pid)))
      return blocked('MIGRATION_WRITER_ACTIVE', '迁移写入仍在运行或锁归属无法确认，保留现场');
    const started = journal ?? owner;
    if (!started) {
      if (command === 'recover' && !lock && await exists(root, workspace)) {
        const undone = (await readdir(await canonicalProjectPath(root, workspace))).find(name => name.startsWith('undone-' + planId + '-'));
        if (undone) {
          const entry = await json(root, workspace + '/' + undone + '/undone.json');
          if (entry?.plan_id === planId) return entry;
        }
      }
      return blocked('MIGRATION_NOT_FOUND', '本工作树没有此计划的迁移日志');
    }
    if (started.plan_id !== planId || started.revision_path !== firstRevision || !sha256(started.input_sha256) ||
        owner && (owner.input_sha256 !== started.input_sha256 || owner.pid !== started.pid)) return invalid();
    const expected = started.input_sha256;
    const rollbackIntent = await json(root, local + '/rollback.json');
    const dependencyLock = await optionalDependencyFile(root, '.product-docs/dependencies/project-write.lock');
    const dependencyPid: unknown = dependencyLock === null ? undefined : JSON.parse(dependencyLock).pid;
    const recoverLock = exited(dependencyPid) && (Boolean(lock) && dependencyPid === started.pid ||
      rollbackIntent?.plan_id === planId && dependencyPid === rollbackIntent.writer_pid);
    return await withProjectDependencyLock(root, async () => {
      const currentLock = await exists(root, migrationLock);
      if (Boolean(currentLock) !== Boolean(lock) || (lock && !lock.isDirectory() &&
          (await json(root, migrationLock))?.pid !== owner?.pid)) return invalid();
      const intent = await json(root, local + '/rollback.json');
      if (intent) {
        const result = await rollbackState(root, local, planId, intent);
        if (result.status === 'completed' && lock) await releaseStale(root, lock.isDirectory());
        return result;
      }
      const published = await exists(root, firstRevision);
      const archive = published && await readOptional(root, local + '/archive.json');
      const archiveRecord: unknown = archive && JSON.parse(archive);
      const originalEntries = object(archiveRecord) && object(archiveRecord.original) &&
        archiveRecord.original.sha256 === expected && Array.isArray(archiveRecord.original.files) ? archiveRecord.original.files : undefined;
      const revision = published && await json(root, firstRevision);
      if (published && (!archive || !originalEntries || !revision || !object(revision.migration) ||
          revision.migration.archive_sha256 !== digest(archive))) return invalid();
      const additional = originalEntries ? await addedEvidencePaths(root, originalEntries) : [];
      const current = await inspectMigration(root, { recovery: true, lockingDependencies: true, handoffPaths: additional });
      if (current.original.sha256 !== expected) return changed(expected, current.original.sha256);
      const shared = current.plan.findings.filter(item => item.code === 'shared_source_worktrees');
      if (shared.length) return blocked('MIGRATION_PRECONDITIONS', '共享来源仍有其他工作树，请先确认并隔离旧写入', shared);
      if (!published) {
        if (command === 'rollback') return blocked('MIGRATION_NOT_COMMITTED', '尚未发布知识修订，请先恢复中断的迁移');
        const undone = { status: 'completed', action: 'undone', plan_id: planId, input_sha256: expected };
        const location = await exists(root, local);
        const destination = workspace + '/undone-' + planId + '-' + randomUUID();
        if (await exists(root, revisions)) {
          const leftovers = await readdir(await canonicalProjectPath(root, revisions));
          if (leftovers.length && (!location || !await json(root, local + '/receipt.json') ||
              leftovers.some(name => !/^0000000000000001\.json\.[0-9a-f-]{36}\.tmp$/.test(name)))) return invalid();
          if (location) await move(root, revisions, local + '/unpublished-revisions');
          else return invalid();
        }
        if (location) {
          await writeJsonOnce(root, local + '/undone.json', undone);
          // 先解除已确认结束的写锁，计划目录仍在时 apply 不会进入。
          if (lock) await releaseStale(root, lock.isDirectory());
          await move(root, local, destination);
        } else {
          await writeJsonOnce(root, destination + '/undone.json', undone);
          if (lock) await releaseStale(root, lock.isDirectory());
        }
        return undone;
      }
      const completed = await previousReceipt(root, local, planId);
      if (!completed || completed.original_sha256 !== expected ||
          await originalDigest(await canonicalProjectPath(root, local + '/original'), originalEntries) !== expected) return invalid();
      if (command === 'rollback') {
        const result = await prepareRollback(root, local, planId, current.original, additional);
        if (result.status === 'completed' && lock) await releaseStale(root, lock.isDirectory());
        return result;
      }
      const index = await rebuildQueryIndex(root);
      if (index.status !== 'completed') return blocked('MIGRATION_INDEX_FAILED', '已发布修订仍保留，请核对索引失败后重试');
      if (lock) await releaseStale(root, lock.isDirectory());
      return { status: 'completed', action: 'finalized', plan_id: planId, input_sha256: expected,
        revision_digest: completed.revision_digest, index: 'rebuilt', receipt: completed };
    }, recoverLock);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ...blocked('MIGRATION_RECOVERY_BLOCKED', '无法安全恢复迁移，保留现有文件及日志'), ...(code ? { errno: code } : {}) };
  }
}
