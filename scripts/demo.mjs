import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../fixtures/node-web/server.mjs';
import { createRun, submitRun } from '../dist/core/runs.js';
import { runWebJourney } from '../dist/adapters/runners/web.js';
import { validatePackage } from '../dist/schema/index.js';
import { readGenerationBaseline, recordGeneratedBaselines } from '../dist/core/update.js';
import { inspectPreviousDemo, preserveDemoHistory } from './lib/demo-history.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'examples/generated-web');
const previous = await inspectPreviousDemo(output, { validatePackage, readGenerationBaseline });
const temporary = await mkdtemp(join(tmpdir(), 'pdocs-demo-'));
const stateFile = join(temporary, 'state.json');
await writeFile(stateFile, JSON.stringify({ nextId: 1, requests: [] }));
const server = createApplication(stateFile, 'base');
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const id = kind => `${kind}_00000000-0000-4000-8000-000000000001`;
const read = async (directory, file) => JSON.parse(await readFile(join(directory, file), 'utf8'));
const write = async (directory, file, value) => writeFile(join(directory, file), JSON.stringify(value, null, 2) + '\n');
try {
  const task = await createRun(root, 'fixtures/node-web', { intent: 'full', scope: ['员工提交申请'] });
  const staged = task.task.allowed_output;
  await cp(join(root, 'examples/minimal'), staged, { recursive: true });
  const sources = { [task.source.source_id]: task.source.snapshot_id };
  const plan = {
    id: id('journey'), role: 'employee', target_sources: sources,
    environment: { id: `environment_${randomUUID()}`, base_url: `http://127.0.0.1:${server.address().port}`, expected_build_version: 'fixture-base', source_versions: sources, version_path: '/api/version', version_field: 'version' },
    steps: [{ id: id('step'), text_ref: { file: 'README.md', block_id: 'submit_step' }, action_id: 'submit', actions: [
      { type: 'goto', path: '/?role=employee' }, { type: 'fill', selector: '[name=title]', value: '采购办公用品' }, { type: 'click', selector: 'form button' },
    ], checks: [{ id: 'pending', text_ref: { file: 'README.md', block_id: 'submit_result' }, selector: '#list', expected_text: '采购办公用品 — 待审批' }] }],
  };
  const result = await runWebJourney(plan, join(staged, 'media'));
  if (result.status !== 'passed') throw new Error(JSON.stringify(result));
  let asset = { ...result.assets[0], schema_version: '1.0', kind: 'asset', derived_from: null };
  try {
    const prior = (await read(output, 'media/assets.json')).items.find(item => item.sha256 === asset.sha256 && item.version === asset.version);
    if (prior) {
      await cp(join(staged, 'media', asset.file), join(staged, 'media', prior.file.replace(/^media\//, '')));
      await rm(join(staged, 'media', asset.file));
      asset.id = prior.id;
      asset.file = prior.file.replace(/^media\//, '');
      result.steps[0].asset_id = prior.id;
      result.environment_id = prior.environment_id;
      asset.environment_id = prior.environment_id;
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  result.assets = [asset];
  const image = asset.file;
  asset.file = 'media/' + asset.file;
  const manifest = await read(staged, 'manifest.json');
  manifest.name = '申请管理实测手册';
  manifest.sources = [{ source_id: task.source.source_id, version: task.source.snapshot_id }];
  manifest.documentation_version = 'demo-1';
  manifest.environments[0].build_version = 'fixture-base';
  manifest.environments[0].id = result.environment_id;
  const previousProject = previous && [...previous.entities.values()].find(entity => entity.kind === 'project');
  const retainedEnvironment = previousProject?.value.environments.find(environment => environment.id === result.environment_id);
  if (retainedEnvironment) manifest.environments[0] = retainedEnvironment;
  await write(staged, 'manifest.json', manifest);
  const feature = await read(staged, 'features/requests/feature.json');
  feature.lifecycle = 'active';
  await write(staged, 'features/requests/feature.json', feature);
  const journey = await read(staged, 'features/requests/journeys/submit.json');
  journey.steps[0].asset_refs = [asset.id];
  await write(staged, 'features/requests/journeys/submit.json', journey);
  await write(staged, 'media/assets.json', { schema_version: '1.0', kind: 'collection', items: [asset] });
  const evidence = (await read(staged, 'features/requests/evidence.json')).items[0];
  Object.assign(evidence, { type: 'observation', source_id: task.source.source_id, source_version: task.source.snapshot_id,
    location: { file: 'server.mjs', locator: 'createApplication / POST /api/requests' },
    collection_method: '通过 Playwright 在可重置演示环境提交申请并检查实际页面结果', verification: 'passed',
    environment_id: result.environment_id, environment_build_version: 'fixture-base', role_id: id('role'), collected_at: result.collected_at,
    step_results: [{ step_id: id('step'), verification: 'passed', asset_ids: [asset.id] }] });
  await write(staged, 'features/requests/evidence.json', { schema_version: '1.0', kind: 'collection', items: [evidence] });
  const relations = await read(staged, 'relations.json');
  relations.items[0].from = task.source.source_id;
  relations.items[0].applicable_version = task.source.snapshot_id;
  await write(staged, 'relations.json', relations);
  await write(staged, 'maintenance.json', { schema_version: '1.0', kind: 'maintenance', revision: 0, scopes: [{ scope_id: id('feature'), analyzed_through: sources, documented_through: sources, verified_through: { sources, environment_id: result.environment_id, environment_version: 'fixture-base' }, pending_changes: [] }] });
  const publication = await read(staged, 'publications/example.json');
  publication.documentation_version = 'demo-1';
  publication.input_ids = [id('feature'), asset.id];
  await write(staged, 'publications/example.json', publication);
  await writeFile(join(staged, 'README.md'), `# 申请管理手册\n\n适用员工角色，运行构建 fixture-base。本文仅覆盖员工提交，主管审批尚未纳入本次说明。\n\n<!-- product-docs:begin feature_intro -->\n## 申请管理\n\n员工填写申请并提交，成功后等待主管审批。\n<!-- product-docs:end feature_intro -->\n\n<!-- product-docs:begin precondition -->\n## 开始之前\n\n打开申请工作台并选择员工角色。本次使用可重置的演示环境，无真实账号和客户数据。\n<!-- product-docs:end precondition -->\n\n<!-- product-docs:begin submit_step -->\n## 提交申请\n\n在“申请内容”填写“采购办公用品”，选择“提交申请”。\n\n![提交申请后的待审批结果](media/${image})\n<!-- product-docs:end submit_step -->\n\n<!-- product-docs:begin submit_result -->\n## 查看结果\n\n页面提示“提交成功，申请进入待审批”，列表显示“采购办公用品 — 待审批”。当前尚未审批，请等待主管处理。\n<!-- product-docs:end submit_result -->\n`);
  await rm(join(staged, 'media/illustration.svg'));
  await write(staged, 'provenance/web-run.json', result);
  await rm(join(staged, 'media', `${result.run_id}.json`));
  await write(staged, 'provenance/task-summary.json', { run_id: task.run_id, source_id: task.source.source_id, snapshot_id: task.source.snapshot_id, intent: task.intent, scope: task.scope, input_files: task.source.files });
  await preserveDemoHistory(output, staged, previous, validatePackage);
  const validation = await validatePackage(staged);
  if (!validation.valid) throw new Error(JSON.stringify(validation.diagnostics));
  const submitted = await submitRun(root, task.run_id, staged);
  if (submitted.status !== 'completed') throw new Error(JSON.stringify(submitted.diagnostics));
  const generatedText = await readFile(join(staged, 'README.md'), 'utf8');
  await recordGeneratedBaselines(staged, [{ path: 'README.md', text: generatedText }]);
  await mkdir(output, { recursive: true });
  await cp(staged, output, { recursive: true });
  const published = await validatePackage(output);
  if (!published.valid) throw new Error(`发布后资料校验失败：${JSON.stringify(published.diagnostics)}`);
  console.log(JSON.stringify({ status: 'completed', output: 'examples/generated-web', run_id: task.run_id, source: task.source.snapshot_id, asset_id: asset.id, checks: result.steps[0].assertions }, null, 2));
} finally {
  await new Promise(resolve => server.close(() => resolve()));
  await rm(temporary, { recursive: true, force: true });
}
