import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { installCodexHooks, uninstallCodexHooks, recoverCodexHooks, installClaudeHooks, uninstallClaudeHooks, recoverClaudeHooks } from '../src/adapters/hosts/hook-install.ts';

const settings = { cli_entry: resolve('dist/index.js') };

test('Claude exec参数保留原有设置及同为Node的用户Hook，重复安装不重复，移除只处理自身', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs Claude hook 中文 '));
  try {
    const original = { env: { TEAM: '保留' }, permissions: { allow: ['Bash(npm test)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: process.execPath, args: ['user-hook.mjs'] }] }] } };
    await mkdir(join(root, '.claude'));
    await writeFile(join(root, '.claude/settings.json'), JSON.stringify(original));
    const installed = await installClaudeHooks(root, settings);
    assert.equal(installed.requires_trust, true);
    assert.equal(installed.native_verification, 'not_verified');
    const current = await readFile(join(root, '.claude/settings.json'), 'utf8');
    await installClaudeHooks(root, settings);
    assert.equal(await readFile(join(root, '.claude/settings.json'), 'utf8'), current);
    const config = JSON.parse(current);
    assert.equal(config.hooks.Stop.length, 2);
    const handler = config.hooks.Stop[1].hooks[0];
    assert.equal(handler.command, process.execPath);
    assert.deepEqual(handler.args, [settings.cli_entry, 'hook', '--root', root, '--owner', 'product-docs']);
    assert.equal(handler.commandWindows, undefined);
    assert.equal(handler.onFailure, 'continue');
    await uninstallClaudeHooks(root);
    assert.deepEqual(JSON.parse(await readFile(join(root, '.claude/settings.json'), 'utf8')), original);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Claude安装可回滚中断，保留新加设置和被接管的处理器，不改其他宿主', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs Claude recovery '));
  try {
    await mkdir(join(root, '.claude'));
    await writeFile(join(root, '.claude/settings.json'), '{"env":{"KEEP":"true"}}');
    await installClaudeHooks(root, settings);
    const paths = ['.claude/settings.json', '.product-docs/claude-hooks.json'];
    const changes = await Promise.all(paths.map(async path => { const text = await readFile(join(root, path), 'utf8'); return { path, original: text, intended: text + '\n' }; }));
    await writeFile(join(root, '.product-docs/claude-hooks-journal.json'), JSON.stringify({ schema_version: '1.0', id: randomUUID(), operation: 'install', status: 'prepared', changes }));
    await writeFile(join(root, paths[0]), changes[0].intended);
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    await writeFile(join(root, '.product-docs/claude-hooks.lock'), JSON.stringify({ pid: dead.pid }));
    await recoverClaudeHooks(root);
    assert.equal(await readFile(join(root, paths[0]), 'utf8'), changes[0].original);
    await assert.rejects(readFile(join(root, '.codex/hooks.json')), /ENOENT/);
    const config = JSON.parse(changes[0].original);
    config.hooks.Stop[0].hooks[0].args.push('用户接管');
    await writeFile(join(root, paths[0]), JSON.stringify(config));
    await assert.rejects(installClaudeHooks(root, settings), /用户修改/);
    await assert.rejects(uninstallClaudeHooks(root), /用户修改/);
    await writeFile(join(root, paths[0]), changes[0].original);
    await uninstallClaudeHooks(root);
    assert.deepEqual(JSON.parse(await readFile(join(root, paths[0]), 'utf8')), { env: { KEEP: 'true' } });
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('显式安装可与已有Hook和信任记录共存，重复安装及移除只处理自身', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs hook 空格 '));
  try {
    const existing = { description: '用户事件', state: { 'user-hook': { trusted_hash: '保留已有信任值' } }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-event' }] }] } };
    await mkdir(join(root, '.codex'));
    await writeFile(join(root, '.codex/hooks.json'), JSON.stringify(existing));
    const first = await installCodexHooks(root, settings);
    assert.equal(first.requires_trust, true);
    assert.equal(first.native_verification, 'not_verified');
    const current = await readFile(join(root, '.codex/hooks.json'), 'utf8');
    await installCodexHooks(root, settings);
    assert.equal(await readFile(join(root, '.codex/hooks.json'), 'utf8'), current);
    assert.equal(JSON.parse(current).hooks.Stop.length, 2);
    assert.equal((await uninstallCodexHooks(root)).status, 'completed');
    assert.deepEqual(JSON.parse(await readFile(join(root, '.codex/hooks.json'), 'utf8')), existing);
    assert.equal((await uninstallCodexHooks(root)).status, 'not_owned');
    assert.ok((await readdir(join(root, '.product-docs/codex-hooks-history'))).length >= 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('新建的纯受管配置可清理，用户修改处理器后安装和移除均保留现场', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-hook-owned-'));
  try {
    await installCodexHooks(root, settings);
    await uninstallCodexHooks(root);
    await assert.rejects(readFile(join(root, '.codex/hooks.json')), /ENOENT/);
    await installCodexHooks(root, settings);
    const path = join(root, '.codex/hooks.json');
    const config = JSON.parse(await readFile(path, 'utf8'));
    config.hooks.Stop[0].hooks[0].timeout = 42;
    const changed = JSON.stringify(config);
    await writeFile(path, changed);
    await assert.rejects(installCodexHooks(root, settings), /用户修改/);
    await assert.rejects(uninstallCodexHooks(root), /用户修改/);
    assert.equal(await readFile(path, 'utf8'), changed);
    config.hooks.Stop[0].hooks[0].timeout = 5;
    config.hooks.Stop[0].hooks[0].command = '用户接管后的命令';
    config.hooks.Stop[0].hooks[0].commandWindows = '用户接管后的Windows命令';
    const takenOver = JSON.stringify(config);
    await writeFile(path, takenOver);
    await assert.rejects(installCodexHooks(root, settings), /用户修改/);
    await assert.rejects(uninstallCodexHooks(root), /用户修改/);
    assert.equal(await readFile(path, 'utf8'), takenOver);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function interrupt(root: string) {
  const paths = ['.codex/hooks.json', '.product-docs/codex-hooks.json'];
  const changes = await Promise.all(paths.map(async path => { const original = await readFile(join(root, path), 'utf8'); return { path, original, intended: original + '\n' }; }));
  await writeFile(join(root, '.product-docs/codex-hooks-journal.json'), JSON.stringify({ schema_version: '1.0', id: randomUUID(), operation: 'install', status: 'prepared', changes }));
  await writeFile(join(root, changes[0].path), changes[0].intended);
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  await writeFile(join(root, '.product-docs/codex-hooks.lock'), JSON.stringify({ pid: dead.pid }));
  return changes;
}
test('从中断原稿和目标稿恢复，仍运行的进程和审核后用户变化不会被覆盖', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-hook-recover-'));
  try {
    await installCodexHooks(root, settings);
    const changes = await interrupt(root);
    await assert.rejects(installCodexHooks(root, settings), /EEXIST/);
    const owner = await readFile(join(root, '.product-docs/codex-hooks.lock'), 'utf8');
    await writeFile(join(root, '.product-docs/codex-hooks.lock'), JSON.stringify({ pid: process.pid }));
    await assert.rejects(recoverCodexHooks(root), /仍在运行/);
    await writeFile(join(root, '.product-docs/codex-hooks.lock'), owner);
    const altered = JSON.parse(changes[0].intended);
    altered.state = { 'user-reviewed': { trusted_hash: '原生审核后新增，不得回滚' } };
    await writeFile(join(root, changes[0].path), JSON.stringify(altered));
    await assert.rejects(recoverCodexHooks(root), /已有用户修改/);
    assert.equal(JSON.parse(await readFile(join(root, changes[0].path), 'utf8')).state['user-reviewed'].trusted_hash, '原生审核后新增，不得回滚');
    await writeFile(join(root, changes[0].path), changes[0].intended);
    assert.equal((await recoverCodexHooks(root)).status, 'completed');
    for (const item of changes) assert.equal(await readFile(join(root, item.path), 'utf8'), item.original);
    await installCodexHooks(root, settings);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('项目根祖先、配置目录或本机归属目录的符号链接均停止写入', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-hook-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-hook-outside-'));
  try {
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(outside, join(root, 'parent'), type);
    await assert.rejects(installCodexHooks(join(root, 'parent/project'), settings), /符号链接/);
    await symlink(outside, join(root, '.codex'), type);
    await assert.rejects(installCodexHooks(root, settings), /符号链接/);
    await rm(join(root, '.codex'), { recursive: true });
    await rm(join(root, '.product-docs'), { recursive: true, force: true });
    await symlink(outside, join(root, '.product-docs'), type);
    await assert.rejects(installCodexHooks(root, settings), /符号链接/);
    assert.deepEqual(await readdir(outside), []);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});
