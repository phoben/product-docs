import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { compareGitRange, resolveGitRange } from '../src/adapters/sources/git.ts';
import { createRun, readRun, resumeRun } from '../src/core/runs.ts';
import { compareSnapshots, createSnapshotImpact } from '../src/core/impact.ts';

test('同一 Git 子范围的工作区和固定提交排除生成产物，保留明确纳入的 out', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ow10-select-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', '样例作者');
  git('config', 'user.email', 'fixture@example.invalid');
  const scope = join(root, 'backend');
  for (const dir of ['out', 'rules/out', 'manual']) await mkdir(join(scope, dir), { recursive: true });
  await writeFile(join(scope, 'out/build.js'), '构建一');
  await writeFile(join(scope, 'rules/out/policy.txt'), '允许提交');
  await writeFile(join(scope, 'manual/draft.md'), '受管输出');
  await writeFile(join(scope, 'unrelated.bin'), Buffer.from([0, 1, 2]));
  await writeFile(join(scope, '.env'), 'PASSWORD=fixture');
  await writeFile(join(root, 'outside.txt'), '范围外');
  await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({
    schema_version: '1.0', docs_dir: 'backend/manual', sources: [{ path: 'backend', include_directories: ['rules/out'] }],
  }));
  git('add', '.');
  git('commit', '-m', '固定初始内容');
  const before = await createRun(root, scope);
  assert.equal(before.source.kind, 'git');
  assert.equal(before.source.source_scope, 'backend');
  assert.deepEqual(before.source.files.map(file => file.path), ['rules/out/policy.txt']);
  assert.ok(['out', 'manual', '.env', 'unrelated.bin'].every(path => before.source.excluded.some(file => file.path === path)));
  await writeFile(join(scope, 'out/build.js'), '构建二');
  git('add', 'backend/out');
  git('commit', '-m', '只重建生成产物');
  assert.equal((await resumeRun(root, before.run_id)).status, 'needs_agent');
  const fixed = await compareGitRange(scope, await resolveGitRange(scope, { commit: 'HEAD' }), before.source.source_id, { scanRules: before.source.scan_rules });
  assert.equal(fixed.after.snapshot_id, before.source.snapshot_id);
  assert.deepEqual(compareSnapshots(fixed.before, fixed.after).changes, []);
  await writeFile(join(root, '.git/info/exclude'), 'out/\n');
  await writeFile(join(scope, 'rules/out/new-policy.txt'), '显式纳入未跟踪的业务规则');
  await writeFile(join(scope, 'rules/out/secrets.json'), 'credential fixture');
  const next = await createRun(root, scope);
  assert.ok(next.source.files.some(file => file.path === 'rules/out/new-policy.txt'));
  assert.ok(next.source.excluded.some(file => file.path === 'rules/out/secrets.json'));
  await writeFile(join(scope, 'rules/out/policy.txt'), '补交原因后允许提交');
  assert.equal((await resumeRun(root, before.run_id)).status, 'blocked');
});

test('大文件保留分段和缺口，多来源重复任务共享正文，重启可读旧版本', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ow10-content-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['sales', 'warehouse']) await mkdir(join(root, dir));
  const content = '旧版申请\n' + '中'.repeat(410000) + '\n结束';
  for (const dir of ['sales', 'warehouse']) await writeFile(join(root, dir, 'rules.txt'), content);
  const first = await createRun(root, ['sales', 'warehouse']);
  const second = await createRun(root, ['sales', 'warehouse']);
  const [a, b] = first.sources;
  const file = a.files[0];
  assert.equal(file.size, Buffer.byteLength(content));
  assert.equal(file.hash, b.files[0].hash);
  assert.equal(file.hash, second.sources[0].files[0].hash);
  assert.equal(file.content, undefined);
  assert.match(file.segments[0].content, /^旧版申请/);
  assert.match(file.segments[1].content, /结束$/);
  assert.deepEqual(file.uncovered, [{ start: file.segments[0].end, end: file.segments[1].start }]);
  assert.ok(file.uncovered[0].end > file.uncovered[0].start);
  const firstManifest = JSON.parse(await readFile(join(root, '.product-docs/runs', first.run_id, 'run.json'), 'utf8'));
  const secondManifest = JSON.parse(await readFile(join(root, '.product-docs/runs', second.run_id, 'run.json'), 'utf8'));
  assert.equal(firstManifest.source.files[0].segments[0].content, undefined);
  assert.equal(firstManifest.source.files[0].segments[0].content_ref, secondManifest.source.files[0].segments[0].content_ref);
  assert.equal((await readdir(join(root, '.product-docs/source-content'))).length, 2);

  const changed = content.replace('中'.repeat(200000), '中'.repeat(199999) + '变');
  await writeFile(join(root, 'warehouse', 'rules.txt'), changed);
  const resumed = await resumeRun(root, first.run_id);
  assert.equal(resumed.status, 'blocked');
  assert.deepEqual(resumed.source_drift.map(item => [item.source_id, item.changed_paths]), [[b.source_id, ['rules.txt']]]);
  assert.equal(resumed.sources[1].files[0].hash, file.hash);
  assert.match(resumed.sources[1].files[0].segments[1].content, /结束$/);

  await rm(join(root, '.product-docs/source-content'), { recursive: true });
  const retained = await readRun(root, first.run_id);
  assert.equal(retained.content_status, 'degraded');
  assert.equal(retained.sources[0].files[0].segments[0].content, undefined);
  assert.ok(retained.diagnostics.some(item => item.code === 'source_content_unavailable'));
  const newest = await createRun(root, ['sales', 'warehouse']);
  assert.equal(compareSnapshots(retained.sources[1], newest.sources[1]).changes[0].precision, 'file');
});


test('暂存内容和工作区分别固定，PR 另保留不同于合并基线的实际 base', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ow10-vector-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', '样例作者');
  git('config', 'user.email', 'fixture@example.invalid');
  const app = join(root, 'app.txt');
  await writeFile(app, '初始业务');
  git('add', 'app.txt');
  git('commit', '-m', '初始提交');
  const fork = git('rev-parse', 'HEAD');
  const clean = await createRun(root, '.');
  await writeFile(app, '仅暂存的规则');
  git('add', 'app.txt');
  await writeFile(app, '初始业务');
  const dirty = await createRun(root, '.');
  assert.equal(dirty.task.source_vector[0].commit, fork);
  assert.notEqual(dirty.task.source_vector[0].staged_sha256, clean.task.source_vector[0].staged_sha256);
  assert.equal((await readRun(root, dirty.run_id)).source.staged[0].file.content, '仅暂存的规则');
  assert.equal(dirty.source.files[0].content, '初始业务');
  assert.deepEqual(compareSnapshots(clean.source, dirty.source).changes.map(file => file.path), ['app.txt']);
  assert.deepEqual((await resumeRun(root, clean.run_id)).source_drift[0].changed_paths, ['app.txt']);
  git('reset', '--', 'app.txt');

  await writeFile(join(root, 'base.txt'), '主线之后的规则');
  git('add', 'base.txt');
  git('commit', '-m', '主线后续提交');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-c', 'feature', fork);
  await writeFile(join(root, 'feature.txt'), '新规则');
  git('add', 'feature.txt');
  git('commit', '-m', '功能提交');
  const head = git('rev-parse', 'HEAD');
  const range = { from: fork, to: head, strategy: 'pull_request' as const, pr: { url: 'https://github.com/example/example/pull/1', base, head, merge_base: fork } };
  const snapshots = await compareGitRange(root, range, clean.source.source_id, { scanRules: clean.source.scan_rules });
  const result = await createSnapshotImpact(root, snapshots.before, snapshots.after, undefined, range, snapshots.pr_base);
  const stored = JSON.parse(await readFile(result.output, 'utf8'));
  assert.equal(stored.source_vector.pr_base.commit, base);
  assert.equal(stored.source_vector.before[0].commit, fork);
  assert.equal(stored.source_vector.after[0].commit, head);
  assert.ok(stored.source_pr_base.files.some(file => file.path === 'base.txt'));
  assert.deepEqual(stored.diff.changes.map(file => file.path), ['feature.txt']);
});


test('固定 Git 对象缺失保留未知路径，影响报告继续列出同仓可核查的变化', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ow10-gap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', '样例作者');
  git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(root, 'missing.txt'), '原规则');
  await writeFile(join(root, 'readable.txt'), '原可读规则');
  git('add', '.');
  git('commit', '-m', '初版');
  const first = await createRun(root, '.');
  await writeFile(join(root, 'missing.txt'), '新规则但对象缺失');
  await writeFile(join(root, 'readable.txt'), '新可读规则');
  git('add', 'missing.txt', 'readable.txt');
  git('commit', '-m', '调整规则');
  const object = git('rev-parse', 'HEAD:missing.txt');
  await rm(join(root, '.git/objects', object.slice(0, 2), object.slice(2)));
  const { before, after } = await compareGitRange(root, await resolveGitRange(root, { commit: 'HEAD' }), first.source.source_id, { scanRules: first.source.scan_rules });
  const report = await createSnapshotImpact(root, before, after);
  assert.deepEqual(report.diff.unknown_paths, ['missing.txt']);
  assert.deepEqual(report.diff.changes.map(file => file.path), ['readable.txt']);
  assert.equal(report.status, 'needs_agent');
});

test('离线改动和丢通知后，新 CLI 进程只列出受影响范围并与独立扫描对账', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ow10-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const command = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd: root, encoding: 'utf8' });
    assert.ok(result.stdout, result.stderr);
    return { exit: result.status, ...JSON.parse(result.stdout) };
  };
  for (const dir of ['sales/out', 'warehouse', '.product-docs/inputs']) await mkdir(join(root, dir), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', join(root, 'warehouse'), ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', '样例作者');
  git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(root, 'warehouse', 'rule.txt'), '旧规则');
  await writeFile(join(root, 'warehouse', 'obsolete.txt'), '将取消的入口');
  git('add', '.');
  git('commit', '-m', '初版');
  const config = join(root, 'product-docs.config.json');
  const writeConfig = (include: string[]) => writeFile(config, JSON.stringify({
    schema_version: '1.0', docs_dir: 'docs/product', sources: [{ path: 'sales', include_directories: include }, { path: 'warehouse' }],
  }));
  await writeConfig([]);
  await writeFile(join(root, 'sales/out/limits.txt'), '提交限制');
  const first = command('run', 'create');
  assert.equal(first.exit, 0);
  assert.deepEqual(first.task.source_vector.map(source => source.kind), ['directory', 'git']);

  // 在两次 CLI 调用之间离线改配置和代码，没有发送文件事件。
  await writeConfig(['out']);
  await writeFile(join(root, 'warehouse', 'rule.txt'), '新规则');
  await rm(join(root, 'warehouse', 'obsolete.txt'));
  const resumed = command('run', 'resume', first.run_id);
  assert.equal(resumed.exit, 1);
  assert.deepEqual(resumed.source_drift.map(item => item.changed_paths), [['obsolete.txt', 'rule.txt']]);
  assert.equal(resumed.sources[1].files.find(file => file.path === 'rule.txt').content, '旧规则');
  await writeFile(join(root, '.product-docs/inputs/impact.json'), JSON.stringify({ from_run: first.run_id }));
  const impact = command('impact');
  assert.equal(impact.exit, 0);
  assert.deepEqual(impact.source_impacts.map(source => source.diff.changes.map(file => file.path)), [['out/limits.txt'], ['obsolete.txt', 'rule.txt']]);
  assert.deepEqual(impact.source_vector.after, command('run', 'create').task.source_vector);
});
