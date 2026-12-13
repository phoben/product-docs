import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { digest } from '../../schema/knowledge.ts';
import { withProjectDependencyLock } from '../../dependencies/project-lock.ts';
import { readOptional, writeOnce } from '../knowledge/transaction.ts';
import { canonicalPath, canonicalProjectPath } from '../paths.ts';
import { missing, object, type Finding } from './inventory.ts';
import { inspectMigration, planMigration } from './plan.ts';
import { convertMigration, copyOriginals, firstRevision } from './convert.ts';

const reviewFindings = new Set(['block_conflict', 'missing_baseline', 'user_takeover']);
export const workspace = '.product-docs/migrations';
export const migrationLock = workspace + '/write.lock';
export const validMigrationId = (id: string) => /^migration_[0-9a-f]{64}$/.test(id);

export const blocked = (code: string, message: string, findings: Finding[] = []) => ({ status: 'blocked', code, message, findings });

function checkPlan(plan: Awaited<ReturnType<typeof planMigration>>, planId: string) {
  const findings = plan.findings.filter(item => (item.blocking && !reviewFindings.has(item.code)) ||
    ['legacy_hook_writer', 'shared_source_worktrees'].includes(item.code));
  if (plan.plan_id !== planId) findings.push({ code: 'original_changed', path: '.', blocking: true,
    message: '当前盘点与固定计划的输入摘要不符，请重新预检' });
  const docs = plan.docs_dir.toLowerCase();
  const targets = ['docs/knowledge/revisions', 'docs/knowledge/content'];
  if (docs === '.' || targets.some(target => docs === target || target.startsWith(docs + '/') || docs.startsWith(target + '/'))) {
    findings.push({ code: 'target_overlaps_legacy', path: plan.docs_dir, blocking: true,
      message: '旧资料目录和新知识修订相互包含，切换会影响旧入口，请先核对资料布局' });
  }
  return findings;
}

export async function previousReceipt(root: string, local: string, planId: string) {
  const text = await readOptional(root, local + '/receipt.json');
  if (!text) return;
  const raw = await readOptional(root, firstRevision);
  if (!raw) return;
  const receipt: unknown = JSON.parse(text);
  const { digest: saved, ...body } = JSON.parse(raw);
  if (object(receipt) && receipt.status === 'completed' && receipt.plan_id === planId && receipt.revision_digest === saved &&
      object(body.migration) && body.migration.plan_id === planId && digest(body) === saved) return receipt;
}

async function pendingMigration(directory: string) {
  try { return (await readdir(directory)).some(name => name === 'write.lock' || /^migration_[0-9a-f]{64}$/.test(name)); }
  catch (error) { if (missing(error)) return false; throw error; }
}

async function volumeOf(path: string): Promise<number> {
  try { return (await stat(path)).dev; }
  catch (error) { if (missing(error) && dirname(path) !== path) return volumeOf(dirname(path)); throw error; }
}

export async function applyMigration(project: string, planId: string, writers?: string) {
  if (!validMigrationId(planId)) return blocked('INVALID_MIGRATION_PLAN', '请指定本项目 migrate plan 返回的完整计划编号');
  const root = await canonicalPath(project);
  const local = workspace + '/' + planId;
  const incomplete = () => blocked('MIGRATION_INCOMPLETE', '发现切换工作区或写锁，请核对事务记录后恢复；两版原件均须保留');
  const preconditions = (findings: Finding[]) => blocked('MIGRATION_PRECONDITIONS', '切换条件未满足，请核对所列事项后重新预检', findings);
  try {
    const previous = await previousReceipt(root, local, planId);
    if (previous) return previous;
  } catch { return incomplete(); }
  if (writers !== 'paused') return blocked('LEGACY_WRITERS_UNCONFIRMED', '暂停旧客户端、脚本和监听并核对停写后，请使用 --legacy-writers paused');
  const stageRoot = await canonicalProjectPath(root, workspace);
  if (await pendingMigration(stageRoot)) return incomplete();
  const inspected = await inspectMigration(root);
  const findings = checkPlan(inspected.plan, planId);
  if (findings.length) return preconditions(findings);
  const target = await canonicalProjectPath(root, firstRevision);
  const devices = await Promise.all([volumeOf(root), volumeOf(stageRoot), volumeOf(target)]);
  if (new Set(devices).size !== 1) return blocked('MIGRATION_VOLUME_MISMATCH', '项目、备份和修订的提交位置必须在同一卷');

  // 旧二进制不认识本锁。操作者必须先停掉旧客户端；此锁串行化同一工作树内的迁移进程。
  const owner = { schema_version: '1.0', stage: 'staging', plan_id: planId,
    input_sha256: inspected.plan.original.before_sha256, converter_version: inspected.plan.converter_version,
    old_writers: 'operator_confirmed_paused', pid: process.pid, revision_path: firstRevision };
  try {
    await mkdir(stageRoot, { recursive: true });
    if (!await writeOnce(root, migrationLock, JSON.stringify(owner) + '\n')) return incomplete();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return incomplete();
    throw error;
  }
  const staging = join(stageRoot, planId);
  let phase = 'staging';
  try {
    if ((await readdir(stageRoot)).some(name => /^migration_[0-9a-f]{64}$/.test(name))) return incomplete();
    const fresh = checkPlan(await planMigration(root), planId);
    if (fresh.length) return preconditions(fresh);
    await mkdir(staging, { mode: 0o700 });
    if (!await writeOnce(root, local + '/started.json', JSON.stringify(owner) + '\n')) return incomplete();
    const backup = join(staging, 'original');
    phase = 'backup';
    const copied = await copyOriginals(inspected.original, backup);
    phase = 'conversion';
    const prepared = await convertMigration(staging, backup, local, inspected.plan, copied);
    if (!await writeOnce(root, local + '/receipt.json', JSON.stringify(prepared.receipt, null, 2) + '\n')) return incomplete();

    phase = 'commit';
    return await withProjectDependencyLock(root, async () => {
      const current = await inspectMigration(root, { lockingDependencies: true });
      const final = checkPlan(current.plan, planId);
      if (final.length) return preconditions(final);
      // 整份 2.0 修订是提交点，旧配置与旧正文仍可由原入口读取。原子提交拒绝覆盖并发发布。
      if (!await writeOnce(root, firstRevision, prepared.contents)) {
        return blocked('TARGET_CHANGED', '切换目标已有其他写入，隔离区和原件保留供核对');
      }
      return prepared.receipt;
    });
  } catch (error) {
    const previous = phase === 'commit' ? await previousReceipt(root, local, planId).catch(() => undefined) : undefined;
    if (previous) return previous;
    const errno = (error as NodeJS.ErrnoException).code;
    return { ...blocked('MIGRATION_STAGE_FAILED', '迁移未完成，切换工作区和日志保留供核对'), phase,
      ...(typeof errno === 'string' && /^[A-Z_]+$/.test(errno) ? { errno } : {}) };
  } finally {
    await unlink(await canonicalProjectPath(root, migrationLock)).catch(() => undefined);
  }
}
