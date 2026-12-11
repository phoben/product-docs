import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validatePackage } from '../src/schema/index.ts';
import { readGenerationBaseline, recordGeneratedBaselines } from '../src/core/update.ts';
import { inspectPreviousDemo, preserveDemoHistory } from '../scripts/lib/demo-history.mjs';

async function edit(root: string, path: string, mutate: (value: any) => void) {
  const value = JSON.parse(await readFile(join(root, path), 'utf8')); mutate(value);
  await writeFile(join(root, path), JSON.stringify(value, null, 2) + '\n');
}
async function fixture(t: any) {
  const directory = await mkdtemp(join(tmpdir(), 'pdocs demo history '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const prior = join(directory, 'prior'), stage = join(directory, 'stage');
  await cp(new URL('../examples/minimal/', import.meta.url), prior, { recursive: true });
  await cp(new URL('../examples/minimal/', import.meta.url), stage, { recursive: true });
  const original = await readFile(join(prior, 'README.md'), 'utf8');
  await recordGeneratedBaselines(prior, [{ path: 'README.md', text: original }]);
  return { prior, stage, original };
}

test('跨平台新截图替换时保留旧成品所引用的素材索引、原始字节和环境', async t => {
  const { prior, stage } = await fixture(t);
  const old = JSON.parse(await readFile(join(prior, 'media/assets.json'), 'utf8')).items[0];
  const canonical = JSON.parse(await readFile(join(prior, 'publications/example.json'), 'utf8'));
  canonical.id = `publication_${randomUUID()}`;
  canonical.input_ids = [old.id, 'submit_step'];
  canonical.output_base = 'project'; canonical.outputs = ['build/product-docs/html/old/index.html'];
  await writeFile(join(prior, 'publications/canonical.json'), JSON.stringify(canonical));
  await writeFile(join(prior, 'publications/unrelated.json'), JSON.stringify({ ...canonical, id: `publication_${randomUUID()}`, input_ids: ['precondition'] }));
  const previous = await inspectPreviousDemo(prior, { validatePackage, readGenerationBaseline });
  const nextId = `asset_${randomUUID()}`, nextEnvironment = `environment_${randomUUID()}`;
  const picture = '<svg xmlns="http://www.w3.org/2000/svg"><text>new-platform-image-fixture</text></svg>';
  await writeFile(join(stage, 'media/new-platform.svg'), picture);
  await edit(stage, 'media/assets.json', value => Object.assign(value.items[0], { id: nextId, file: 'media/new-platform.svg', sha256: createHash('sha256').update(picture).digest('hex'), environment_id: nextEnvironment }));
  await edit(stage, 'manifest.json', value => { value.environments[0].id = nextEnvironment; value.sources[0].version = 'fixture-v2'; });
  await edit(stage, 'features/requests/evidence.json', value => { value.items[0].source_version = 'fixture-v2'; });
  await edit(stage, 'features/requests/journeys/submit.json', value => { value.steps[0].asset_refs = [nextId]; });
  await edit(stage, 'publications/example.json', value => { value.input_ids = ['submit_step', nextId]; });
  await writeFile(join(stage, 'README.md'), (await readFile(join(stage, 'README.md'), 'utf8')).replace('选择“提交”', '选择“发送申请”'));
  await rm(join(stage, 'media/illustration.svg'));
  assert.equal((await validatePackage(stage)).valid, true);
  await preserveDemoHistory(prior, stage, previous, validatePackage);
  const retained = JSON.parse(await readFile(join(stage, 'media/assets.json'), 'utf8')).items;
  assert.deepEqual(new Set(retained.map((item: any) => item.id)), new Set([old.id, nextId]));
  assert.deepEqual(await readFile(join(stage, old.file)), await readFile(join(prior, old.file)));
  const manifest = JSON.parse(await readFile(join(stage, 'manifest.json'), 'utf8'));
  assert.deepEqual(new Set(manifest.environments.map((item: any) => item.id)), new Set([old.environment_id, nextEnvironment]));
  assert.deepEqual(manifest.sources[0].history_versions, ['fixture-v1']);
  assert.equal(JSON.parse(await readFile(join(stage, 'publications/canonical.json'), 'utf8')).freshness, 'stale');
  assert.equal(JSON.parse(await readFile(join(stage, 'publications/unrelated.json'), 'utf8')).freshness, 'current');
  assert.deepEqual(JSON.parse(await readFile(join(stage, 'features/requests/journeys/submit.json'), 'utf8')).steps[0].asset_refs, [nextId]);
  assert.equal((await validatePackage(stage)).valid, true);
  await recordGeneratedBaselines(stage, [{ path: 'README.md', text: await readFile(join(stage, 'README.md'), 'utf8') }]);
});

test('手工正文变更、破损历史引用在生成前停止并保持原稿', async t => {
  const { prior, original } = await fixture(t);
  await writeFile(join(prior, 'README.md'), original + '\n人工补充：请保留。\n');
  await assert.rejects(inspectPreviousDemo(prior, { validatePackage, readGenerationBaseline }), /人工修改/);
  assert.equal(await readFile(join(prior, 'README.md'), 'utf8'), original + '\n人工补充：请保留。\n');
  await writeFile(join(prior, 'README.md'), original);
  await rm(join(prior, 'media/illustration.svg'));
  await assert.rejects(inspectPreviousDemo(prior, { validatePackage, readGenerationBaseline }), /既有演示资料校验失败/);
});

test('相同素材编号不能被静默替换为其他字节', async t => {
  const { prior, stage } = await fixture(t);
  const previous = await inspectPreviousDemo(prior, { validatePackage, readGenerationBaseline });
  await writeFile(join(stage, 'media/illustration.svg'), '<svg xmlns="http://www.w3.org/2000/svg">changed</svg>');
  await edit(stage, 'media/assets.json', value => { value.items[0].sha256 = createHash('sha256').update('<svg xmlns="http://www.w3.org/2000/svg">changed</svg>').digest('hex'); });
  await assert.rejects(preserveDemoHistory(prior, stage, previous, validatePackage), /素材编号/);
  assert.equal((await validatePackage(prior)).valid, true);
});
test('复用相同截图但来源目标变化时仍保留并标记旧成品待更新', async t => {
  const { prior, stage } = await fixture(t);
  const previous = await inspectPreviousDemo(prior, { validatePackage, readGenerationBaseline });
  await edit(stage, 'manifest.json', value => { value.sources[0].version = 'fixture-v2'; });
  await edit(stage, 'features/requests/evidence.json', value => { value.items[0].source_version = 'fixture-v2'; });
  await preserveDemoHistory(prior, stage, previous, validatePackage);
  const oldPublication = JSON.parse(await readFile(join(prior, 'publications/example.json'), 'utf8'));
  const retained = JSON.parse(await readFile(join(stage, 'publications/example.json'), 'utf8'));
  assert.equal(retained.id, oldPublication.id);
  assert.deepEqual(retained.input_ids, oldPublication.input_ids);
  assert.equal(retained.freshness, 'stale');
  assert.equal((await validatePackage(stage)).valid, true);
});
