import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const entry = resolve('src/index.ts');
function cli(cwd: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout);
}

for (const platforms of [['codex'], ['claude'], ['codex', 'claude']]) {
  test(`纯核心安装与重复升级：${platforms.join('、')}`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ow21 项目 '));
    try {
      const input = join(cwd, '.product-docs/inputs');
      await mkdir(input, { recursive: true });
      await writeFile(join(input, 'init.json'), JSON.stringify({ hosts: platforms }));
      const result = cli(cwd, 'init', '--yes');
      assert.deepEqual(result.registered_platforms, platforms);
      assert.deepEqual(result.hooks_review_required, []);
      const probe = cli(cwd, 'doctor');
      assert.deepEqual(probe.skills, []);
      assert.equal(probe.host.loading, 'not_verified');
      for (const path of ['.agents/skills', '.claude/skills', '.codex/agents', '.claude/agents', '.codex/hooks.json', '.claude/settings.json', '.mcp.json']) {
        await assert.rejects(lstat(join(cwd, path)), { code: 'ENOENT' });
      }
      const rules = platforms.map(host => join(cwd, host === 'claude' ? 'CLAUDE.md' : 'AGENTS.md'));
      const installed = await Promise.all(rules.map(file => readFile(file, 'utf8')));
      for (const body of installed) {
        assert.equal(body.match(/product-docs:begin/g)?.length, 1);
        assert.match(body, /ontowick context .*--json/);
        assert.match(body, /第一项工具调用[^\n]*ontowick context[^\n]*先读查询结果，再列目录、打开源码/);
        assert.match(body, /第一项工具调用[^\n]*node \.\/node_modules\/product-docs-workspace\/dist\/index\.js context "业务词" --read-only --json/);
        assert.match(body, /先续页和核对已确认别名[^\n]*入口、写入点、拒绝分支和测试/);
        assert.match(body, /默认最多两轮[^\n]*断点/);
        assert.match(body, /不能写任务文件[^\n]*逐题[^\n]*禁止签发已核验收尾/);
        assert.match(body, /ontowick finish/);
        assert.match(body, /RECONCILE_REQUIRED[^\n]*review status[^\n]*不重复执行同一查询/);
        assert.match(body, /flow interrupt[^\n]*flow take[^\n]*flow record[^\n]*flow take/);
        assert.match(body, /ontowick artifact plan.*question.*ontowick artifact decide/);
        assert.match(body, /只有用户明确要求登记或补登.*直接处理交接.*先省略 register/);
        assert.equal(body, installed[0]);
      }
      cli(cwd, 'upgrade');
      cli(cwd, 'upgrade');
      assert.deepEqual(await Promise.all(rules.map(file => readFile(file, 'utf8'))), installed);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test('卸载纯核心时保留另一个宿主、用户接管的指引与知识版本', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'ow21 卸载 '));
  try {
    const input = join(cwd, '.product-docs/inputs');
    await mkdir(input, { recursive: true });
    await writeFile(join(input, 'init.json'), '{"hosts":["codex","claude"]}');
    cli(cwd, 'init', '--yes');
    await copyFile(resolve('fixtures/ow-03/warehouse.json'), join(input, 'knowledge.json'));
    await copyFile(resolve('fixtures/ow-03/agreement.md'), join(cwd, 'agreement.md'));
    cli(cwd, 'knowledge', 'save');
    const knowledge = cli(cwd, 'knowledge', 'read');
    const codex = await readFile(join(cwd, 'AGENTS.md'), 'utf8');
    const claude = (await readFile(join(cwd, 'CLAUDE.md'), 'utf8')).replace('产品资料由 Product Docs 管理', '团队已接管此规则');
    await writeFile(join(cwd, 'CLAUDE.md'), claude);
    await writeFile(join(input, 'uninstall.json'), '{"hosts":["claude"]}');
    const partial = cli(cwd, 'uninstall', '--yes');
    assert.deepEqual(partial.registered_platforms, ['codex']);
    assert.ok(partial.retained.includes('CLAUDE.md'));
    assert.equal(await readFile(join(cwd, 'AGENTS.md'), 'utf8'), codex);
    await writeFile(join(input, 'uninstall.json'), '{"hosts":["codex"]}');
    assert.deepEqual(cli(cwd, 'uninstall', '--yes').registered_platforms, []);
    assert.equal(await readFile(join(cwd, 'CLAUDE.md'), 'utf8'), claude);
    assert.doesNotMatch(await readFile(join(cwd, 'AGENTS.md'), 'utf8'), /product-docs:begin/);
    await assert.rejects(lstat(join(cwd, 'product-docs.config.json')), { code: 'ENOENT' });
    assert.deepEqual(cli(cwd, 'knowledge', 'read'), knowledge);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('发行包安装核心时仅解析核心运行依赖', async () => {
  const manifest = JSON.parse(await readFile('package.json', 'utf8'));
  for (const dependencies of [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies]) {
    assert.ok(!dependencies?.playwright);
    assert.ok(!dependencies?.pptxgenjs);
  }
});
