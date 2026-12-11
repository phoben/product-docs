import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRun, submitRun } from '../dist/core/runs.js';
import { runCliJourney } from '../dist/adapters/runners/cli.js';
import { captureLocalSource } from '../dist/adapters/sources/local.js';
import { validatePackage } from '../dist/schema/index.js';
import { recordGeneratedBaselines } from '../dist/core/update.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'examples/generated-cli');
const host = join(root, '.product-docs/demo-cli-host');
const source = join(root, '.product-docs/demo-cli-source');
const temporary = await mkdtemp(join(tmpdir(), 'pdocs-cli-demo-'));
const version = '1.0';
const sha = value => createHash('sha256').update(value).digest('hex');
const optional = async path => { try { return await readFile(path, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; } };
async function inventory(directory) {
  const files = {};
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('演示目录包含符号链接，保留现场');
      const file = join(path, entry.name);
      if (entry.isDirectory()) await visit(file);
      else {
        const name = relative(directory, file).replaceAll('\\', '/');
        if (name !== 'provenance/generated-files.json') files[name] = sha(await readFile(file));
      }
    }
  }
  await visit(directory); return files;
}
try {
  let ids;
  const previous = await optional(join(output, 'provenance/generated-files.json'));
  if (previous) {
    const expected = JSON.parse(previous);
    const current = await inventory(output);
    if (JSON.stringify(Object.entries(current).sort()) !== JSON.stringify(Object.entries(expected).sort())) throw new Error('演示资料已有人工修改，保留所有文件并停止更新');
    ids = JSON.parse(await readFile(join(output, 'provenance/demo-identities.json'), 'utf8'));
  } else {
    try { await lstat(output); throw new Error('演示目录已存在但缺少可靠生成清单，保留原内容'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    ids = Object.fromEntries(['project', 'feature', 'journey', 'role', 'environment', 'evidence', 'relation'].map(kind => [kind, `${kind}_${randomUUID()}`]));
    ids.submit = `step_${randomUUID()}`; ids.list = `step_${randomUUID()}`;
  }
  ids.sourceEvidence ??= `evidence_${randomUUID()}`;
  const fixture = await captureLocalSource(join(root, 'fixtures/python-cli'));
  try {
    const prior = await captureLocalSource(source);
    if (prior.snapshot_id !== fixture.snapshot_id) throw new Error('普通目录样例已有修改，保留代码并停止演示重建');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(source, { recursive: true });
    await cp(join(root, 'fixtures/python-cli'), source, { recursive: true });
  }
  await mkdir(host, { recursive: true });
  const task = await createRun(host, source, { intent: 'full', scope: ['员工在命令行提交申请并查询结果'] });
  if (task.source.kind !== 'directory') throw new Error('本例应使用没有 Git 元数据的普通目录');
  const staged = task.task.allowed_output;
  const sources = { [task.source.source_id]: task.source.snapshot_id };
  const environment = { id: ids.environment, command: process.env.PDOCS_PYTHON || 'python', cwd: source,
    variables: { PYTHONIOENCODING: 'utf-8', FIXTURE_VARIANT: 'base', FIXTURE_STATE: join(temporary, 'state.json') },
    source_versions: sources, expected_build_version: 'fixture-base', version_args: ['app.py', 'version'], version_field: 'version' };
  const reset = await runCliJourney({ id: `journey_${randomUUID()}`, role: ids.role, target_sources: sources, environment,
    steps: [{ id: `step_${randomUUID()}`, text_ref: { file: 'README.md', block_id: 'precondition' }, args: ['app.py', 'reset'], expected_exit: 0,
      checks: [{ id: 'reset', text_ref: { file: 'README.md', block_id: 'precondition' }, type: 'json', path: ['message'], expected: '演示数据已重置' }] }] });
  if (reset.status !== 'passed') throw new Error(JSON.stringify(reset));
  const textRef = block_id => ({ file: 'README.md', block_id });
  const result = await runCliJourney({ id: ids.journey, role: ids.role, target_sources: sources, environment, steps: [
    { id: ids.submit, text_ref: textRef('submit_step'), args: ['app.py', 'submit', '--title', '采购办公用品'], expected_exit: 0,
      checks: [{ id: 'pending', text_ref: textRef('submit_result'), type: 'json', path: ['status'], expected: 'pending' }] },
    { id: ids.list, text_ref: textRef('list_step'), args: ['app.py', 'list'], expected_exit: 0,
      checks: [{ id: 'listed', text_ref: textRef('submit_result'), type: 'json', path: ['0', 'title'], expected: '采购办公用品' }, { id: 'listed-status', text_ref: textRef('submit_result'), type: 'json', path: ['0', 'status'], expected: 'pending' }] },
  ] });
  if (result.status !== 'passed') throw new Error(JSON.stringify(result));
  await mkdir(join(staged, 'features/requests/journeys'), { recursive: true });
  await mkdir(join(staged, 'features/requests/runbooks'), { recursive: true });
  await mkdir(join(staged, 'provenance'), { recursive: true });
  const write = (file, value) => writeFile(join(staged, file), JSON.stringify(value, null, 2) + '\n');
  const document = `# 命令行申请操作指南\n\n本例使用 Python 标准库样例的员工角色，运行版本为 fixture-base。只覆盖提交与查询，审批尚未纳入本次指南。\n\n<!-- product-docs:begin feature_intro -->\n## 提交申请\n\n员工可以通过命令行提交申请，再查询保存的状态。\n<!-- product-docs:end feature_intro -->\n\n<!-- product-docs:begin precondition -->\n## 开始之前\n\n进入导出的 Python 普通目录，确认可以执行 python。演示环境已重置为空数据，真实业务使用时不要执行重置。申请内容不能为空，员工无权审批。\n<!-- product-docs:end precondition -->\n\n<!-- product-docs:begin submit_step -->\n## 发送申请\n\n运行以下命令。\n\n\`\`\`powershell\npython app.py submit --title '采购办公用品'\n\`\`\`\n\n命令成功结束并输出 JSON，status 为 pending。\n<!-- product-docs:end submit_step -->\n\n<!-- product-docs:begin list_step -->\n## 查询申请\n\n运行 \`python app.py list\`，查找申请内容和状态。\n<!-- product-docs:end list_step -->\n\n<!-- product-docs:begin submit_result -->\n## 操作结果\n\n列表中出现“采购办公用品”，status 为 pending，表示已保存且等待主管审批。本次真实执行已检查提交命令退出码为 0、提交状态以及查询返回的内容与状态。\n<!-- product-docs:end submit_result -->\n`;
  await writeFile(join(staged, 'README.md'), document);
  await write('manifest.json', { schema_version: version, kind: 'project', id: ids.project, name: '命令行申请样例', sources: [{ source_id: task.source.source_id, version: task.source.snapshot_id }], language: 'zh-CN', documentation_version: 'cli-demo-1', environments: [{ id: ids.environment, build_version: 'fixture-base', role_ids: [ids.role] }] });
  await write('catalog.json', { schema_version: version, kind: 'catalog', feature_ids: [ids.feature], journey_ids: [ids.journey], roles: [{ id: ids.role, name: '员工' }] });
  await write('features/requests/feature.json', { schema_version: version, kind: 'feature', id: ids.feature, name: '命令行提交申请', parent_id: null, role_ids: [ids.role], entries: ['python app.py submit'], journey_ids: [ids.journey], text_ref: textRef('feature_intro'), lifecycle: 'active' });
  await write('features/requests/journeys/submit.json', { schema_version: version, kind: 'journey', id: ids.journey, feature_id: ids.feature, role_ids: [ids.role], precondition_refs: [textRef('precondition')],
    steps: [{ schema_version: version, kind: 'step', id: ids.submit, text_ref: textRef('submit_step'), execution_ref: { file: 'features/requests/runbooks/submit.json', action_id: 'submit' }, check_refs: ['pending'], asset_refs: [], result_refs: [textRef('submit_result')] },
      { schema_version: version, kind: 'step', id: ids.list, text_ref: textRef('list_step'), execution_ref: { file: 'features/requests/runbooks/submit.json', action_id: 'list' }, check_refs: ['listed', 'listed-status'], asset_refs: [], result_refs: [textRef('submit_result')] }], branches: [], result_refs: [textRef('submit_result')] });
  await write('features/requests/runbooks/submit.json', { schema_version: version, kind: 'runbook', runner: 'cli', actions: [
    { id: 'submit', operation: '执行 python app.py submit --title 采购办公用品', assertions: [{ id: 'pending', text_ref: textRef('submit_result'), expected: '命令成功，状态为 pending' }] },
    { id: 'list', operation: '执行 python app.py list', assertions: [{ id: 'listed', text_ref: textRef('submit_result'), expected: '返回申请内容采购办公用品' }, { id: 'listed-status', text_ref: textRef('submit_result'), expected: '返回状态 pending' }] },
  ] });
  await write('features/requests/evidence.json', { schema_version: version, kind: 'collection', items: [{ schema_version: version, kind: 'evidence', id: ids.evidence, type: 'observation', source_id: task.source.source_id, source_version: task.source.snapshot_id,
    location: { file: 'app.py', locator: 'main / submit / list' }, conclusion_refs: [textRef('feature_intro'), textRef('submit_result')], collection_method: '通过真实 Python 子进程提交并查询，核对退出码和 JSON 业务结果', verification: 'passed', environment_id: ids.environment, environment_build_version: 'fixture-base', role_id: ids.role, collected_at: result.collected_at,
    step_results: result.steps.map(step => ({ step_id: step.step_id, verification: step.status, asset_ids: [] })) },
    { schema_version: version, kind: 'evidence', id: ids.sourceEvidence, type: 'source', source_id: task.source.source_id, source_version: task.source.snapshot_id,
      location: { file: 'app.py', locator: 'main 中 submit、list 和 manager 角色检查' }, conclusion_refs: [textRef('precondition'), textRef('submit_step'), textRef('list_step')],
      collection_method: '依据固定 Python 样例源码核对命令、非空条件和员工审批权限边界', verification: 'passed' }] });
  await write('relations.json', { schema_version: version, kind: 'collection', items: [{ schema_version: version, kind: 'relation', id: ids.relation, from: task.source.source_id, to: ids.feature, type: 'supports', basis_refs: [textRef('feature_intro')], applicable_version: task.source.snapshot_id }] });
  await write('maintenance.json', { schema_version: version, kind: 'maintenance', revision: 0, scopes: [{ scope_id: ids.feature, analyzed_through: sources, documented_through: sources, verified_through: { sources, environment_id: ids.environment, environment_version: 'fixture-base' }, pending_changes: [] }] });
  await write('provenance/demo-identities.json', ids);
  await write('provenance/cli-run.json', result);
  await write('provenance/reset-run.json', reset);
  await write('provenance/source-task.json', { run_id: task.run_id, kind: task.source.kind, source_id: task.source.source_id, snapshot_id: task.source.snapshot_id, input_files: task.source.files, pending: ['主管审批不属于本次资料范围'], runtime: { command: 'python', build: result.observed_build_version } });
  await write('provenance/execution-hashes.json', { algorithm: 'sha256', files: { 'cli-run.json': sha(await readFile(join(staged, 'provenance/cli-run.json'))), 'reset-run.json': sha(await readFile(join(staged, 'provenance/reset-run.json'))) } });
  const validated = await validatePackage(staged);
  if (!validated.valid) throw new Error(JSON.stringify(validated.diagnostics));
  const submitted = await submitRun(host, task.run_id, staged);
  if (submitted.status !== 'completed') throw new Error(JSON.stringify(submitted.diagnostics));
  await recordGeneratedBaselines(staged, [{ path: 'README.md', text: document }]);
  await write('provenance/generated-files.json', await inventory(staged));
  // 再次检查避免生成期间发生的人工改动被复制覆盖。
  if (previous && JSON.stringify(Object.entries(await inventory(output)).sort()) !== JSON.stringify(Object.entries(JSON.parse(previous)).sort())) throw new Error('生成期间演示资料出现人工修改，保留原内容');
  await mkdir(output, { recursive: true });
  await cp(staged, output, { recursive: true });
  console.log(JSON.stringify({ status: 'completed', output: 'examples/generated-cli', run_id: task.run_id, source_kind: task.source.kind, ids, result: result.status, checks: result.steps.map(step => step.assertions) }, null, 2));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
