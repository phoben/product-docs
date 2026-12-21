import { seedLegacySkills } from './helpers/legacy-skills.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { initialize, upgrade, recoverInstallation, uninstall } from '../src/core/install.ts';
import { installCodexHooks, installClaudeHooks, uninstallCodexHooks, uninstallClaudeHooks } from '../src/adapters/hosts/hook-install.ts';
import { withProjectDependencyLock } from '../src/dependencies/project-lock.ts';

test('完整卸载在同一项目事务中自动解除两平台自己的回调，不遗留失效Hook', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs uninstall hooks '));
  try {
    await initialize(root, { host: 'codex' });
    await initialize(root, { host: 'claude' });
    const config = await readFile(join(root, 'product-docs.config.json'), 'utf8');
    await writeFile(join(root, '.product-docs/claude-hooks-journal.json'), '{"schema_version":"1.0","status":"prepared"}');
    await assert.rejects(uninstall(root), /claude Hook 事务/);
    assert.equal(await readFile(join(root, 'product-docs.config.json'), 'utf8'), config);
    await rm(join(root, '.product-docs/claude-hooks-journal.json'));
    await withProjectDependencyLock(root, async () => {
      await assert.rejects(installCodexHooks(root, { cli_entry: join(process.cwd(), 'dist/index.js') }), /项目依赖正在写入/);
      await assert.rejects(installClaudeHooks(root, { cli_entry: join(process.cwd(), 'dist/index.js') }), /项目依赖正在写入/);
    });
    await installCodexHooks(root, { cli_entry: join(process.cwd(), 'dist/index.js') });
    await installClaudeHooks(root, { cli_entry: join(process.cwd(), 'dist/index.js') });
    await uninstall(root);
    await assert.rejects(readFile(join(root, '.codex/hooks.json')), /ENOENT/);
    await assert.rejects(readFile(join(root, '.claude/settings.json')), /ENOENT/);
    await assert.rejects(readFile(join(root, 'product-docs.config.json')), /ENOENT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const host of ['codex', 'claude'] as const) test(`${host} 与 Trellis、Matt 工作流及既有 Hook 共存，修复与中断回退保留原文件`, async () => {
  const root = await mkdtemp(join(tmpdir(), `pdocs ${host} 发行 `));
  const original = {
    'AGENTS.md': '# 原有规则\n按 .trellis/workflow.md 处理任务。\n',
    'CLAUDE.md': '# 原有 Claude 规则\n先读取 docs/agents/issue-tracker.md。\n',
    '.trellis/workflow.md': '# 原有工作流样本\n需求确认后开发，验证后交接。\n',
    'docs/agents/issue-tracker.md': '# Matt Pocock 工作流配置样本\n跟踪器使用 GitHub Issues。\n',
    '.agents/skills/team-note/SKILL.md': '---\nname: team-note\ndescription: 既有团队技能\n---\n保留团队约定。\n',
    '.claude/skills/team-note/SKILL.md': '---\nname: team-note\ndescription: 既有团队技能\n---\n保留团队约定。\n',
    '.claude/settings.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo existing-user-hook"}]}]},"env":{"TEAM_SAMPLE":"keep"}}\n',
    '.codex/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo existing-user-hook"}]}]},"state":{"user-hook":{"trusted_hash":"测试样本，不是真实信任记录"}}}\n',
    'docs/product/user-note.md': '# 人工补充\n主管审批前核对申请用途。\n',
  };
  try {
    for (const [file, text] of Object.entries(original)) {
      await mkdir(join(root, file, '..'), { recursive: true });
      await writeFile(join(root, file), text);
    }
    await initialize(root, { host });
    const rules = host === 'codex' ? 'AGENTS.md' : 'CLAUDE.md';
    const directory = host === 'codex' ? '.agents' : '.claude';
    const installedRules = await readFile(join(root, rules), 'utf8');
    await initialize(root, { host });
    await upgrade(root, { host });
    assert.equal(await readFile(join(root, rules), 'utf8'), installedRules);
    await seedLegacySkills(root, {
      [`${directory}/skills/manual-site/SKILL.md`]: '旧版网页技能',
      [`${directory}/skills/manual-video/SKILL.md`]: '旧版视频技能',
    });
    const missingSkill = join(root, directory, 'skills/manual-site/SKILL.md');
    await rm(missingSkill);
    await upgrade(root, { host });
    await assert.rejects(readFile(missingSkill), { code: 'ENOENT' });
    const paths = [rules, 'product-docs.config.json', '.product-docs/install-manifest.json'];
    const changes = await Promise.all(paths.map(async path => {
      const text = await readFile(join(root, path), 'utf8');
      return { path, original: text, intended: text + '\n' };
    }));
    await writeFile(join(root, '.product-docs/install-journal.json'), JSON.stringify({ schema_version: '1.0', status: 'prepared', backup: '测试中断现场', changes }));
    await writeFile(join(root, rules), changes[0].intended);
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    await mkdir(join(root, '.product-docs/install.lock'));
    await writeFile(join(root, '.product-docs/install.lock/owner.json'), JSON.stringify({ pid: dead.pid }));
    await recoverInstallation(root);
    assert.equal(await readFile(join(root, rules), 'utf8'), installedRules);
    const taken = join(root, directory, 'skills/manual-video/SKILL.md');
    await writeFile(taken, (await readFile(taken, 'utf8')) + '\n用户接管：保留这项培训约定。\n');
    await upgrade(root, { host });
    assert.match(await readFile(taken, 'utf8'), /用户接管/);
    await uninstall(root);
    assert.match(await readFile(taken, 'utf8'), /用户接管/);
    for (const [file, text] of Object.entries(original)) assert.equal((await readFile(join(root, file), 'utf8')).trimEnd(), text.trimEnd(), file);
    assert.equal(JSON.parse(await readFile(join(root, 'product-docs.lock.json'), 'utf8')).schema_version, '1.0');
  } finally { await rm(root, { recursive: true, force: true }); }
});
