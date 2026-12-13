import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, symlink, mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { watch, readFileSync, writeFileSync } from 'node:fs';
import { initialize, doctor, recoverInstallation, uninstall, upgrade } from '../src/core/install.ts';

test('含空格目录重复初始化保留原规则及用户资料', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs 安装 '));
  try {
    await writeFile(join(root, 'AGENTS.md'), '# 原有规则\n保留它\n');
    await initialize(root);
    const first = await readFile(join(root, 'AGENTS.md'), 'utf8');
    await initialize(root);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), first);
    assert.match(first, /保留它/);
    const diagnosis = await doctor(root);
    assert.equal(diagnosis.status, 'completed');
    assert.ok(diagnosis.dependencies.some(item => item.id === 'python'));
    assert.ok(diagnosis.dependencies.some(item => item.id === 'chromium'));
    assert.equal(diagnosis.ego.runtime.application, 'not_probed');
    await writeFile(join(root, 'product-docs.config.json'), '{"用户":true}');
    await assert.rejects(initialize(root), /停止覆盖/);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), first);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('升级复用受管安装事务并保留原有规则', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-upgrade-'));
  try {
    await writeFile(join(root, 'AGENTS.md'), '# 用户规则\n');
    await initialize(root);
    const before = await readFile(join(root, 'AGENTS.md'), 'utf8');
    const result = await upgrade(root);
    assert.equal(result.status, 'completed');
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), before);
    assert.match(result.message, /外部依赖保持原归属/);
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
    await initialize(root, { host: 'codex', artifactSkills: true });
    const codexRules = await readFile(join(root, 'AGENTS.md'), 'utf8');
    await initialize(root, { host: 'claude', artifactSkills: true });
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), codexRules);
    const claudeRules = await readFile(join(root, 'CLAUDE.md'), 'utf8');
    assert.match(claudeRules, /Claude 原规则/);
    await initialize(root, { host: 'claude' });
    assert.equal(await readFile(join(root, 'CLAUDE.md'), 'utf8'), claudeRules);
    const config = JSON.parse(await readFile(join(root, 'product-docs.config.json'), 'utf8'));
    assert.equal(config.host, 'codex');
    assert.deepEqual(config.hosts, ['codex', 'claude']);
    assert.match(await readFile(join(root, '.agents/skills/manual-generate/SKILL.md'), 'utf8'), /name: manual-generate/);
    assert.match(await readFile(join(root, '.claude/skills/manual-generate/SKILL.md'), 'utf8'), /name: manual-generate/);
    assert.match(await readFile(join(root, '.codex/agents/feature-discovery.toml'), 'utf8'), /developer_instructions/);
    assert.match(await readFile(join(root, '.claude/agents/feature-discovery.md'), 'utf8'), /name: "feature-discovery"/);
    const diagnostic = await doctor(root);
    assert.equal(diagnostic.host.name, 'codex');
    assert.equal(diagnostic.host.loading, 'not_verified');
    assert.equal(diagnostic.host.roles, 'not_verified');
    assert.equal(diagnostic.status, 'completed');
    await writeFile(join(root, 'CLAUDE.md'), claudeRules.replace('产品资料由 Product Docs 管理', '用户修改的受管规则'));
    await assert.rejects(initialize(root, { host: 'claude' }), /受管规则已被修改/);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), codexRules);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('卸载保留用户接管技能、已有规则、正文与图片', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-uninstall-'));
  try {
    await writeFile(join(root, 'AGENTS.md'), '# 用户规则\n');
    await initialize(root, { artifactSkills: true });
    const skill = join(root, '.agents/skills/manual-site/SKILL.md');
    await writeFile(skill, '用户接管的技能');
    await mkdir(join(root, 'docs/product'), {recursive:true});
    await writeFile(join(root, 'docs/product/README.md'), '用户手册');
    const result = await uninstall(root);
    assert.ok(result.retained_external.some(item => item.includes('Python')));
    assert.ok(result.retained.includes('.agents/skills/manual-site/SKILL.md'));
    assert.equal(await readFile(skill, 'utf8'), '用户接管的技能');
    assert.equal(await readFile(join(root, 'docs/product/README.md'), 'utf8'), '用户手册');
    assert.match(await readFile(join(root, 'AGENTS.md'), 'utf8'), /用户规则/);
    assert.doesNotMatch(await readFile(join(root, 'AGENTS.md'), 'utf8'), /product-docs:begin/);
    assert.equal((await uninstall(root)).status, 'completed');
  } finally { await rm(root, {recursive:true,force:true}); }
});

test('已提交的删除事务恢复时保持删除结果，不重建旧文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-deleted-'));
  try {
    await initialize(root);
    const path = join(root, 'product-docs.config.json');
    const original = await readFile(path, 'utf8');
    await rm(path);
    const journal = join(root, '.product-docs/install-journal.json');
    await writeFile(journal, JSON.stringify({ schema_version: '1.0', status: 'committed', backup: '测试删除事务',
      changes: [{ path: 'product-docs.config.json', original, intended: null }] }));
    assert.match((await recoverInstallation(root)).message, /确认安装提交/);
    await assert.rejects(readFile(path), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
    await assert.rejects(readFile(journal), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('初始化计划形成后用户编辑规则，当前内容和恢复现场被保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-install-cas-'));
  let watcher: ReturnType<typeof watch> | undefined;
  try {
    await writeFile(join(root, 'AGENTS.md'), '# 用户原规则\n');
    await mkdir(join(root, '.product-docs'));
    let edited = false;
    watcher = watch(await realpath(join(root, '.product-docs')), (_event, filename) => {
      if (!edited && filename?.toString() === 'install-journal.json') {
        edited = true;
        writeFileSync(join(root, 'AGENTS.md'), '# 用户原规则\n用户在计划之后补充的内容\n');
      }
    });
    await assert.rejects(initialize(root), /发生变化|恢复冲突/);
    assert.equal(edited, true);
    assert.match(await readFile(join(root, 'AGENTS.md'), 'utf8'), /计划之后补充/);
    assert.match(await readFile(join(root, '.product-docs/install-journal.json'), 'utf8'), /prepared/);
  } finally { watcher?.close(); await rm(root, { recursive: true, force: true }); }
});

test('卸载计划形成后接管技能不会被删除，恢复时明确报告冲突', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-uninstall-cas-'));
  let watcher: ReturnType<typeof watch> | undefined;
  try {
    await initialize(root, { artifactSkills: true });
    const path = join(root, '.agents/skills/manual-video/SKILL.md');
    let edited = false;
    watcher = watch(await realpath(join(root, '.product-docs')), (_event, filename) => {
      if (!edited && filename?.toString() === 'install-journal.json') {
        edited = true;
        const original = readFileSync(path, 'utf8');
        writeFileSync(path, original + '\n用户在卸载期间接管技能\n');
      }
    });
    await assert.rejects(uninstall(root), /发生变化|恢复冲突/);
    assert.equal(edited, true);
    assert.match(await readFile(path, 'utf8'), /卸载期间接管技能/);
    await assert.rejects(recoverInstallation(root), /恢复冲突/);
    assert.match(await readFile(join(root, '.product-docs/install-journal.json'), 'utf8'), /prepared/);
  } finally { watcher?.close(); await rm(root, { recursive: true, force: true }); }
});
