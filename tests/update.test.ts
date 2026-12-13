import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { watch, writeFileSync } from 'node:fs';
import { applyUpdate, mergeBlocks, recoverUpdate, recordGeneratedBaselines, readGenerationBaseline } from '../src/core/update.ts';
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

test('生成建议改写块外标题时明确冲突，块内变化仍可合并', () => {
  const base = '# 原标题\n\n' + block('点击提交');
  const current = base + '\n人工补充';
  const titleOnly = mergeBlocks(base, current, base.replace('# 原标题', '# 新标题'));
  assert.deepEqual(titleOnly.conflicts, ['outside_blocks']);
  assert.equal(titleOnly.text, current);
  const mixed = mergeBlocks(base, current, '# 新标题\n\n' + block('点击发送'));
  assert.deepEqual(mixed.conflicts, ['outside_blocks']);
  assert.equal(mixed.text, '# 原标题\n\n' + block('点击发送') + '\n人工补充');
  assert.deepEqual(mixed.changedBlocks, ['step']);
});

async function sample() {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-update-test-'));
  await cp('examples/minimal', root, { recursive: true });
  await recordGeneratedBaselines(root, [{ path: 'README.md', text: await readFile(join(root, 'README.md'), 'utf8') }]);
  return root;
}
const scopeId = 'feature_00000000-0000-4000-8000-000000000001';
const target = { 'source_00000000-0000-4000-8000-000000000001': 'fixture-v1' };
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const smallPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0bsAAAAASUVORK5CYII=', 'base64');
async function refreshRequest(root: string, bytes: Buffer, revision = 0) {
  const metadataPath = join(root, 'media/assets.json');
  const metadataBytes = await readFile(metadataPath);
  const metadata = JSON.parse(metadataBytes.toString('utf8'));
  metadata.items[0].file = 'media/refreshed.png';
  metadata.items[0].sha256 = digest(bytes);
  let baseHash: string | null = null;
  try { baseHash = digest(await readFile(join(root, 'media/refreshed.png'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return { baseRevision: revision, scopeId, target, changeId: `refresh-${revision}`, files: [] as Array<{ path: string; base: string | null; proposed: string }>,
    structuredFiles: [{ path: 'media/assets.json', base_sha256: digest(metadataBytes), proposed: metadata }],
    assetFiles: [{ path: 'media/refreshed.png', base_sha256: baseHash, data_base64: bytes.toString('base64'), sha256: digest(bytes) }] };
}

test('正文、图片元数据和真实PNG在同一事务提交，不伪造运行通过', async () => {
  const root = await sample();
  try {
    const request = await refreshRequest(root, smallPng);
    const base = await readFile(join(root, 'README.md'), 'utf8');
    request.files.push({ path: 'README.md', base, proposed: base.replace('选择“提交”', '选择“发送”') });
    const result = await applyUpdate(root, request);
    assert.equal(result.status, 'completed');
    assert.deepEqual(await readFile(join(root, 'media/refreshed.png')), smallPng);
    assert.match(await readFile(join(root, 'README.md'), 'utf8'), /选择“发送”/);
    const checked = await validatePackage(root);
    assert.equal(checked.valid, true, JSON.stringify(checked.diagnostics));
    const asset = [...checked.entities.values()].find(item => item.kind === 'asset')!;
    assert.equal(asset.value.sha256, digest(smallPng));
    assert.equal(asset.value.verification, 'not_run');
    assert.equal([...checked.entities.values()].find(item => item.kind === 'publication')!.value.freshness, 'stale');
    const journal = JSON.parse(await readFile(join(root, 'provenance/updates', result.update_id + '.journal'), 'utf8'));
    assert.equal(journal.files.find((file: { path: string }) => file.path === 'media/refreshed.png').encoding, 'base64');
    assert.equal(JSON.parse(await readFile(join(root, 'maintenance.json'), 'utf8')).scopes[0].verified_through, null);
    const actualPngMetadata = JSON.parse(await readFile('examples/generated-web/media/assets.json', 'utf8'));
    const actualPng = await readFile(join('examples/generated-web', actualPngMetadata.items[0].file));
    assert.equal((await applyUpdate(root, await refreshRequest(root, actualPng, 1))).status, 'completed');
    assert.deepEqual(await readFile(join(root, 'media/refreshed.png')), actualPng);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('JSON未知基线、错误图片哈希和受限路径都不能写入', async () => {
  const root = await sample();
  try {
    const original = await readFile(join(root, 'media/assets.json'));
    const badBaseline = await refreshRequest(root, smallPng);
    badBaseline.structuredFiles[0].base_sha256 = '0'.repeat(64);
    await assert.rejects(applyUpdate(root, badBaseline), /基线未知或已被人工修改/);
    const wrongHash = await refreshRequest(root, smallPng);
    wrongHash.assetFiles[0].sha256 = '0'.repeat(64);
    await assert.rejects(applyUpdate(root, wrongHash), /内容哈希不匹配/);
    const forbidden = await refreshRequest(root, smallPng);
    forbidden.structuredFiles[0].path = 'maintenance.json';
    await assert.rejects(applyUpdate(root, forbidden), /维护进度和历史文件/);
    assert.deepEqual(await readFile(join(root, 'media/assets.json')), original);
    await assert.rejects(readFile(join(root, 'media/refreshed.png')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('正文冲突时混合元数据和PNG整批保留为建议，不推进素材', async () => {
  const root = await sample();
  try {
    const base = await readFile(join(root, 'README.md'), 'utf8');
    const originalMetadata = await readFile(join(root, 'media/assets.json'));
    const request = await refreshRequest(root, smallPng);
    request.files.push({ path: 'README.md', base, proposed: base.replace('# 申请说明示例', '# 冲突标题').replace('选择“提交”', '选择“发送”') });
    const result = await applyUpdate(root, request);
    assert.equal(result.status, 'blocked');
    assert.equal(await readFile(join(root, 'README.md'), 'utf8'), base);
    assert.deepEqual(await readFile(join(root, 'media/assets.json')), originalMetadata);
    await assert.rejects(readFile(join(root, 'media/refreshed.png')));
    const journal = JSON.parse(await readFile(join(root, 'provenance/updates', result.update_id + '.journal'), 'utf8'));
    assert.equal(journal.structured_suggestions.length, 1);
    assert.equal(journal.asset_suggestions[0].sha256, digest(smallPng));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('提交中发生冲突时PNG与元数据回滚，恢复保留二进制原字节', async () => {
  const root = await sample();
  let watcher: ReturnType<typeof watch> | undefined;
  try {
    await applyUpdate(root, await refreshRequest(root, smallPng));
    const metadata = await readFile(join(root, 'media/assets.json'));
    const originalState = await readFile(join(root, 'maintenance.json'), 'utf8');
    const actualPngMetadata = JSON.parse(await readFile('examples/generated-web/media/assets.json', 'utf8'));
    const actualPng = await readFile(join('examples/generated-web', actualPngMetadata.items[0].file));
    let updateId = '';
    watcher = watch(await realpath(join(root, 'provenance/updates')), (_event, file) => {
      if (!updateId && file?.toString().endsWith('.journal')) {
        updateId = file.toString().slice(0, -'.journal'.length);
        writeFileSync(join(root, 'maintenance.json'), originalState + '\n');
      }
    });
    await assert.rejects(applyUpdate(root, await refreshRequest(root, actualPng, 1)), /提交期间发生变化/);
    watcher.close(); watcher = undefined;
    assert.ok(updateId);
    assert.deepEqual(await readFile(join(root, 'media/refreshed.png')), smallPng);
    assert.deepEqual(await readFile(join(root, 'media/assets.json')), metadata);
    assert.equal(await readFile(join(root, 'maintenance.json'), 'utf8'), originalState + '\n');
    await assert.rejects(recoverUpdate(root, updateId), /已有其他修改/);
    await writeFile(join(root, 'maintenance.json'), originalState);
    assert.equal((await recoverUpdate(root, updateId)).status, 'rolled_back');
    assert.deepEqual(await readFile(join(root, 'media/refreshed.png')), smallPng);
  } finally { watcher?.close(); await rm(root, { recursive: true, force: true }); }
});
test('块外生成变更保存待办，不推进正文版本或生成基线', async () => {
  for (const mixed of [false, true]) {
    const root = await sample();
    try {
      const base = await readFile(join(root, 'README.md'), 'utf8');
      const current = base + '\n人工备注：仅本机使用。\n';
      await writeFile(join(root, 'README.md'), current);
      const state = JSON.parse(await readFile(join(root, 'maintenance.json'), 'utf8'));
      state.scopes[0].documented_through = null;
      await writeFile(join(root, 'maintenance.json'), JSON.stringify(state));
      let proposed = base.replace('# 申请说明示例', '# 新产品标题');
      if (mixed) proposed = proposed.replace('选择“提交”', '选择“发送”');
      const result = await applyUpdate(root, { baseRevision: 0, scopeId, target, changeId: 'outside-title', files: [{ path: 'README.md', base, proposed }] });
      assert.equal(result.status, 'blocked');
      assert.deepEqual(result.conflicts['README.md'], ['outside_blocks']);
      const saved = await readFile(join(root, 'README.md'), 'utf8');
      assert.match(saved, /# 申请说明示例/);
      assert.match(saved, /人工备注：仅本机使用/);
      if (mixed) assert.match(saved, /选择“发送”/);
      assert.equal(await readGenerationBaseline(root, 'README.md'), base);
      const next = JSON.parse(await readFile(join(root, 'maintenance.json'), 'utf8'));
      assert.equal(next.scopes[0].documented_through, null);
      assert.equal(next.scopes[0].pending_changes.find((item: { change_id: string }) => item.change_id === 'outside-title').status, 'conflict');
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('增删未被引用的生成块可正常更新基线，块外人工备注保留', async () => {
  const root = await sample();
  try {
    const base = await readFile(join(root, 'README.md'), 'utf8');
    const note = '\n人工备注：无需改写。\n';
    await writeFile(join(root, 'README.md'), base + note);
    const extra = '<!-- product-docs:begin extra -->\n新增说明\n<!-- product-docs:end extra -->';
    const proposed = base + '\n' + extra + '\n';
    const first = await applyUpdate(root, { baseRevision: 0, scopeId, target, changeId: 'add-extra', files: [{ path: 'README.md', base, proposed }] });
    assert.equal(first.status, 'completed');
    assert.equal(await readGenerationBaseline(root, 'README.md'), proposed);
    assert.match(await readFile(join(root, 'README.md'), 'utf8'), /人工备注：无需改写/);
    const second = await applyUpdate(root, { baseRevision: 1, scopeId, target, changeId: 'remove-extra', files: [{ path: 'README.md', base: proposed, proposed: base }] });
    assert.equal(second.status, 'completed');
    assert.equal(await readGenerationBaseline(root, 'README.md'), base);
    const saved = await readFile(join(root, 'README.md'), 'utf8');
    assert.doesNotMatch(saved, /新增说明/);
    assert.match(saved, /人工备注：无需改写/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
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
