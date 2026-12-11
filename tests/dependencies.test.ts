import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { chooseInstallation, resolveCapability, probeDependencies, officialSkillCommand, createDependencyLock,
  installManagedFiles, rollbackManaged, repairManaged, uninstallManaged, inspectManaged, recoverManaged } from '../src/dependencies/index.ts';

test('能力解析去重，复用环境不接管归属，未核对的技能需要复核', () => {
  assert.deepEqual(resolveCapability(['markdown', 'site']).map(item => item.id), ['node', 'python', 'mkdocs']);
  assert.equal(chooseInstallation({ id: 'python', kind: 'runtime', status: 'compatible' }).strategy, 'reuse');
  assert.equal(chooseInstallation({ id: 'python', kind: 'runtime', status: 'blocked' }).strategy, 'isolate');
  assert.equal(chooseInstallation({ id: 'ego-skill', kind: 'skill', status: 'installed' }).strategy, 'review');
  assert.equal(chooseInstallation({ id: 'python', kind: 'runtime', status: 'compatible' }).owned, false);
  assert.throws(() => resolveCapability(['not-real']), /未知能力/);
  assert.deepEqual(resolveCapability(['video-subtitles']).map(item => item.id), ['node', 'playwright', 'chromium']);
  assert.ok(resolveCapability(['video-remotion']).some(item => item.id === 'remotion-skill'));
  assert.deepEqual(resolveCapability(['slides']).map(item => item.id), ['node', 'pptxgenjs']);
  const lock = createDependencyLock(['site'], [{ id: 'node', kind: 'runtime', status: 'compatible', version: 'v24.19.0' }]);
  assert.equal(lock.status, 'blocked');
  assert.equal(lock.dependencies.find(item => item.id === 'mkdocs')?.resolved_version, null);
});

test('官方技能命令固定来源提交、项目范围及审计，不执行网络安装', () => {
  const plan = officialSkillCommand({ id: 'ego-skill', commit: 'a'.repeat(40), skill: 'ego-browser', host: 'codex' });
  assert.deepEqual(plan.args, ['skills', 'add', 'https://github.com/citrolabs/ego-lite/tree/' + 'a'.repeat(40), '-s', 'ego-browser', '-a', 'codex', '-y']);
  assert.equal(plan.audit, 'enabled');
  assert.throws(() => officialSkillCommand({ id: 'ego-skill', commit: 'main', skill: 'ego-browser', host: 'codex' }), /固定提交/);
});

test('真实环境分别探测工具包、浏览器和技能，版本输出不会冒充实际加载', async () => {
  const results = await probeDependencies();
  assert.equal(results.find(item => item.id === 'node')?.version, process.version);
  assert.ok(results.some(item => item.id === 'python'));
  assert.ok(results.some(item => item.id === 'mkdocs'));
  assert.ok(results.some(item => item.id === 'playwright'));
  assert.ok(results.some(item => item.id === 'chromium'));
  assert.equal(results.find(item => item.id === 'ego-skill')?.status, 'missing');
  assert.equal(results.find(item => item.id === 'ego-runtime')?.status, 'blocked');
});

test('文件依赖安装、复用、升级、回退、修复和卸载仅触及受管文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-deps-'));
  const file = join(root, '.product-docs/dependencies/managed/sample/tool.txt');
  try {
    assert.equal((await installManagedFiles(root, 'sample', 'v1', [{ path: 'tool.txt', content: '第一版' }])).status, 'installed');
    assert.equal((await installManagedFiles(root, 'sample', 'v1', [{ path: 'tool.txt', content: '第一版' }])).status, 'reused');
    await writeFile(join(root, '.product-docs/dependencies/managed/sample/user.txt'), '用户文件');
    await installManagedFiles(root, 'sample', 'v2', [{ path: 'tool.txt', content: '第二版' }, { path: 'new.txt', content: '新文件' }]);
    assert.equal((await inspectManaged(root, 'sample')).record?.version, 'v2');
    await rollbackManaged(root, 'sample');
    assert.equal(await readFile(file, 'utf8'), '第一版');
    await assert.rejects(readFile(join(root, '.product-docs/dependencies/managed/sample/new.txt')));
    await rm(file);
    assert.equal((await inspectManaged(root, 'sample')).status, 'blocked');
    await repairManaged(root, 'sample');
    assert.equal(await readFile(file, 'utf8'), '第一版');
    assert.equal((await uninstallManaged(root, 'sample')).status, 'uninstalled');
    assert.equal(await readFile(join(root, '.product-docs/dependencies/managed/sample/user.txt'), 'utf8'), '用户文件');
    assert.ok((await readdir(join(root, '.product-docs/dependencies/backups/sample'))).length >= 3);
    assert.equal((await uninstallManaged(root, 'sample')).status, 'not_owned');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('接管的文件与符号链接阻止覆盖，原有内容不丢失', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-deps-'));
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-deps-outside-'));
  const file = join(root, '.product-docs/dependencies/managed/sample/tool.txt');
  try {
    await installManagedFiles(root, 'sample', 'v1', [{ path: 'tool.txt', content: '第一版' }]);
    await writeFile(file, '用户接管');
    await assert.rejects(installManagedFiles(root, 'sample', 'v2', [{ path: 'tool.txt', content: '第二版' }]), /用户内容/);
    await assert.rejects(uninstallManaged(root, 'sample'), /用户内容/);
    await assert.rejects(repairManaged(root, 'sample'), /用户修改/);
    assert.equal(await readFile(file, 'utf8'), '用户接管');
    await symlink(outside, join(root, '.product-docs/dependencies/managed/linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(installManagedFiles(root, 'linked', 'v1', [{ path: 'x', content: '不得写出' }]), /符号链接/);
    assert.deepEqual(await readdir(outside), []);
    await assert.rejects(installManagedFiles(root, 'escape', 'v1', [{ path: '../x', content: '不得写出' }]), /路径无效/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('依赖升级中断可按持久事务恢复，活进程锁不能被抢占', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-deps-'));
  try {
    const first = await installManagedFiles(root, 'sample', 'v1', [{ path: 'tool.txt', content: '第一版' }]);
    await installManagedFiles(root, 'sample', 'v2', [{ path: 'tool.txt', content: '第二版' }]);
    const after = (await inspectManaged(root, 'sample')).record!;
    const manifest = join(root, '.product-docs/dependencies/manifests/sample.json');
    await writeFile(manifest, JSON.stringify(first.record));
    await writeFile(join(root, '.product-docs/dependencies/manifests/sample.journal'), JSON.stringify({ schema_version: '1.0', before: first.record, after }));
    const lock = join(root, '.product-docs/dependencies/sample.lock');
    await writeFile(lock, JSON.stringify({ pid: process.pid }));
    await assert.rejects(recoverManaged(root, 'sample'), /仍在运行/);
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    await writeFile(lock, JSON.stringify({ pid: child.pid }));
    await recoverManaged(root, 'sample');
    assert.equal(await readFile(join(root, '.product-docs/dependencies/managed/sample/tool.txt'), 'utf8'), '第一版');
    assert.equal((await inspectManaged(root, 'sample')).record?.version, 'v1');
  } finally { await rm(root, { recursive: true, force: true }); }
});
