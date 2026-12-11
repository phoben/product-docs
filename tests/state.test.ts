import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyProgress, createMaintenance, readMaintenance, saveMaintenance, StateError } from '../src/core/state.ts';

const target = { app: 'commit-b', shared: 'rules-a' };
const event = { scope_id: 'requests', change_id: 'change-1', target };
function documented() {
  const analyzed = applyProgress(createMaintenance(['requests', 'search']), { ...event, phase: 'analyzed', outcome: 'passed' });
  return applyProgress(analyzed, { ...event, phase: 'documented', outcome: 'passed' });
}

test('完整资料示例的维护记录可由状态读写器读取', async () => {
  const sample = await readMaintenance(fileURLToPath(new URL('../examples/minimal/maintenance.json', import.meta.url)));
  assert.equal(sample.kind, 'maintenance');
  assert.equal(sample.scopes[0].pending_changes[0].status, 'blocked');
});

test('正文完成而运行环境仍为旧版时只留下核验待办', () => {
  const current = documented();
  const next = applyProgress(current, { ...event, phase: 'verified', outcome: 'passed',
    environment: { sources: { app: 'commit-a', shared: 'rules-a' }, environment_id: 'test', environment_version: 'build-a' } });
  assert.deepEqual(next.scopes[0].documented_through, target);
  assert.equal(next.scopes[0].verified_through, null);
  assert.equal(next.scopes[0].pending_changes[0].status, 'blocked');
  assert.deepEqual(next.scopes[1], current.scopes[1]);
  assert.equal(current.scopes[0].pending_changes.length, 0);
});

test('对应版本通过后只解决相同变化和阶段的待办', () => {
  let state = applyProgress(documented(), { ...event, phase: 'verified', outcome: 'blocked', reason: '尚未部署' });
  state = applyProgress(state, { ...event, change_id: 'change-2', phase: 'documented', outcome: 'conflict', reason: '人工补充冲突' });
  state = applyProgress(state, { ...event, phase: 'verified', outcome: 'passed',
    environment: { sources: { shared: 'rules-a', app: 'commit-b' }, environment_id: 'test', environment_version: 'build-b' } });
  assert.equal(state.scopes[0].verified_through?.environment_version, 'build-b');
  assert.deepEqual(state.scopes[0].pending_changes.map(item => item.change_id), ['change-2']);
});

test('未完成相同版本分析时不能推进正文', () => {
  assert.throws(() => applyProgress(createMaintenance(['requests']), { ...event, phase: 'documented', outcome: 'passed' }),
    (error: unknown) => error instanceof StateError && error.code === 'ANALYSIS_REQUIRED');
});

test('新目标运行受阻时保留以前通过的核验版本', () => {
  let state = applyProgress(documented(), { ...event, phase: 'verified', outcome: 'passed',
    environment: { sources: target, environment_id: 'test', environment_version: 'build-b' } });
  const newer = { ...event, target: { app: 'commit-c', shared: 'rules-a' } };
  state = applyProgress(state, { ...newer, phase: 'analyzed', outcome: 'passed' });
  state = applyProgress(state, { ...newer, phase: 'documented', outcome: 'passed' });
  state = applyProgress(state, { ...newer, phase: 'verified', outcome: 'passed' });
  assert.equal(state.scopes[0].verified_through?.sources.app, 'commit-b');
  assert.equal(state.scopes[0].pending_changes[0].target.app, 'commit-c');
});

test('维护记录持久保存、备份旧稿并阻止过期写入', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pdocs-state-'));
  const path = join(directory, 'maintenance.json');
  try {
    const initial = createMaintenance(['requests']);
    await saveMaintenance(path, initial, null);
    const next = applyProgress(initial, { ...event, phase: 'analyzed', outcome: 'passed' });
    await saveMaintenance(path, next, 0);
    assert.deepEqual(await readMaintenance(path), next);
    assert.deepEqual(JSON.parse(await readFile(`${path}.backup`, 'utf8')), initial);
    await assert.rejects(saveMaintenance(path, next, 0), (error: unknown) => error instanceof StateError && error.code === 'STALE_REVISION');
    assert.deepEqual(await readMaintenance(path), next);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('并发锁、未知新版和损坏记录都不会覆盖现有资料', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pdocs-state-'));
  const path = join(directory, 'maintenance.json');
  try {
    const initial = createMaintenance();
    await saveMaintenance(path, initial, null);
    await writeFile(`${path}.lock`, '另一个写入者');
    await assert.rejects(saveMaintenance(path, initial, 0), (error: unknown) => error instanceof StateError && error.code === 'SCOPE_LOCKED');
    await rm(`${path}.lock`);
    for (const content of ['{"schema_version":"2.0","revision":0,"scopes":[]}', '{"schema_version":"1.0","revision":0,"scopes":[{}]}']) {
      await writeFile(path, content);
      await assert.rejects(saveMaintenance(path, initial, 0));
      assert.equal(await readFile(path, 'utf8'), content);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
