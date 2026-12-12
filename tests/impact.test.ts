import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureLocalSource, type LocalSnapshot } from '../src/adapters/sources/local.ts';
import { compareSnapshots, planImpact, createImpact } from '../src/core/impact.ts';
import { createRun } from '../src/core/runs.ts';
import type { EntityRecord } from '../src/schema/types.ts';

test('多来源影响分析不会因主来源未变化而漏掉第二来源', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-multi-impact-'));
  try {
    const first = join(root,'first'), second = join(root,'second');
    await mkdir(first); await mkdir(second);
    await writeFile(join(first,'app.txt'),'第一个来源'); await writeFile(join(second,'app.txt'),'第二个来源旧条件');
    const run = await createRun(root,[first,second]);
    await writeFile(join(second,'app.txt'),'第二个来源新条件');
    const result = await createImpact(root,{fromRun:run.run_id});
    assert.ok('source_impacts' in result);
    assert.equal(result.status,'needs_agent');
    assert.equal(result.source_impacts?.length,2);
    assert.equal(result.unmapped_changes.length,1);
    assert.equal((result.unmapped_changes[0] as {source_id:string}).source_id,run.sources[1].source_id);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('普通目录两轮变化识别正文差异、删除、新增和有依据的改名', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-diff-'));
  try {
    await writeFile(join(root, 'rules.txt'), '第一行\n原条件\n第三行\n');
    await writeFile(join(root, 'old.txt'), '保持的内容');
    await writeFile(join(root, 'removed.txt'), '将被删除');
    const before = await captureLocalSource(root, 'same-source');
    await writeFile(join(root, 'rules.txt'), '第一行\n新条件\n第三行\n');
    await rename(join(root, 'old.txt'), join(root, 'new.txt'));
    await rm(join(root, 'removed.txt'));
    await writeFile(join(root, 'added.txt'), '新增内容');
    const after = await captureLocalSource(root, 'same-source');
    const diff = compareSnapshots(before, after);
    assert.deepEqual(diff.changes.map(item => [item.path, item.kind]), [['added.txt', 'added'], ['new.txt', 'renamed'], ['removed.txt', 'deleted'], ['rules.txt', 'modified']]);
    assert.deepEqual(diff.changes.find(item => item.path === 'rules.txt')?.edit, { first_line: 2, removed: ['原条件'], added: ['新条件'] });
    assert.match(diff.diagnostics.join(' '), /不能直接判定业务功能下线/);
    assert.equal(compareSnapshots(after, await captureLocalSource(root, 'same-source')).changes.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('缺少旧内容时明确文件级降级，同哈希多份文件不臆测改名', () => {
  const before = { source_id: 's', root: '/source', snapshot_id: 'v1', rules_version: '1', files: [
    { path: 'a', hash: 'h', size: 1 }, { path: 'b', hash: 'h', size: 1 }, { path: 'rule', hash: 'old', size: 1 },
  ] } as LocalSnapshot;
  const after = { ...before, snapshot_id: 'v2', files: [
    { path: 'c', hash: 'h', size: 1, content: 'a' }, { path: 'rule', hash: 'new', size: 1, content: 'b' },
  ] };
  const diff = compareSnapshots(before, after);
  assert.equal(diff.changes.some(item => item.kind === 'renamed'), false);
  assert.equal(diff.changes.find(item => item.path === 'rule')?.precision, 'file');
  assert.match(diff.diagnostics.join(' '), /缺少可恢复的正文/);
  assert.throws(() => compareSnapshots(before, { ...after, source_id: 'another' }), /同一来源/);
});

test('按证据反查及关系扩展候选，无关成品不被纳入，未归属文件保留', () => {
  const entities = new Map<string, EntityRecord>();
  const add = (id: string, kind: string, value: Record<string, unknown>) => entities.set(id, { id, kind, file: id + '.json', value });
  add('evidence', 'evidence', { source_id: 'source', source_version: 'v1', location: { file: 'permissions.ts' }, conclusion_refs: [{ block_id: 'condition' }] });
  add('feature', 'feature', { text_ref: { block_id: 'condition' }, journey_ids: ['journey'] });
  add('journey', 'journey', { steps: [{ id: 'step' }] });
  add('step', 'step', { text_ref: { block_id: 'submit' }, asset_refs: ['image'] });
  add('image', 'asset', {});
  add('pdf', 'publication', { input_ids: ['step'] });
  add('unrelated-pdf', 'publication', { input_ids: ['other-step'] });
  const result = planImpact({ source_id: 'source', from: 'v1', to: 'v2', diagnostics: [], changes: [
    { path: 'permissions.ts', kind: 'modified', precision: 'content' }, { path: 'new-module.ts', kind: 'added', precision: 'content' },
  ] }, entities);
  assert.equal(result.status, 'needs_agent');
  assert.deepEqual(result.candidates.map(item => item.id), ['evidence', 'feature', 'image', 'journey', 'pdf', 'step']);
  assert.deepEqual(result.unmapped_changes.map(item => item.path), ['new-module.ts']);
  assert.ok(result.candidates.every(item => item.decision === 'needs_agent' && item.reasons.length > 0));
  assert.equal(planImpact({ source_id: 'source', from: 'v1', to: 'v1', diagnostics: [], changes: [] }, entities).status, 'completed');
});

test('粗粒度来源关系仅扩大候选，不清除未归属文件', () => {
  const entities = new Map<string, EntityRecord>([
    ['relation', { id: 'relation', kind: 'relation', file: 'relations.json', value: { from: 'source', to: 'feature', type: 'supports', applicable_version: 'v0' } }],
    ['feature', { id: 'feature', kind: 'feature', file: 'feature.json', value: { text_ref: { block_id: 'intro' }, journey_ids: [] } }],
  ]);
  const result = planImpact({ source_id: 'source', from: 'v1', to: 'v2', diagnostics: [], changes: [{ path: 'new.ts', kind: 'added', precision: 'file' }] }, entities);
  assert.deepEqual(result.candidates.map(item => item.id), ['feature']);
  assert.equal(result.unmapped_changes.length, 1);
  assert.match(result.diagnostics[0], /依据版本与比较起点不同/);
});

test('从固定任务到工作区创建可移交的持久影响记录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-impact-'));
  try {
    await mkdir(join(root, 'source'));
    await writeFile(join(root, 'source/rule.txt'), '旧条件');
    const baseline = await createRun(root, 'source');
    await writeFile(join(root, 'source/rule.txt'), '新条件');
    const result = await createImpact(root, { fromRun: baseline.run_id });
    assert.equal(result.status, 'needs_agent');
    assert.equal(result.diff.changes[0].kind, 'modified');
    assert.equal(result.unmapped_changes.length, 1);
    assert.match(result.output, /provenance/);
    await rm(join(root, '.product-docs'), { recursive: true });
    const saved = JSON.parse(await readFile(result.output, 'utf8'));
    assert.equal(result.source_before.files[0].content, '旧条件');
    assert.equal(saved.source_before.files[0].content_ref, saved.source_before.files[0].hash);
    assert.equal(saved.diff.changes[0].edit.removed[0], '旧条件');
    assert.equal(saved.diff.changes[0].edit.added[0], '新条件');
  } finally { await rm(root, { recursive: true, force: true }); }
});
