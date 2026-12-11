import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, access, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { initialize } from '../src/core/install.ts';
import { installCodexHooks } from '../src/adapters/hosts/hook-install.ts';
const execute = promisify(execFile);
const command = resolve('src/index.ts');

test('选项在目标目录之前时卸载仍只作用于指定目标', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-cli-'));
  try {
    const current = join(root, 'current'), target = join(root, 'target project');
    await initialize(current); await initialize(target);
    await assert.rejects(execute(process.execPath, [command, 'uninstall', target, '额外目标'], {cwd:current}), error => error.code === 1);
    await access(join(target, 'product-docs.config.json'));
    const result = await execute(process.execPath, [command, 'uninstall', '--json', target], {cwd:current,encoding:'utf8'});
    assert.equal(JSON.parse(result.stdout).status, 'completed');
    await access(join(current, 'product-docs.config.json'));
    await assert.rejects(access(join(target, 'product-docs.config.json')));
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('未知参数和缺少值不会隐式初始化当前目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-cli-'));
  try {
    await assert.rejects(execute(process.execPath, [command,'init','--typo'], {cwd:root}), error => error.code === 1);
    await assert.rejects(execute(process.execPath, [command,'init','--host'], {cwd:root}), error => error.code === 1);
    await assert.rejects(access(join(root,'product-docs.config.json')));
    const result = await execute(process.execPath,[command,'init','--json',root],{cwd:root,encoding:'utf8'});
    assert.equal(JSON.parse(result.stdout).status,'completed');
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('Hook额外目录不能误作用于当前项目，必须用root明确目标', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-cli-hooks-'));
  try {
    const current = join(root, 'current'), target = join(root, 'target');
    await installCodexHooks(current, { cli_entry: command });
    await installCodexHooks(target, { cli_entry: command });
    const before = await readFile(join(current, '.codex/hooks.json'), 'utf8');
    await assert.rejects(execute(process.execPath, [command, 'hooks', 'remove', target], { cwd: current }), error => error.code === 1 && /多余目标/.test(error.stderr));
    assert.equal(await readFile(join(current, '.codex/hooks.json'), 'utf8'), before);
    await execute(process.execPath, [command, 'hooks', 'remove', '--root', target], { cwd: current });
    assert.equal(await readFile(join(current, '.codex/hooks.json'), 'utf8'), before);
    await assert.rejects(access(join(target, '.codex/hooks.json')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('子命令拒绝多余位置参数和未使用选项，在任何任务创建前停止', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-cli-contracts-'));
  try {
    const invalid = [
      ['run', 'create', '额外目标'], ['run', 'create', '--package', '其他资料'], ['run', 'create', '--ref', 'HEAD'],
      ['run', 'publish', 'run-placeholder', '--package', '其他资料'], ['run', 'resume', 'run-placeholder', '--source', '.'],
      ['run', 'submit', 'run-placeholder', '多余值', '--package', '.'],
      ['batch', 'report', 'batch-placeholder', '多余值'], ['batch', 'merge', 'batch-placeholder', '0', '其他目标'],
      ['deps', 'prepare', 'site', '--license-use', 'individual-research'], ['deps', 'probe', '--license-use', 'individual-research'],
      ['deps', 'prepare', 'video', '--python', 'python'], ['deps', 'plan', 'site', '多余值'],
      ['build', '--format', 'html', '--renderer', 'remotion'], ['verify', 'plan.json', '--runner', 'cli', '--output', 'unused'],
      ['impact', '--commit', 'HEAD', '--from', 'A', '--to', 'B'], ['impact', '--from-run', 'run-placeholder', '--repo', '.'],
    ];
    for (const args of invalid) {
      await assert.rejects(execute(process.execPath, [command, ...args], { cwd: root }), error => error.code === 1 && /多余目标|不支持参数|需要明确|只能选择/.test(error.stderr), args.join(' '));
    }
    await assert.rejects(access(join(root, '.product-docs')));
  } finally { await rm(root, { recursive: true, force: true }); }
});
