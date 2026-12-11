import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { handleLifecycleEvent, resolveReminder } from '../src/core/events.ts';

const identity = { project_id: 'project-a', worktree_id: 'worktree-a', session_id: 'session-a' };
const suggestion = { business_impact: '申请提交条件变化', reason: '固定来源变化影响提交规则', actions: ['复核提交前提'], source_version: 'v2', environment: '测试环境待部署' };

test('重复结束事件去重，启动恢复未完成建议，同会话不重复提醒', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-events-'));
  try {
    const first = await handleLifecycleEvent(root, { ...identity, kind: 'Stop', fingerprint: 'change-a', scope: ['submit', 'approve'], suggestion });
    assert.equal(first.reminders.length, 1);
    const repeated = await handleLifecycleEvent(root, { ...identity, kind: 'Stop', fingerprint: 'change-a', scope: ['approve', 'submit'], suggestion });
    assert.equal(repeated.status, 'deduplicated');
    const started = await handleLifecycleEvent(root, { ...identity, session_id: 'next-session', kind: 'SessionStart' });
    assert.equal(started.reminders.length, 1);
    assert.equal((await handleLifecycleEvent(root, { ...identity, session_id: 'next-session', kind: 'SessionStart' })).reminders.length, 0);
    await resolveReminder(root, started.reminders[0].id, '已更新正文且测试环境核验通过');
    assert.equal((await handleLifecycleEvent(root, { ...identity, session_id: 'third-session', kind: 'SessionStart' })).reminders.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('退出仅存任务检查点，不采纳重任务建议，恢复按工作树隔离', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-events-'));
  try {
    const ended = await handleLifecycleEvent(root, { ...identity, kind: 'SessionEnd', pending_runs: ['run-a'], fingerprint: 'change-a', suggestion });
    assert.equal(ended.reminders.length, 0);
    const restored = await handleLifecycleEvent(root, { ...identity, kind: 'SessionStart' });
    assert.deepEqual(restored.pending_runs, ['run-a']);
    assert.deepEqual((await handleLifecycleEvent(root, { ...identity, worktree_id: 'other', kind: 'SessionStart' })).pending_runs, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('事件重入和资料自身变化直接返回，不创建状态文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-events-'));
  try {
    assert.equal((await handleLifecycleEvent(root, { ...identity, kind: 'Stop', stop_hook_active: true })).status, 'ignored');
    assert.equal((await handleLifecycleEvent(root, { ...identity, kind: 'Stop', origin: 'product-docs' })).status, 'ignored');
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('状态路径符号链接与未知格式都不能被覆盖', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-events-'));
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-events-outside-'));
  try {
    await mkdir(join(root, 'docs/product/provenance'), { recursive: true });
    await symlink(outside, join(root, 'docs/product/provenance/events'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(handleLifecycleEvent(root, { ...identity, kind: 'SessionStart' }), /符号链接/);
    await rm(join(root, 'docs/product/provenance/events'), { recursive: true });
    await mkdir(join(root, 'docs/product/provenance/events'));
    await writeFile(join(root, 'docs/product/provenance/events/state.json'), '{"schema_version":"2.0"}');
    await assert.rejects(handleLifecycleEvent(root, { ...identity, kind: 'SessionStart' }), /格式不受支持/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});
