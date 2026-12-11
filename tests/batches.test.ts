import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createBatch, claimBatchItem, finishBatchItem, resumeBatch, batchReport, mergeBatchProgress } from '../src/core/batches.ts';

const scope = 'feature_00000000-0000-4000-8000-000000000001';
const target = { 'source_00000000-0000-4000-8000-000000000001': 'fixture-v1' };
const options = (items = [{ scope_id: scope, title: '申请说明' }], maxItems = 1) => ({ items, environment_id: 'demo', target, budget: { max_items: maxItems, max_attempts: 2 } });
async function sample() {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-batch-'));
  await cp('examples/minimal', join(root, 'result'), { recursive: true });
  const content = await readFile(join(root, 'result/README.md'));
  return { root, result: { status: 'completed' as const, result_directory: join(root, 'result'), evidence: [{ file: 'README.md', sha256: createHash('sha256').update(content).digest('hex') }] } };
}

test('分批执行预算保留完整分母，恢复后继续剩余项并核对证据', async () => {
  const { root, result } = await sample();
  try {
    const batch = await createBatch(root, options([{ scope_id: scope, title: '申请说明' }, { scope_id: 'report', title: '审批统计' }]));
    const first = await claimBatchItem(root, batch.batch_id, batch.items[0].item_id);
    await assert.rejects(claimBatchItem(root, batch.batch_id, batch.items[1].item_id), /预算已用尽/);
    await assert.rejects(finishBatchItem(root, batch.batch_id, first.item.item_id, first.token, { status: 'completed' }), /真实证据/);
    await finishBatchItem(root, batch.batch_id, first.item.item_id, first.token, result);
    assert.equal((await batchReport(root, batch.batch_id)).total, 2);
    assert.equal((await resumeBatch(root, batch.batch_id)).completed, 1);
    const second = await claimBatchItem(root, batch.batch_id, batch.items[1].item_id);
    await finishBatchItem(root, batch.batch_id, second.item.item_id, second.token, { status: 'blocked', reason: '统计环境尚未部署' });
    const report = await batchReport(root, batch.batch_id);
    assert.equal(report.total, 2);
    assert.equal(report.completed, 1);
    assert.equal(report.blocked, 1);
    const merged = await mergeBatchProgress(root, batch.batch_id, 0);
    assert.equal(merged.merged.length, 2);
    await assert.rejects(mergeBatchProgress(root, batch.batch_id, 0), /修订已变化/);
    await writeFile(join(root, 'result/README.md'), '证据已被后续修改');
    const resumed = await resumeBatch(root, batch.batch_id);
    assert.equal(resumed.completed, 0);
    assert.equal(resumed.blocked, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('同一范围拒绝跨批次并发，独立范围可以同时认领，失败预算不会伪装通过', async () => {
  const { root } = await sample();
  try {
    const first = await createBatch(root, options());
    const second = await createBatch(root, options());
    const third = await createBatch(root, options([{ scope_id: 'other', title: '独立范围' }]));
    const a = await claimBatchItem(root, first.batch_id, first.items[0].item_id);
    await assert.rejects(claimBatchItem(root, second.batch_id, second.items[0].item_id), /EEXIST/);
    const b = await claimBatchItem(root, third.batch_id, third.items[0].item_id);
    await finishBatchItem(root, first.batch_id, a.item.item_id, a.token, { status: 'failed', reason: '业务断言失败' });
    await finishBatchItem(root, third.batch_id, b.item.item_id, b.token, { status: 'failed', reason: '独立范围失败' });
    await resumeBatch(root, first.batch_id);
    const retry = await claimBatchItem(root, first.batch_id, first.items[0].item_id);
    await finishBatchItem(root, first.batch_id, retry.item.item_id, retry.token, { status: 'failed', reason: '重试仍失败' });
    await resumeBatch(root, first.batch_id);
    await assert.rejects(claimBatchItem(root, first.batch_id, first.items[0].item_id), /重试预算/);
    assert.equal((await batchReport(root, first.batch_id)).completed, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('计划分母不能删除项目缩小，核验阶段不能用未运行示例证明成功', async () => {
  const { root, result } = await sample();
  try {
    const batch = await createBatch(root, options([{ scope_id: scope, title: '运行核验', phase: 'verified' } as any]));
    const claimed = await claimBatchItem(root, batch.batch_id, batch.items[0].item_id);
    await assert.rejects(finishBatchItem(root, batch.batch_id, claimed.item.item_id, claimed.token, { ...result, environment: { sources: target, environment_id: 'demo', environment_version: 'not-run' } }), /实际运行证据/);
    const path = join(root, 'docs/product/provenance/batches', batch.batch_id + '.json');
    const altered = JSON.parse(await readFile(path, 'utf8'));
    altered.items = [];
    await writeFile(path, JSON.stringify(altered));
    await assert.rejects(batchReport(root, batch.batch_id), /范围分母/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('真实 Git 工作树共享范围锁，进度合并前必须同步全局修订', async () => {
  const { root, result } = await sample();
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-worktree-'));
  const worktree = join(outside, 'child');
  const git = (...args: string[]) => {
    const command = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(command.status, 0, command.stderr);
  };
  try {
    // 此场景复用原始证据字节，避免 Git 的平台换行转换改变哈希。
    await writeFile(join(root, '.gitattributes'), '* -text\n');
    git('init', '-b', 'main'); git('add', '.'); git('-c', 'user.name=样例作者', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', '准备工作树');
    git('worktree', 'add', '-b', 'child', worktree);
    const first = await createBatch(root, options());
    const second = await createBatch(worktree, options());
    assert.equal(first.project_key, second.project_key);
    assert.notEqual(first.worktree_key, second.worktree_key);
    const claimed = await claimBatchItem(root, first.batch_id, first.items[0].item_id);
    await assert.rejects(claimBatchItem(worktree, second.batch_id, second.items[0].item_id), /EEXIST/);
    await finishBatchItem(root, first.batch_id, claimed.item.item_id, claimed.token, result);
    await mergeBatchProgress(root, first.batch_id, 0);
    const childClaim = await claimBatchItem(worktree, second.batch_id, second.items[0].item_id);
    await finishBatchItem(worktree, second.batch_id, childClaim.item.item_id, childClaim.token, { ...result, result_directory: join(worktree, 'result') });
    await assert.rejects(mergeBatchProgress(worktree, second.batch_id, 0), /其他工作树/);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('执行进程退出后恢复认领记录与批次锁，尚未交付的项保持受阻', async () => {
  const { root } = await sample();
  try {
    const batch = await createBatch(root, options());
    const module = pathToFileURL(join(process.cwd(), 'src/core/batches.ts')).href;
    const source = `import { claimBatchItem } from ${JSON.stringify(module)}; await claimBatchItem(${JSON.stringify(root)}, ${JSON.stringify(batch.batch_id)}, ${JSON.stringify(batch.items[0].item_id)});`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    await writeFile(join(root, '.product-docs/batch-locks', batch.batch_id + '.lock'), JSON.stringify({ pid: child.pid }));
    const resumed = await resumeBatch(root, batch.batch_id);
    assert.equal(resumed.completed, 0);
    assert.equal(resumed.blocked, 1);
    const retry = await claimBatchItem(root, batch.batch_id, batch.items[0].item_id);
    assert.equal(retry.item.attempts, 2);
    await finishBatchItem(root, batch.batch_id, retry.item.item_id, retry.token, { status: 'blocked', reason: '演示环境未准备' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
