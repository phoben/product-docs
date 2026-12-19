import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRun, resumeRun } from '../src/core/runs.ts';
import { createImpact } from '../src/core/impact.ts';
import { createBatch } from '../src/core/batches.ts';
import { handleLifecycleEvent } from '../src/core/events.ts';
import { captureLocalSource } from '../src/adapters/sources/local.ts';
import { documentationDirectory, configuredSources } from '../src/core/config.ts';
import { windowsShortPath } from './helpers/short-path.ts';

test('自定义资料目录贯穿任务、持久影响报告、事件和批次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-config-'));
  try {
    await mkdir(join(root, 'source'));
    await writeFile(join(root, 'source/app.txt'), '旧版本');
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'manual/custom' }));
    const run = await createRun(root, join(root, 'source'));
    assert.equal(run.task.known_package, join(await realpath(root), 'manual/custom'));
    await writeFile(join(root, 'source/app.txt'), '新版本');
    const impact = await createImpact(root, { fromRun: run.run_id });
    assert.ok(impact.output.startsWith(join(await realpath(root), 'manual/custom/provenance/impacts')));
    await handleLifecycleEvent(root, { kind: 'SessionEnd', project_id: 'project', worktree_id: 'worktree', session_id: 'session', pending_runs: [run.run_id] });
    await access(join(root, 'manual/custom/provenance/events/state.json'));
    const batch = await createBatch(root, { items: [{ scope_id: 'scope', title: '一项用户任务' }], target: { [run.source.source_id]: run.source.snapshot_id }, environment_id: 'env', budget: { max_items: 1, max_attempts: 1 } });
    await access(join(root, 'manual/custom/provenance/batches', batch.batch_id + '.json'));
    await assert.rejects(access(join(root, 'docs/product')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('来源就是项目根时自定义资料输出不会进入快照或触发自身更新', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-custom-root-'));
  try {
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'manual/custom' }));
    await writeFile(join(root, 'app.txt'), '业务代码保持不变');
    const project = await windowsShortPath(root) ?? root;
    const run = await createRun(project, '.');
    assert.equal(run.source.rules_version, '3');
    assert.deepEqual(run.source.scan_rules, { version: '3',
      excluded_directories: ['docs/knowledge/content', 'docs/knowledge/reliability', 'docs/knowledge/revisions', 'docs/knowledge/scope-reports', 'manual/custom'], included_directories: [] });
    for (const dir of ['revisions', 'scope-reports', 'content', 'reliability']) {
      await mkdir(join(root, 'docs/knowledge', dir), { recursive: true });
      await writeFile(join(root, 'docs/knowledge', dir, 'generated.json'), '{"生成":true}');
    }
    await handleLifecycleEvent(root, { kind: 'SessionEnd', project_id: 'p', worktree_id: 'w', session_id: 's', pending_runs: [run.run_id] });
    assert.equal((await resumeRun(root, run.run_id)).status, 'needs_agent');
    const impact = await createImpact(project, { fromRun: run.run_id });
    assert.equal(impact.diff.changes.length, 0);
    assert.equal((await resumeRun(root, run.run_id)).status, 'needs_agent');
    const after = await captureLocalSource(root, run.source.source_id, { scanRules: run.source.scan_rules });
    assert.equal(after.snapshot_id, run.source.snapshot_id);
    assert.equal(after.files.some(file => file.path.startsWith('manual/custom/')), false);
    assert.match(after.excluded.find(file => file.path === 'manual/custom')!.reason, /项目指定.*manual\/custom/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('来源子目录覆盖资料位置时记录相对排除规则，恢复沿用已固定规则', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-custom-subdir-'));
  try {
    await mkdir(join(root, 'manual'));
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'manual/custom' }));
    await writeFile(join(root, 'manual/app.txt'), '业务来源');
    const run = await createRun(root, 'manual');
    assert.deepEqual(run.source.scan_rules?.excluded_directories, ['custom']);
    await mkdir(join(root, 'manual/custom'), { recursive: true });
    await writeFile(join(root, 'manual/custom/generated.json'), '{"生成":true}');
    // 项目配置不在该来源内，任务恢复仍使用创建时保存的规则。
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'another/location' }));
    assert.equal((await resumeRun(root, run.run_id)).status, 'needs_agent');
    await assert.rejects(createRun(root, 'another/location'), /ENOENT|来源不能位于/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('外部普通来源中的同名业务目录不会被项目排除规则误伤', async () => {
  const project = await mkdtemp(join(tmpdir(), 'pdocs-project-'));
  const external = await mkdtemp(join(tmpdir(), 'pdocs-business-'));
  try {
    await writeFile(join(project, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'manual/custom' }));
    await mkdir(join(external, 'manual/custom'), { recursive: true });
    await mkdir(join(external, 'docs/product'), { recursive: true });
    await writeFile(join(external, 'manual/custom/business.txt'), '同名业务资料');
    await writeFile(join(external, 'docs/product/business.txt'), '外部产品业务资料');
    const run = await createRun(project, external);
    assert.deepEqual(run.source.scan_rules?.excluded_directories, []);
    assert.deepEqual(run.source.files.map(file => file.path).sort(), ['docs/product/business.txt', 'manual/custom/business.txt']);
  } finally { await rm(project, { recursive: true, force: true }); await rm(external, { recursive: true, force: true }); }
});

test('配置的短路径项目与绝对资料目录别名规范化，尚不存在的来源也返回物理路径', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs Config Long Alias '));
  try {
    const short = await windowsShortPath(root);
    if (!short) { t.skip('当前系统未提供实际 8.3 别名'); return; }
    const canonical = await realpath(root);
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: join(short, 'manual/custom'), sources: [{ path: 'source/not-created' }] }));
    assert.equal(await documentationDirectory(short), join(canonical, 'manual/custom'));
    assert.equal(await documentationDirectory(canonical), join(canonical, 'manual/custom'));
    assert.deepEqual(await configuredSources(short), [join(canonical, 'source/not-created')]);
    await mkdir(join(root, 'source'));
    await writeFile(join(root, 'source/app.txt'), '普通目录业务');
    const run = await createRun(short, join(short, 'source'));
    assert.equal(run.task.known_package, join(canonical, 'manual/custom'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('配置资料目录不能越界，内部符号链接也不能隐藏', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-config-bounds-'));
  try {
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: '../outside' }));
    await assert.rejects(documentationDirectory(root), /项目内/);
    await mkdir(join(root, 'actual'));
    await symlink(join(root, 'actual'), join(root, 'manual'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'manual/product' }));
    await assert.rejects(documentationDirectory(root), /符号链接/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
