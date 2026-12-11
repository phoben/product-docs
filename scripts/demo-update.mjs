import assert from 'node:assert/strict';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureLocalSource } from '../dist/adapters/sources/local.js';
import { runWebJourney } from '../dist/adapters/runners/web.js';
import { compareSnapshots, planImpact } from '../dist/core/impact.js';
import { applyProgress, createMaintenance, readMaintenance, saveMaintenance } from '../dist/core/state.js';
import { applyUpdate, recordGeneratedBaselines } from '../dist/core/update.js';
import { validatePackage } from '../dist/schema/index.js';
import { buildSite } from '../dist/adapters/renderers/site.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const directory = join(project, 'build/product-docs/update-demo', randomUUID());
const source = join(directory, 'source');
const root = join(directory, 'package');
await mkdir(directory, { recursive: true });
await cp(join(project, 'fixtures/node-web'), source, { recursive: true });
await cp(join(project, 'examples/minimal'), root, { recursive: true });
const variantFile = join(source, 'variant.json');
await writeFile(variantFile, '{"variant":"base"}\n');
const { createApplication } = await import(pathToFileURL(join(source, 'server.mjs')).href);
const id = kind => `${kind}_00000000-0000-4000-8000-000000000001`;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = async file => JSON.parse(await readFile(join(root, file), 'utf8'));
const write = async (file, value) => writeFile(join(root, file), JSON.stringify(value, null, 2) + '\n');
const ref = block_id => ({ file: 'README.md', block_id });
async function observe(snapshot, variant, environmentId, output) {
  const state = join(directory, `runtime-${variant}.json`);
  await writeFile(state, '{"nextId":1,"requests":[]}');
  const server = createApplication(state, JSON.parse(await readFile(variantFile, 'utf8')).variant);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const versions = { [snapshot.source_id]: snapshot.snapshot_id };
  try {
    const result = await runWebJourney({ id: id('journey'), role: 'employee', target_sources: versions,
      environment: { id: environmentId, base_url: `http://127.0.0.1:${server.address().port}`, expected_build_version: `fixture-${variant}`, source_versions: versions, version_path: '/api/version', version_field: 'version' },
      steps: [{ id: id('step'), text_ref: ref('submit_step'), action_id: 'submit', actions: [
        { type: 'goto', path: '/?role=employee' }, { type: 'fill', selector: '[name=title]', value: '采购办公用品' },
        { type: 'click', selector: `form button:text-is("${variant === 'base' ? '提交申请' : '发送申请'}")` },
      ], checks: [{ id: 'pending', text_ref: ref('submit_result'), selector: '#list', expected_text: '采购办公用品 — 待审批' }] }],
    }, output);
    assert.equal(result.status, 'passed', JSON.stringify(result));
    return result;
  } finally { await new Promise(resolve => server.close(() => resolve())); }
}
function evidence(snapshot, result) {
  return { schema_version: '1.0', kind: 'evidence', id: `evidence_${randomUUID()}`, type: 'observation', source_id: snapshot.source_id,
    source_version: snapshot.snapshot_id, location: { file: 'variant.json', locator: 'variant 控制提交按钮文案' }, conclusion_refs: [ref('submit_step'), ref('submit_result')],
    collection_method: '实际运行 Web 样例并通过 Playwright 核验提交结果', verification: 'passed', environment_id: result.environment_id,
    environment_build_version: result.observed_build_version, role_id: id('role'), collected_at: result.collected_at,
    step_results: [{ step_id: id('step'), verification: 'passed', asset_ids: [result.assets[0].id] }] };
}
function asset(result) { return { ...result.assets[0], schema_version: '1.0', kind: 'asset', file: `media/${result.assets[0].file}`, derived_from: null }; }

const before = await captureLocalSource(source);
const oldEnvironment = id('environment');
const base = await observe(before, 'base', oldEnvironment, join(root, 'media'));
const oldAsset = asset(base);
const manifest = await read('manifest.json');
manifest.sources = [{ source_id: before.source_id, version: before.snapshot_id }];
manifest.documentation_version = 'update-demo-1';
manifest.environments[0].build_version = 'fixture-base';
await write('manifest.json', manifest);
const assets = await read('media/assets.json'); assets.items = [oldAsset]; await write('media/assets.json', assets);
const evidenceFile = await read('features/requests/evidence.json'); evidenceFile.items = [evidence(before, base)]; await write('features/requests/evidence.json', evidenceFile);
const journey = await read('features/requests/journeys/submit.json'); journey.steps[0].asset_refs = [oldAsset.id]; await write('features/requests/journeys/submit.json', journey);
const relations = await read('relations.json'); relations.items[0].from = before.source_id; relations.items[0].applicable_version = before.snapshot_id; await write('relations.json', relations);
const original = `# 申请管理手册\n\n<!-- product-docs:begin feature_intro -->\n## 申请管理\n员工提交申请，等待主管处理。\n<!-- product-docs:end feature_intro -->\n\n<!-- product-docs:begin precondition -->\n进入员工工作台，准备申请内容。\n<!-- product-docs:end precondition -->\n\n<!-- product-docs:begin submit_step -->\n## 提交申请\n填写“采购办公用品”，选择“提交申请”。\n![实际提交结果](${oldAsset.file})\n<!-- product-docs:end submit_step -->\n\n<!-- product-docs:begin submit_result -->\n申请进入待审批，等待主管处理。\n<!-- product-docs:end submit_result -->\n\n<!-- product-docs:begin unchanged_query -->\n## 查询结果\n在列表查看现有申请状态。\n<!-- product-docs:end unchanged_query -->\n`;
await writeFile(join(root, 'README.md'), original);
await writeFile(join(root, 'glossary.md'), '# 术语\n\n待审批表示尚待主管处理。\n');
await cp(join(root, oldAsset.file), join(root, 'media/unrelated.png'));
await rm(join(root, 'media/illustration.svg'));
await rm(join(root, 'media', `${base.run_id}.json`));
const publication = await read('publications/example.json'); publication.input_ids = ['submit_step', oldAsset.id]; publication.documentation_version = 'update-demo-1'; await write('publications/example.json', publication);
await write('publications/unrelated.json', { ...publication, id: `publication_${randomUUID()}`, input_ids: ['unchanged_query'] });
let state = createMaintenance([id('feature')]);
const baseTarget = { [before.source_id]: before.snapshot_id };
for (const phase of ['analyzed', 'documented', 'verified']) state = applyProgress(state, { scope_id: id('feature'), change_id: 'base', phase, target: baseTarget, outcome: 'passed', environment: { sources: baseTarget, environment_id: oldEnvironment, environment_version: 'fixture-base' } });
await write('maintenance.json', state);
assert.equal((await validatePackage(root)).valid, true);
await recordGeneratedBaselines(root, [{ path: 'README.md', text: original }]);
const note = '\n人工补充：月末请提前提交，避免等待主管集中处理。\n';
await writeFile(join(root, 'README.md'), original + note);
const untouched = ['glossary.md', 'media/unrelated.png', oldAsset.file, 'publications/unrelated.json'];
const oldHashes = Object.fromEntries(await Promise.all(untouched.map(async file => [file, sha(await readFile(join(root, file)))])));

await writeFile(variantFile, '{"variant":"rename"}\n');
const after = await captureLocalSource(source, before.source_id);
const diff = compareSnapshots(before, after);
const plan = planImpact(diff, (await validatePackage(root)).entities);
const target = { [after.source_id]: after.snapshot_id };
state = applyProgress(state, { scope_id: id('feature'), change_id: 'rename-button', phase: 'analyzed', target, outcome: 'passed' });
await saveMaintenance(join(root, 'maintenance.json'), state, state.revision - 1);
const newEnvironment = `environment_${randomUUID()}`;
const observation = await observe(after, 'rename', newEnvironment, join(directory, 'new-evidence'));
const nextAsset = asset(observation);
manifest.sources[0] = { source_id: before.source_id, version: after.snapshot_id, history_versions: [before.snapshot_id] };
manifest.documentation_version = 'update-demo-2';
manifest.environments.push({ id: newEnvironment, build_version: 'fixture-rename', role_ids: [id('role')] });
journey.steps[0].asset_refs = [nextAsset.id];
assets.items.push(nextAsset);
evidenceFile.items.push(evidence(after, observation));
const runbook = await read('features/requests/runbooks/submit.json'); runbook.actions[0].operation = '点击发送申请按钮';
const metadata = { 'manifest.json': manifest, 'features/requests/journeys/submit.json': journey, 'features/requests/evidence.json': evidenceFile, 'features/requests/runbooks/submit.json': runbook, 'media/assets.json': assets };
const structuredFiles = await Promise.all(Object.entries(metadata).map(async ([path, proposed]) => ({ path, base_sha256: sha(await readFile(join(root, path))), proposed })));
const image = await readFile(join(directory, 'new-evidence', observation.assets[0].file));
assert.notEqual(sha(image), oldAsset.sha256, '按钮改名后的真实截图应变化');
const proposed = original.replaceAll('选择“提交申请”', '选择“发送申请”').replace(oldAsset.file, nextAsset.file);
const updated = await applyUpdate(root, { baseRevision: state.revision, scopeId: id('feature'), changeId: 'rename-button', target,
  files: [{ path: 'README.md', base: original, proposed }], structuredFiles,
  assetFiles: [{ path: nextAsset.file, base_sha256: null, data_base64: image.toString('base64'), sha256: sha(image) }] });
assert.equal(updated.status, 'completed', JSON.stringify(updated));
state = await readMaintenance(join(root, 'maintenance.json'));
const verified = applyProgress(state, { scope_id: id('feature'), change_id: 'rename-button', phase: 'verified', target, outcome: 'passed', environment: { sources: target, environment_id: newEnvironment, environment_version: 'fixture-rename' } });
await saveMaintenance(join(root, 'maintenance.json'), verified, state.revision);
const current = await readFile(join(root, 'README.md'), 'utf8');
assert.ok(current.includes(note));
assert.ok(current.includes('选择“发送申请”'));
const newHashes = Object.fromEntries(await Promise.all(untouched.map(async file => [file, sha(await readFile(join(root, file)))])));
assert.deepEqual(newHashes, oldHashes);
assert.equal((await read('publications/example.json')).freshness, 'stale');
assert.equal((await read('publications/unrelated.json')).freshness, 'current');
assert.equal((await validatePackage(root)).valid, true);
await write('provenance/rename-web-run.json', observation);
const site = await buildSite(project, root);
assert.ok((await readFile(join(site.output, 'index.html'), 'utf8')).includes('人工补充：月末请提前提交'));
const summary = { status: 'completed', output: directory, package: root, html: site.output, update_id: updated.update_id,
  before: before.snapshot_id, after: after.snapshot_id, changes: diff.changes, impact: plan, manual_note_preserved: true, manual_note_in_html: true,
  unrelated_hashes_before: oldHashes, unrelated_hashes_after: newHashes, old_environment: oldEnvironment, new_environment: newEnvironment,
  verification: verified.scopes[0].verified_through, affected_publication: 'stale', unrelated_publication: 'current' };
await writeFile(join(directory, 'result.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
