import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { applyUpdate, mergeBlocks, recoverUpdate, recordGeneratedBaselines } from '../src/core/update.ts';
import { validatePackage } from '../src/schema/index.ts';

const block = (text: string) => `<!-- product-docs:begin step -->\n${text}\n<!-- product-docs:end step -->`;
test('按稳定块合并并保留块外人工补充，同块冲突和缺基线保持原稿', () => {
  const base = block('点击提交');
  const proposed = block('点击发送');
  const merged = mergeBlocks(base, base + '\n人工备注：请核对内容', proposed);
  assert.equal(merged.text, proposed + '\n人工备注：请核对内容');
  assert.deepEqual(merged.changedBlocks, ['step']);
  const conflict = mergeBlocks(base, block('人工说明'), proposed);
  assert.equal(conflict.text, block('人工说明'));
  assert.deepEqual(conflict.conflicts, ['step']);
  assert.equal(mergeBlocks(null, base, proposed).text, base);
  assert.throws(() => mergeBlocks(base, base, '<!-- product-docs:begin missing -->'), /标记不完整/);
});

async function sample() {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-update-test-'));
  await cp('examples/minimal', root, { recursive: true });
  await recordGeneratedBaselines(root, [{ path: 'README.md', text: await readFile(join(root, 'README.md'), 'utf8') }]);
  return root;
}
const scopeId = 'feature_00000000-0000-4000-8000-000000000001';
const target = { 'source_00000000-0000-4000-8000-000000000001': 'fixture-v1' };
test('局部更新通过暂存校验后发布，相关成品过期，未修改的素材保持原样', async () => {
  const root = await sample();
  try {
    const base = await readFile(join(root, 'README.md'), 'utf8');
    const proposed = base.replace('选择“提交”', '选择“发送申请”');
    const current = base + '\n人工备注：提交前核对申请内容。\n';
    await writeFile(join(root, 'README.md'), current);
    const result = await applyUpdate(root, { baseRevision: 0, scopeId, target, changeId: 'rename', files: [{ path: 'README.md', base, proposed }] });
    assert.equal(result.status, 'completed');
    const text = await readFile(join(root, 'README.md'), 'utf8');
    assert.match(text, /发送申请/);
    assert.match(text, /人工备注/);
    const validated = await validatePackage(root);
    assert.equal(validated.valid, true, JSON.stringify(validated.diagnostics));
    assert.equal([...validated.entities.values()].find(entity => entity.kind === 'publication')!.value.freshness, 'stale');
    const maintenance = JSON.parse(await readFile(join(root, 'maintenance.json'), 'utf8'));
    assert.equal(maintenance.revision, 1);
    assert.equal(maintenance.scopes[0].verified_through, null);
    await assert.rejects(applyUpdate(root, { baseRevision: 0, scopeId, target, changeId: 'old', files: [] }), /修订号已变化/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('冲突原文和新建议均被持久保存，范围保持待处理', async () => {
  const root = await sample();
  try {
    const base = await readFile(join(root, 'README.md'), 'utf8');
    const current = base.replace('选择“提交”', '确认后选择“提交”');
    await writeFile(join(root, 'README.md'), current);
    const result = await applyUpdate(root, { baseRevision: 0, scopeId, target, changeId: 'conflict', files: [{ path: 'README.md', base, proposed: base.replace('选择“提交”', '选择“发送”') }] });
    assert.equal(result.status, 'blocked');
    assert.equal(await readFile(join(root, 'README.md'), 'utf8'), current);
    const journal = JSON.parse(await readFile(join(root, 'provenance/updates', result.update_id + '.journal'), 'utf8'));
    assert.match(journal.suggestions[0].proposed, /选择“发送”/);
    const maintenance = JSON.parse(await readFile(join(root, 'maintenance.json'), 'utf8'));
    assert.ok(maintenance.scopes[0].pending_changes.some(item => item.status === 'conflict'));
    assert.equal((await validatePackage(root)).valid, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('没有可靠生成基线时只能保存建议，伪造基线和坏引用不能写入正文', async () => {
  const root = await sample();
  try {
    const base = await readFile(join(root, 'README.md'), 'utf8');
    const proposed = base.replace('选择“提交”', '选择“发送”');
    await assert.rejects(applyUpdate(root, { baseRevision: 0, scopeId, target, changeId: 'fake', files: [{ path: 'README.md', base: base + '伪造历史', proposed }] }), /缺少匹配/);
    await assert.rejects(applyUpdate(root, { baseRevision: 0, scopeId, target, changeId: 'bad', files: [{ path: 'README.md', base, proposed: base.replace(/<!-- product-docs:begin submit_step -->[\s\S]*?<!-- product-docs:end submit_step -->/, '') }] }), /暂存资料校验失败/);
    assert.equal(await readFile(join(root, 'README.md'), 'utf8'), base);
    const suggestion = await applyUpdate(root, { baseRevision: 0, scopeId, target, changeId: 'no-baseline', files: [{ path: 'README.md', base: null, proposed }] });
    assert.equal(suggestion.status, 'blocked');
    assert.equal(await readFile(join(root, 'README.md'), 'utf8'), base);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('恢复未提交事务前核对当前内容，额外人工修改不会被覆盖', async () => {
  const root = await sample();
  try {
    const original = await readFile(join(root, 'README.md'), 'utf8');
    const next = original + '\n事务新稿';
    const id = `update_${randomUUID()}`;
    await mkdir(join(root, 'provenance/updates'), { recursive: true });
    await writeFile(join(root, 'provenance/updates', id + '.journal'), JSON.stringify({ id, status: 'prepared', files: [{ path: 'README.md', original, next }], conflicts: {}, suggestions: [] }));
    await writeFile(join(root, 'README.md'), next + '\n另一次人工修改');
    await assert.rejects(recoverUpdate(root, id), /已有其他修改/);
    await writeFile(join(root, 'README.md'), next);
    assert.equal((await recoverUpdate(root, id)).status, 'rolled_back');
    assert.equal(await readFile(join(root, 'README.md'), 'utf8'), original);
  } finally { await rm(root, { recursive: true, force: true }); }
});
