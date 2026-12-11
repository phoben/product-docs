import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { initialize, doctor, recoverInstallation } from '../src/core/install.ts';

test('含空格目录重复初始化保留原规则及用户资料', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs 安装 '));
  try {
    await writeFile(join(root, 'AGENTS.md'), '# 原有规则\n保留它\n');
    await initialize(root);
    const first = await readFile(join(root, 'AGENTS.md'), 'utf8');
    await initialize(root);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), first);
    assert.match(first, /保留它/);
    assert.equal((await doctor(root)).status, 'completed');
    await writeFile(join(root, 'product-docs.config.json'), '{"用户":true}');
    await assert.rejects(initialize(root), /停止覆盖/);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), first);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function interrupted(root: string) {
  const changes = await Promise.all(['AGENTS.md', 'product-docs.config.json', 'product-docs.lock.json', '.product-docs/install-manifest.json']
    .map(async path => ({ path, original: await readFile(join(root, path), 'utf8'), intended: await readFile(join(root, path), 'utf8') + '\n' })));
  await writeFile(join(root, '.product-docs/install-journal.json'), JSON.stringify({ schema_version: '1.0', status: 'prepared', changes, backup: 'test-backup' }));
  await writeFile(join(root, changes[0].path), changes[0].intended);
  await mkdir(join(root, '.product-docs/install.lock'));
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  await writeFile(join(root, '.product-docs/install.lock/owner.json'), JSON.stringify({ pid: dead.pid }));
  return changes;
}

test('诊断中断安装并从持久日志恢复原文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-recovery-'));
  try {
    await initialize(root);
    const changes = await interrupted(root);
    assert.equal((await doctor(root)).status, 'blocked');
    assert.equal((await recoverInstallation(root)).status, 'completed');
    for (const item of changes) assert.equal(await readFile(join(root, item.path), 'utf8'), item.original);
    assert.equal((await doctor(root)).status, 'completed');
    await initialize(root);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('恢复不能抢运行中进程的锁，也不能覆盖中断后用户改动', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-recovery-'));
  try {
    await initialize(root);
    const changes = await interrupted(root);
    const ownerPath = join(root, '.product-docs/install.lock/owner.json');
    const deadOwner = await readFile(ownerPath, 'utf8');
    await writeFile(ownerPath, JSON.stringify({ pid: process.pid }));
    await assert.rejects(recoverInstallation(root), /仍在运行/);
    await writeFile(ownerPath, deadOwner);
    await writeFile(join(root, 'product-docs.config.json'), '{"用户接管":true}');
    await assert.rejects(recoverInstallation(root), /恢复冲突/);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), changes[0].intended);
    assert.equal(await readFile(join(root, 'product-docs.config.json'), 'utf8'), '{"用户接管":true}');
    assert.match((await doctor(root)).issues.join('\n'), /受管文件已变化/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('安装与恢复不穿过本机状态目录的符号链接', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-symlink-'));
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-outside-'));
  try {
    await symlink(outside, join(root, '.product-docs'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(initialize(root), /符号链接/);
    await assert.rejects(recoverInstallation(root), /符号链接/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('已有配置和错误标记不会被覆盖', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-'));
  try {
    await writeFile(join(root, 'AGENTS.md'), '<!-- product-docs:begin -->用户内容');
    await assert.rejects(initialize(root), /标记/);
    assert.equal((await doctor(root)).status, 'blocked');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('两种宿主安装共存，转换角色并保持各自原有规则与重复安装幂等', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-hosts-'));
  try {
    await writeFile(join(root, 'AGENTS.md'), '# Codex 原规则\n');
    await writeFile(join(root, 'CLAUDE.md'), '# Claude 原规则\n');
    await initialize(root, { host: 'codex' });
    const codexRules = await readFile(join(root, 'AGENTS.md'), 'utf8');
    await initialize(root, { host: 'claude' });
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), codexRules);
    const claudeRules = await readFile(join(root, 'CLAUDE.md'), 'utf8');
    assert.match(claudeRules, /Claude 原规则/);
    await initialize(root, { host: 'claude' });
    assert.equal(await readFile(join(root, 'CLAUDE.md'), 'utf8'), claudeRules);
    const config = JSON.parse(await readFile(join(root, 'product-docs.config.json'), 'utf8'));
    assert.equal(config.host, 'claude');
    assert.deepEqual(config.hosts, ['codex', 'claude']);
    assert.match(await readFile(join(root, '.agents/skills/manual-generate/SKILL.md'), 'utf8'), /name: manual-generate/);
    assert.match(await readFile(join(root, '.claude/skills/manual-generate/SKILL.md'), 'utf8'), /name: manual-generate/);
    assert.match(await readFile(join(root, '.codex/agents/feature-discovery.toml'), 'utf8'), /developer_instructions/);
    assert.match(await readFile(join(root, '.claude/agents/feature-discovery.md'), 'utf8'), /name: "feature-discovery"/);
    const diagnostic = await doctor(root);
    assert.equal(diagnostic.host.name, 'claude');
    assert.equal(diagnostic.host.loading, 'not_verified');
    assert.equal(diagnostic.host.roles, 'not_verified');
    assert.equal(diagnostic.status, 'completed');
    await writeFile(join(root, 'CLAUDE.md'), claudeRules.replace('产品资料由 Product Docs 管理', '用户修改的受管规则'));
    await assert.rejects(initialize(root, { host: 'claude' }), /受管规则已被修改/);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), codexRules);
  } finally { await rm(root, { recursive: true, force: true }); }
});
