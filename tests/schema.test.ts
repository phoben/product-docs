import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validatePackage } from '../src/schema/index.ts';
import { auditPackage } from '../src/core/audit.ts';

async function sample(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'product docs '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('../examples/minimal/', import.meta.url), root, { recursive: true });
  return root;
}
async function edit(root: string, file: string, mutate: (value: any) => void) {
  const value = JSON.parse(await readFile(join(root, file), 'utf8'));
  mutate(value);
  await writeFile(join(root, file), JSON.stringify(value));
}
test('完整资料包在含空格路径可读取，示意素材不冒充已实测', async t => {
  const result = await validatePackage(await sample(t));
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.valid, true);
  assert.equal(result.entities.size, 8);
  assert.equal(result.blocks.size, 4);
  assert.equal([...result.entities.values()].find(x => x.kind === 'asset')?.value.verification, 'not_run');
});
test('历史运行记录不覆盖当前实体或触发未知格式错误', async t => {
  const root = await sample(t);
  await writeFile(join(root, 'provenance/historical.json'), JSON.stringify({ schema_version: 'old', id: 'historical-only' }));
  const result = await validatePackage(root);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.entities.has('historical-only'), false);
});
test('移动功能目录并更新路径后保留原身份', async t => {
  const root = await sample(t);
  const before = await validatePackage(root);
  await rename(join(root, 'features/requests'), join(root, 'features/renamed'));
  await edit(root, 'features/renamed/journeys/submit.json', value => {
    value.steps[0].execution_ref.file = 'features/renamed/runbooks/submit.json';
  });
  const after = await validatePackage(root);
  assert.deepEqual(after.diagnostics, []);
  assert.deepEqual([...after.entities.keys()].sort(), [...before.entities.keys()].sort());
});
test('执行动作消失时诊断包含引用文件、步骤和动作', async t => {
  const root = await sample(t);
  await edit(root, 'features/requests/runbooks/submit.json', value => { value.actions[0].id = 'other'; });
  const result = await validatePackage(root);
  const missing = result.diagnostics.find(x => x.code === 'missing_action');
  assert.equal(missing?.file, 'features/requests/journeys/submit.json');
  assert.match(missing?.location ?? '', /step_/);
  assert.match(missing?.message ?? '', /#submit/);
});
test('不能将不属于结果正文的断言用于步骤成功核验', async t => {
  const root = await sample(t);
  await edit(root, 'features/requests/runbooks/submit.json', value => {
    value.actions[0].assertions[0].text_ref.block_id = 'precondition';
  });
  assert.ok((await validatePackage(root)).diagnostics.some(x => x.code === 'unlinked_assertion'));
});
test('正文块消失、素材改变及重复身份均可定位', async t => {
  const root = await sample(t);
  await writeFile(join(root, 'README.md'), '# 内容已丢失');
  await writeFile(join(root, 'media/illustration.svg'), 'changed');
  await cp(join(root, 'features/requests/feature.json'), join(root, 'duplicate.json'));
  const codes = (await validatePackage(root)).diagnostics.map(x => x.code);
  for (const code of ['missing_block', 'asset_hash_mismatch', 'duplicate_id']) assert.ok(codes.includes(code), code);
});
test('拒绝路径越界、未知版本及错误 JSON', async t => {
  const root = await sample(t);
  await edit(root, 'media/assets.json', value => { value.items[0].file = '../private.png'; });
  await edit(root, 'maintenance.json', value => { value.schema_version = '2.0'; });
  await writeFile(join(root, 'invalid.json'), '{');
  const codes = (await validatePackage(root)).diagnostics.map(x => x.code);
  for (const code of ['invalid_schema', 'unsupported_version', 'invalid_json']) assert.ok(codes.includes(code), code);
});
test('运行证据不能在环境版本错误或步骤失败时声称通过', async t => {
  const root = await sample(t);
  await edit(root, 'features/requests/evidence.json', value => {
    const evidence = value.items[0];
    Object.assign(evidence, { type: 'observation', verification: 'passed',
      environment_id: 'environment_00000000-0000-4000-8000-000000000001', environment_build_version: 'definitely-wrong-build',
      role_id: 'role_00000000-0000-4000-8000-000000000001', collected_at: new Date().toISOString(),
      step_results: [{ step_id: 'step_00000000-0000-4000-8000-000000000001', verification: 'failed', asset_ids: ['asset_00000000-0000-4000-8000-000000000001'] }] });
  });
  const codes = (await validatePackage(root)).diagnostics.map(item => item.code);
  for (const code of ['environment_version_mismatch', 'verification_mismatch', 'asset_evidence_mismatch']) assert.ok(codes.includes(code), code);
});
test('已登记旧证据可以保留，但不计入新目标的运行核验覆盖', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs historical '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('../examples/generated-web/', import.meta.url), root, { recursive: true });
  await writeFile(join(root, 'README.md'), await readFile(join(root, 'README.md'), 'utf8') + '\n<!-- product-docs:begin empty_content -->\n申请内容为空时，请补填再提交。\n<!-- product-docs:end empty_content -->\n');
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  const old = manifest.sources[0].version;
  const expected = [{ id: 'submit', role: 'role_00000000-0000-4000-8000-000000000001',
    feature_id: 'feature_00000000-0000-4000-8000-000000000001', journey_ids: ['journey_00000000-0000-4000-8000-000000000001'],
    environment_id: manifest.environments[0].id, exception_refs: [{ file: 'README.md', block_id: 'empty_content' }] }];
  assert.equal((await auditPackage(root, expected)).verified, 1);
  await edit(root, 'manifest.json', value => { value.sources[0].version = 'v2'; value.sources[0].history_versions = [old]; });
  assert.equal((await validatePackage(root)).valid, true);
  const audit = await auditPackage(root, expected);
  assert.equal(audit.verified, 0);
  assert.equal(audit.rows[0].counts.not_run, 1);
  await edit(root, 'features/requests/evidence.json', value => { value.items[0].source_version = 'v0-not-registered'; });
  assert.ok((await validatePackage(root)).diagnostics.some(item => item.code === 'source_version_mismatch'));
});
test('来源身份仍不能重复，历史版本列表也不能重复', async t => {
  const root = await sample(t);
  await edit(root, 'manifest.json', value => { value.sources[0].history_versions = ['v0', 'v0']; });
  assert.ok((await validatePackage(root)).diagnostics.some(item => item.code === 'invalid_schema'));
  await edit(root, 'manifest.json', value => { value.sources[0].history_versions = ['v0']; value.sources.push({ ...value.sources[0], version: 'v2' }); });
  assert.ok((await validatePackage(root)).diagnostics.some(item => item.code === 'duplicate_id'));
});
