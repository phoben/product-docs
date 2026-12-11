import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, realpath, cp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { captureLocalSource, exclusionReason } from '../src/adapters/sources/local.ts';
import { createRun, readRun, resumeRun, submitRun } from '../src/core/runs.ts';
import { configuredSources } from '../src/core/config.ts';

test('普通目录快照固定业务配置并解释凭据、依赖和输出的排除', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-source-'));
  try {
    await mkdir(join(root, 'node_modules'));
    await writeFile(join(root, 'node_modules', 'ignored.js'), '不要读取');
    await writeFile(join(root, '.env'), 'SECRET=不要读取');
    await writeFile(join(root, 'permissions.json'), '{"manager":true}');
    const snapshot = await captureLocalSource(root);
    assert.equal(snapshot.kind, 'directory');
    assert.deepEqual(snapshot.files.map(file => file.path), ['permissions.json']);
    assert.equal(snapshot.excluded.length, 2);
    assert.equal(exclusionReason('permissions.json'), undefined);
    assert.match(snapshot.excluded.find(file => file.path === '.env')!.reason, /凭据/);
    assert.equal((await captureLocalSource(root)).snapshot_id, snapshot.snapshot_id);
    await writeFile(join(root, 'permissions.json'), '{"manager":false}');
    assert.notEqual((await captureLocalSource(root)).snapshot_id, snapshot.snapshot_id);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('创建任务等待宿主分析并固定身份，来源变化时恢复返回受阻', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-run-'));
  try {
    await mkdir(join(root, 'source'));
    await writeFile(join(root, 'source', 'app.js'), '用户可以申请');
    const first = await createRun(root, 'source');
    assert.equal(first.status, 'needs_agent');
    const second = await createRun(root, 'source');
    assert.equal(second.source.source_id, first.source.source_id);
    assert.equal((await resumeRun(root, first.run_id)).status, 'needs_agent');
    await writeFile(join(root, 'source', 'app.js'), '用户必须填写原因');
    const resumed = await resumeRun(root, first.run_id);
    assert.equal(resumed.status, 'blocked');
    assert.equal(resumed.diagnostics[0].code, 'source_changed');
    assert.equal(resumed.source.files[0].content, '用户可以申请');
    await assert.rejects(resumeRun(root, '../../etc'), /编号无效/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Git 快照记录提交并纳入未提交和未跟踪内容', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-git-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git('init');
    await writeFile(join(root, 'app.js'), '原版');
    git('add', '.');
    git('-c', 'user.name=样例作者', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', '准备样例');
    const before = await captureLocalSource(root);
    await writeFile(join(root, 'app.js'), '工作区修改');
    await writeFile(join(root, 'new.js'), '未跟踪的业务入口');
    const after = await captureLocalSource(root);
    assert.equal(after.kind, 'git');
    assert.equal(after.commit, before.commit);
    assert.notEqual(after.snapshot_id, before.snapshot_id);
    assert.deepEqual(after.files.map(file => file.path), ['app.js', 'new.js']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function preparePackage(path: string, id: string, version: string) {
  await cp('examples/minimal', path, { recursive: true });
  async function replace(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) await replace(file);
      else if (entry.name.endsWith('.json')) await writeFile(file, (await readFile(file, 'utf8'))
        .replaceAll('source_00000000-0000-4000-8000-000000000001', id).replaceAll('fixture-v1', version));
    }
  }
  await replace(path);
}

test('宿主提交必须匹配固定快照，校验通过也只登记暂存结果', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-submit-'));
  try {
    await mkdir(join(root, 'source'));
    await writeFile(join(root, 'source', 'app.js'), '申请');
    const run = await createRun(root, 'source');
    await preparePackage(run.task.allowed_output, run.source.source_id, 'other-version');
    const rejected = await submitRun(root, run.run_id, run.task.allowed_output);
    assert.equal(rejected.status, 'blocked');
    assert.ok(rejected.diagnostics.some(item => item.code === 'source_version_mismatch'));
    // 错误结果提交后任务保留受阻原因，修正应以新任务重新固定输入。
    const next = await createRun(root, 'source');
    await preparePackage(next.task.allowed_output, next.source.source_id, next.source.snapshot_id);
    const accepted = await submitRun(root, next.run_id, next.task.allowed_output);
    assert.equal(accepted.status, 'completed', JSON.stringify(accepted.diagnostics));
    assert.equal(accepted.validated_result, next.task.allowed_output);
    await assert.rejects(readFile(join(root, 'docs/product/README.md')), /ENOENT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('首次提交允许仅有历史目录，缺失清单的现行正文仍须保留并报错', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-first-submit-'));
  try {
    await mkdir(join(root, 'source'));
    await writeFile(join(root, 'source', 'app.js'), '申请');
    await mkdir(join(root, 'docs/product/provenance/impacts'), { recursive: true });
    await writeFile(join(root, 'docs/product/provenance/impacts/history.json'), '{}');
    const run = await createRun(root, 'source');
    await preparePackage(run.task.allowed_output, run.source.source_id, run.source.snapshot_id);
    assert.equal((await submitRun(root, run.run_id, run.task.allowed_output)).status, 'completed');
    await writeFile(join(root, 'docs/product/README.md'), '人工编写的现行说明');
    const next = await createRun(root, 'source');
    await preparePackage(next.task.allowed_output, next.source.source_id, next.source.snapshot_id);
    await assert.rejects(submitRun(root, next.run_id, next.task.allowed_output), /既有资料缺少/);
    assert.equal(await readFile(join(root, 'docs/product/README.md'), 'utf8'), '人工编写的现行说明');
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function twoSources() {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-multi-source-'));
  for (const name of ['sales', 'warehouse']) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, 'app.js'), '相同文件名和初始内容');
  }
  return root;
}

test('配置显式列出多个来源，同名文件保留各自稳定身份', async () => {
  const root = await twoSources();
  try {
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'docs/product', sources: [{ path: 'sales' }, { path: 'warehouse' }] }));
    const inputs = await configuredSources(root);
    assert.deepEqual(inputs, await Promise.all([join(root, 'sales'), join(root, 'warehouse')].map(path => realpath(path))));
    const first = await createRun(root, inputs);
    assert.equal(first.sources.length, 2);
    assert.equal(first.source.source_id, first.sources[0].source_id);
    assert.notEqual(first.sources[0].source_id, first.sources[1].source_id);
    assert.equal(first.sources[0].files[0].path, first.sources[1].files[0].path);
    assert.equal(Object.keys(first.task.source_versions).length, 2);
    const reversed = await createRun(root, [...inputs].reverse());
    assert.equal(reversed.sources[1].source_id, first.sources[0].source_id);
    assert.equal(reversed.sources[0].source_id, first.sources[1].source_id);
    await assert.rejects(createRun(root, [inputs[0], inputs[0]]), /不能.*重复/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('只修改第二来源时恢复也会受阻，完整原快照仍保留', async () => {
  const root = await twoSources();
  try {
    const run = await createRun(root, ['sales', 'warehouse']);
    assert.equal((await resumeRun(root, run.run_id)).status, 'needs_agent');
    await writeFile(join(root, 'warehouse/app.js'), '仓库增加了审批条件');
    const result = await resumeRun(root, run.run_id);
    assert.equal(result.status, 'blocked');
    assert.equal(result.diagnostics.length, 1);
    assert.equal(result.diagnostics[0].location, run.sources[1].source_id);
    assert.equal(result.source.snapshot_id, run.source.snapshot_id);
    assert.equal(result.sources[1].files[0].content, '相同文件名和初始内容');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('提交资料必须完整匹配所有来源版本，不能仅提交主来源', async () => {
  const root = await twoSources();
  try {
    const run = await createRun(root, ['sales', 'warehouse']);
    await preparePackage(run.task.allowed_output, run.source.source_id, run.source.snapshot_id);
    const missing = await submitRun(root, run.run_id, run.task.allowed_output);
    assert.equal(missing.status, 'blocked');
    assert.ok(missing.diagnostics.some(item => item.code === 'source_version_mismatch'));
    const next = await createRun(root, ['sales', 'warehouse']);
    await preparePackage(next.task.allowed_output, next.source.source_id, next.source.snapshot_id);
    const manifestPath = join(next.task.allowed_output, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.sources = next.sources.map(source => ({ source_id: source.source_id, version: source.snapshot_id }));
    await writeFile(manifestPath, JSON.stringify(manifest));
    assert.equal((await submitRun(root, next.run_id, next.task.allowed_output)).status, 'completed');
    await rm(join(root, '.product-docs/runs'), { recursive: true });
    const durable = await readRun(root, next.run_id);
    assert.equal(durable.sources.length, 2);
    assert.deepEqual(durable.task.source_versions, next.task.source_versions);
    const wrong = await createRun(root, ['sales', 'warehouse']);
    await preparePackage(wrong.task.allowed_output, wrong.source.source_id, wrong.source.snapshot_id);
    const wrongManifestPath = join(wrong.task.allowed_output, 'manifest.json');
    const wrongManifest = JSON.parse(await readFile(wrongManifestPath, 'utf8'));
    wrongManifest.sources.push({ source_id: wrong.sources[1].source_id, version: '不是本任务固定版本' });
    await writeFile(wrongManifestPath, JSON.stringify(wrongManifest));
    assert.ok((await submitRun(root, wrong.run_id, wrong.task.allowed_output)).diagnostics.some(item => item.code === 'source_version_mismatch'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('既有单来源任务补齐来源数组，缺省配置仍以项目根为来源', async () => {
  const root = await twoSources();
  try {
    assert.deepEqual(await configuredSources(root), [await realpath(root)]);
    const run = await createRun(root, 'sales');
    const path = join(root, '.product-docs/runs', run.run_id, 'run.json');
    const legacy = JSON.parse(await readFile(path, 'utf8'));
    delete legacy.sources;
    delete legacy.task.source_versions;
    await writeFile(path, JSON.stringify(legacy));
    const restored = await readRun(root, run.run_id);
    assert.equal(restored.sources.length, 1);
    assert.deepEqual(restored.task.source_versions, { [run.source.source_id]: run.source.snapshot_id });
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', sources: [] }));
    await assert.rejects(configuredSources(root), /非空本地路径列表/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
