import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, access, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { initialize } from '../src/core/install.ts';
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
