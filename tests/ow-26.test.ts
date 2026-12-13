import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const entry = resolve('src/index.ts');

async function fixture(t: TestContext) {
  const area = await mkdtemp(join(tmpdir(), 'ow26 接入 '));
  t.after(() => rm(area, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: join(area, 'codex'), CLAUDE_CONFIG_DIR: join(area, 'claude'),
    CODEX_THREAD_ID: '', CLAUDECODE: '1', LC_ALL: '', LC_MESSAGES: '', LANG: 'en_US.UTF-8' };
  function cli(cwd: string, ...args: string[]) {
    const run = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd, env, encoding: 'utf8' });
    assert.ok(run.stdout || run.stderr, run.error?.message);
    return JSON.parse(run.stdout || run.stderr);
  }
  return { area, env, cli };
}

test('多目标与未授权接入不写项目，发现入口恢复并保全人工改动', async t => {
  const { area, env, cli } = await fixture(t);
  const workspace = join(area, '多个项目'), project = join(workspace, '仓库'), next = join(workspace, '采购');
  await mkdir(project, { recursive: true });
  await mkdir(next);
  for (const root of [project, next]) await writeFile(join(root, 'package.json'), '{"name":"fixture"}');
  assert.equal(cli(workspace, 'onboard', '仓库', '采购', '--yes').status, 'blocked');
  assert.equal(cli(project, 'onboard', '业务需求').code, 'PROJECT_AUTHORIZATION_REQUIRED');
  assert.equal(cli(workspace, 'discovery', 'install', '--workspace', '--yes').registered, true);
  assert.equal(cli(workspace, 'onboard', '业务需求').code, 'PROJECT_AUTHORIZATION_REQUIRED');
  assert.deepEqual(await readdir(project), ['package.json']);
  assert.deepEqual(await readdir(next), ['package.json']);
  const file = join(env.CLAUDE_CONFIG_DIR, 'CLAUDE.md');
  const initial = await readFile(file, 'utf8');
  const lock = join(env.CLAUDE_CONFIG_DIR, '.product-docs/dependencies/project-write.lock');
  await writeFile(lock, '{"pid":2147483647}');
  assert.equal(cli(project, 'discovery', 'upgrade', '--yes').status, 'blocked');
  assert.equal(cli(project, 'discovery', 'recover', '--yes').registered, true);
  assert.equal(await readFile(file, 'utf8'), initial);
  const edited = initial.replace('采购', '人工改动').replace('OntoWick 项目发现', '团队接管');
  await writeFile(file, edited);
  assert.equal(cli(project, 'discovery', 'remove', '--yes').status, 'blocked');
  assert.equal(await readFile(file, 'utf8'), edited);
  assert.deepEqual(await readdir(project), ['package.json']);
});

test('Codex 空覆盖文件不抢占已有用户规则，后续覆盖仍由用户控制', async t => {
  const { area, env, cli } = await fixture(t);
  await mkdir(env.CODEX_HOME);
  const regular = join(env.CODEX_HOME, 'AGENTS.md');
  const override = join(env.CODEX_HOME, 'AGENTS.override.md');
  await writeFile(regular, '\uFEFF# 原有指引\n');
  await writeFile(override, '');
  assert.equal(cli(area, 'discovery', 'install', '--host', 'codex', '--yes').file, 'AGENTS.md');
  assert.equal(await readFile(override, 'utf8'), '');
  assert.match(await readFile(regular, 'utf8'), /^\uFEFF<!-- ontowick-discovery:begin/);
  await writeFile(override, '# 后续覆盖\n');
  assert.equal(cli(area, 'discovery', 'upgrade', '--host', 'codex', '--yes').code, 'DISCOVERY_RULE_SHADOWED');
  assert.equal(cli(area, 'discovery', 'remove', '--host', 'codex', '--yes').status, 'completed');
  assert.equal(await readFile(regular, 'utf8'), '\uFEFF# 原有指引\n');
  assert.equal(await readFile(override, 'utf8'), '# 后续覆盖\n');
});

test('Agent 从子目录非交互接入当前项目，按宿主与语言取默认值并取得首查', async t => {
  const { area, cli } = await fixture(t);
  const project = join(area, '采购'), child = join(project, 'src');
  await mkdir(child, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: project }).status, 0);
  await writeFile(join(project, 'package.json'), '{"name":"purchase"}');
  await writeFile(join(child, 'package.json'), '{"name":"purchase-module"}');
  const result = cli(child, 'onboard', 'return limit', '--yes');
  assert.equal(result.project_root, await realpath(project));
  assert.equal(result.project_name, 'purchase');
  assert.equal(result.host, 'claude');
  assert.equal(result.action, 'initialized');
  assert.equal(result.context.scope.goal, 'return limit');
  assert.deepEqual(result.context.evidence, []);
  const config = JSON.parse(await readFile(join(project, 'product-docs.config.json'), 'utf8'));
  assert.deepEqual(config.sources, [{ path: '.' }]);
  assert.equal(config.language, 'en');
  assert.deepEqual(config.hosts, ['claude']);
  assert.deepEqual(await readdir(child), ['package.json']);
  assert.equal(cli(child, 'onboard', 'return limit').action, 'reused');
  assert.equal(cli(child, 'context', 'return limit').scope.goal, 'return limit');
  assert.deepEqual(await readdir(child), ['package.json']);
});

for (const host of ['codex', 'claude']) {
  test(`${host} 用户级入口只接入授权项目，升级和移除后保留项目入口和人工规则`, async t => {
    const { area, env, cli } = await fixture(t);
    const profile = host === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
    const rules = join(profile, host === 'codex' ? 'AGENTS.md' : 'CLAUDE.md');
    const workspace = join(area, '已授权');
    const project = join(workspace, '收货');
    const other = join(area, '未授权');
    const next = join(workspace, '新项目');
    const legacy = join(workspace, '旧资料');
    for (const root of [project, other, next, legacy]) {
      await mkdir(root, { recursive: true });
      assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    }
    await mkdir(profile);
    await writeFile(rules, '人工规则');
    await mkdir(join(legacy, 'docs/product'), { recursive: true });
    await writeFile(join(legacy, 'docs/product/manifest.json'), '{"schema_version":"1.0","kind":"project"}');
    const install = cli(workspace, 'discovery', 'install', '--host', host, '--workspace', '--yes');
    assert.equal(install.status, 'completed');
    assert.equal(install.loading, 'not_verified');
    const registered = await readFile(rules, 'utf8');
    assert.match(registered, /onboard/);
    assert.equal(cli(project, 'onboard', '收货', '--host', host).action, 'initialized');
    assert.equal(cli(project, 'onboard', '收货', '--host', host).language, 'zh-CN');
    assert.equal(cli(other, 'onboard', '收货', '--host', host).code, 'PROJECT_AUTHORIZATION_REQUIRED');
    assert.equal(cli(legacy, 'onboard', '收货', '--host', host).code, 'MIGRATION_REVIEW_REQUIRED');
    assert.deepEqual(await readdir(other), ['.git']);
    assert.deepEqual(await readdir(legacy), ['.git', 'docs']);
    await mkdir(join(legacy, '.product-docs/migrations'), { recursive: true });
    const migrationLock = join(legacy, '.product-docs/migrations/write.lock');
    await writeFile(migrationLock, '{"plan_id":"中断的事务"}');
    assert.equal(cli(legacy, 'onboard', '收货', '--host', host).code, 'MIGRATION_INCOMPLETE');
    assert.equal(await readFile(migrationLock, 'utf8'), '{"plan_id":"中断的事务"}');
    assert.equal(cli(project, 'discovery', 'upgrade', '--host', host, '--yes').status, 'completed');
    assert.equal((await readFile(rules, 'utf8')).match(/ontowick-discovery:begin/g)?.length, 1);
    assert.equal(cli(project, 'discovery', 'remove', '--host', host, '--yes').status, 'completed');
    assert.equal(await readFile(rules, 'utf8'), '人工规则');
    assert.equal(cli(project, 'onboard', '收货', '--host', host).action, 'reused');
    assert.equal(cli(next, 'onboard', '收货', '--host', host).code, 'PROJECT_AUTHORIZATION_REQUIRED');
    assert.deepEqual(await readdir(next), ['.git']);
  });
}
