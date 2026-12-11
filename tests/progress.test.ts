import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { captureLocalSource } from '../src/adapters/sources/local.ts';
import { createSnapshotImpact } from '../src/core/impact.ts';
import { recordProgress } from '../src/core/progress.ts';
import { readMaintenance } from '../src/core/state.ts';

async function edit(root: string, path: string, change: (value: any) => void) {
  const value = JSON.parse(await readFile(join(root, path), 'utf8')); change(value);
  await writeFile(join(root, path), JSON.stringify(value, null, 2) + '\n');
}
async function setup(t: any) {
  const project = await mkdtemp(join(tmpdir(), 'pdocs progress '));
  t.after(() => rm(project, { recursive: true, force: true }));
  const root = join(project, 'package');
  await cp(new URL('../examples/generated-web/', import.meta.url), root, { recursive: true });
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  const evidence = JSON.parse(await readFile(join(root, 'features/requests/evidence.json'), 'utf8')).items[0];
  const target = Object.fromEntries(manifest.sources.map((source: any) => [source.source_id, source.version]));
  const state = await readMaintenance(join(root, 'maintenance.json'));
  const event = { scope_id: state.scopes[0].scope_id, change_id: 'new-check', target, phase: 'verified' as const, outcome: 'passed' as const,
    role_id: evidence.role_id, environment: { sources: target, environment_id: evidence.environment_id, environment_version: evidence.environment_build_version } };
  return { project, root, manifest, evidence, state, target, event };
}

test('通过的核验必须匹配真实记录的角色环境及当前来源，并持久保存依据哈希', async t => {
  const { root, state, event } = await setup(t);
  const result = await recordProgress(root, { baseRevision: state.revision, event, reason: '已逐步复核当前记录中的实际提交结果。' });
  assert.equal(result.status, 'completed');
  const decision = JSON.parse(await readFile(join(root, result.decision), 'utf8'));
  assert.equal(decision.status, 'committed');
  assert.ok(decision.evidence.length > 0);
  assert.match(decision.evidence[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal((await readMaintenance(join(root, 'maintenance.json'))).revision, state.revision + 1);
});

test('角色错误、仅有历史证据或缺少来源证明时保留旧核验进度并记录blocked', async t => {
  const { root, state, event } = await setup(t);
  const wrongRole = await recordProgress(root, { baseRevision: state.revision, event: { ...event, role_id: `role_${randomUUID()}` }, reason: '尝试核验其他角色。' });
  assert.equal(wrongRole.outcome, 'blocked');
  let current = await readMaintenance(join(root, 'maintenance.json'));
  assert.deepEqual(current.scopes[0].verified_through, state.scopes[0].verified_through);
  await edit(root, 'manifest.json', value => { value.sources[0].history_versions = [value.sources[0].version]; value.sources[0].version = 'new-target'; });
  const target = { ...event.target, [Object.keys(event.target)[0]]: 'new-target' };
  await edit(root, 'maintenance.json', value => { value.scopes[0].documented_through = target; });
  const oldEvidence = await recordProgress(root, { baseRevision: current.revision, event: { ...event, target, environment: { ...event.environment, sources: target } }, reason: '旧图不能替代新版本核验。' });
  assert.equal(oldEvidence.outcome, 'blocked');
  current = await readMaintenance(join(root, 'maintenance.json'));
  assert.deepEqual(current.scopes[0].verified_through, state.scopes[0].verified_through);
});

test('分析通过需固定报告覆盖完整来源向量，缺一个来源时不能推进', async t => {
  const { project, root, manifest, state, event } = await setup(t);
  const second = `source_${randomUUID()}`;
  await edit(root, 'manifest.json', value => value.sources.push({ source_id: second, version: 'before-2' }));
  const reports: string[] = [], target: Record<string, string> = {};
  for (const [index, sourceId] of [manifest.sources[0].source_id, second].entries()) {
    const source = join(project, `source-${index}`); await mkdir(source);
    await writeFile(join(source, 'rules.txt'), 'before');
    const before = await captureLocalSource(source, sourceId);
    await writeFile(join(source, 'rules.txt'), 'after');
    const after = await captureLocalSource(source, sourceId);
    const report = await createSnapshotImpact(project, before, after, root);
    target[sourceId] = after.snapshot_id; reports.push(report.output);
  }
  const first = await recordProgress(root, { baseRevision: state.revision, event: { ...event, phase: 'analyzed', target }, reason: '已判断本次两来源规则调整对操作说明的影响。', impact_files: reports.slice(0, 1) });
  assert.equal(first.outcome, 'blocked');
  const next = await recordProgress(root, { baseRevision: first.revision, event: { ...event, phase: 'analyzed', target }, reason: '补齐两个固定来源的分析，未更新部分保留待办。', impact_files: reports });
  assert.equal(next.outcome, 'passed');
  assert.deepEqual((await readMaintenance(join(root, 'maintenance.json'))).scopes[0].analyzed_through, target);
  const decision = JSON.parse(await readFile(join(root, next.decision), 'utf8'));
  assert.equal(decision.impacts.length, 2);
  assert.ok(decision.impacts.every((item: any) => item.file.startsWith('provenance/impacts/') && /^[a-f0-9]{64}$/.test(item.sha256)));
});

test('核验不能只覆盖主来源，也不能仅靠调用者声称已通过', async t => {
  const { root, manifest, state, event } = await setup(t);
  const second = `source_${randomUUID()}`;
  const target = { ...event.target, [second]: 'fixed-shared-rules' };
  await edit(root, 'manifest.json', value => value.sources.push({ source_id: second, version: target[second] }));
  await edit(root, 'maintenance.json', value => { value.scopes[0].documented_through = target; });
  const blocked = await recordProgress(root, { baseRevision: state.revision, event: { ...event, target, environment: { ...event.environment, sources: target } }, reason: '共享规则来源也需要关联当前实际运行记录。' });
  assert.equal(blocked.outcome, 'blocked');
  assert.match(blocked.reason, /缺少来源/);
  const nextState = await readMaintenance(join(root, 'maintenance.json'));
  assert.deepEqual(nextState.scopes[0].verified_through, state.scopes[0].verified_through);
  assert.equal(manifest.sources.length, 1);
});

test('跳过正文事务、缺少原因、过期revision及共享写锁都不会推进状态', async t => {
  const { root, state, event } = await setup(t);
  await assert.rejects(recordProgress(root, { baseRevision: state.revision, event: { ...event, phase: 'documented' }, reason: '不能跳过事务。' }), (error: any) => error.code === 'USE_UPDATE_TRANSACTION');
  await assert.rejects(recordProgress(root, { baseRevision: state.revision, event, reason: '' }), /必须说明/);
  await assert.rejects(recordProgress(root, { baseRevision: state.revision + 1, event, reason: '过期。' }), (error: any) => error.code === 'STALE_REVISION');
  await writeFile(join(root, 'maintenance.json.lock'), 'another-writer');
  await assert.rejects(recordProgress(root, { baseRevision: state.revision, event, reason: '记录当前运行证据。' }), (error: any) => error.code === 'SCOPE_LOCKED');
  assert.deepEqual(await readMaintenance(join(root, 'maintenance.json')), state);
  const decisions = await readdir(join(root, 'provenance/progress'));
  const saved = JSON.parse(await readFile(join(root, 'provenance/progress', decisions[0]), 'utf8'));
  assert.equal(saved.status, 'rejected');
});

test('分析依据不能从资料包外或符号链接读取', async t => {
  const { project, root, state, event } = await setup(t);
  await assert.rejects(recordProgress(root, { baseRevision: state.revision, event: { ...event, phase: 'analyzed' }, reason: '读取报告。', impact_files: [join(project, 'outside.json')] }), /资料包内/);
  const outside = join(project, 'outside'); await mkdir(outside);
  await symlink(outside, join(root, 'provenance/impacts'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(recordProgress(root, { baseRevision: state.revision, event: { ...event, phase: 'analyzed' }, reason: '读取报告。', impact_files: [`provenance/impacts/impact_${randomUUID()}.json`] }), /符号链接/);
});
