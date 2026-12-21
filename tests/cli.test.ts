import { seedLegacySkills } from './helpers/legacy-skills.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, access, rm, writeFile, readFile, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { initialize } from '../src/core/install.ts';
const execute = promisify(execFile), command = resolve('src/index.ts');
const cli = async (root: string, ...args: string[]) => JSON.parse((await execute(process.execPath, [command, ...args, '--json'], { cwd: root })).stdout);
async function input(root: string, name: string, data: unknown) {
  await mkdir(join(root, '.product-docs/inputs'), { recursive: true });
  await writeFile(join(root, `.product-docs/inputs/${name}.json`), JSON.stringify(data));
}
test('非交互需要固定明确选择；初始化、全平台更新、局部和最终卸载仅作用当前项目', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-cli-'));
  const other = await mkdtemp(join(tmpdir(), 'pdocs-other-'));
  try {
    await initialize(other);
    const untouched = await readFile(join(other, '.product-docs/install-manifest.json'), 'utf8');
    await assert.rejects(cli(root, 'init'), /交互终端/);
    await assert.rejects(cli(root, 'init', '--yes'), /inputs\/init.json/);
    await assert.rejects(access(join(root, '.product-docs')));
    await input(root, 'init', { hosts: ['codex', 'claude'], hooks: true, artifactSkills: true });
    assert.deepEqual((await cli(root, 'init', '--yes')).registered_platforms, ['codex', 'claude']);
    for (const dir of ['.agents/skills', '.claude/skills']) await assert.rejects(access(join(root, dir)), { code: 'ENOENT' });
    await seedLegacySkills(root, { '.claude/skills/manual-site/SKILL.md': '旧版技能' });
    await rm(join(root, '.claude/skills/manual-site/SKILL.md'));
    assert.deepEqual((await cli(root, 'upgrade')).updated_platforms, ['codex', 'claude']);
    await assert.rejects(access(join(root, '.claude/skills/manual-site/SKILL.md')), { code: 'ENOENT' });
    await assert.rejects(cli(root, 'uninstall'), /交互终端/);
    await input(root, 'uninstall', { hosts: ['claude'] });
    assert.deepEqual((await cli(root, 'uninstall', '--yes')).registered_platforms, ['codex']);
    await access(join(root, '.codex/hooks.json'));
    await assert.rejects(access(join(root, '.claude/settings.json')));
    await input(root, 'uninstall', { hosts: ['codex'] });
    assert.deepEqual((await cli(root, 'uninstall', '--yes')).registered_platforms, []);
    await assert.rejects(access(join(root, 'product-docs.config.json')));
    assert.equal(await readFile(join(other, '.product-docs/install-manifest.json'), 'utf8'), untouched);
  } finally { await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); }
});

test('所有旧项目及输入路径参数在创建任何资产前拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-cli-contracts-'));
  try {
    const invalid = [
      ['init', '.'], ['init', '--host', 'codex'], ['upgrade', '.'], ['upgrade', '--host', 'claude'], ['uninstall', '.'], ['doctor', '.'], ['recover', '.'],
      ['validate', 'docs/product'], ['status', '--package', '.'], ['run', 'create', '--source', '.'], ['run', 'create', '--remote', 'file:///other'],
      ['run', 'submit', 'run-placeholder', '--package', '.'], ['build', '--course', 'a.json'], ['build', '--storyboard', 'a.json'], ['build', '--package', '.'],
      ['update', 'a.json'], ['progress', 'a.json'], ['event', 'a.json'], ['checkpoint', 'a.json'], ['verify', '--output', '.'], ['verify', 'a.json'],
      ['audit', '--expectations', 'a.json'], ['pack', '--results', 'a.json'], ['pack', '--output', '.'], ['serve', '.'], ['hooks', 'remove', '--root', '.'], ['hooks', 'install', '--host', 'claude'],
      ['impact', '--repo', '.'], ['impact', '--source', '.'], ['batch', 'create', 'a.json'], ['batch', 'finish', 'b', 'i', 't', 'a.json'], ['deps', 'probe', '--python', 'python'],
    ];
    for (const args of invalid) await assert.rejects(cli(root, ...args), /未知参数|不接受路径|多余目标|不接受|检查点只支持/);
    await assert.rejects(cli(root, 'hook', '--root', root, '--owner', 'product-docs'), /仅支持当前目录/);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('固定请求不读取其他文件，输入链接和损坏JSON停止执行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-inputs-'));
  const other = await mkdtemp(join(tmpdir(), 'pdocs-inputs-other-'));
  try {
    await assert.rejects(cli(root, 'checkpoint', 'save'), /inputs\/checkpoint.json/);
    await mkdir(join(root, '.product-docs'));
    await symlink(other, join(root, '.product-docs/inputs'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(cli(root, 'checkpoint', 'save'), /符号链接/);
    await rm(join(root, '.product-docs/inputs'), { recursive: true });
    await input(root, 'init', { hosts: [] });
    await assert.rejects(cli(root, 'init', '--yes'), /平台列表/);
    await writeFile(join(root, '.product-docs/inputs/init.json'), '{损坏');
    await assert.rejects(cli(root, 'init', '--yes'), /不是有效 JSON/);
    await assert.rejects(access(join(root, 'product-docs.config.json')));
  } finally { await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); }
});
