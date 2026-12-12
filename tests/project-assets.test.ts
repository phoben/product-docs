import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { initialize, registeredPlatforms, uninstall, upgrade, recoverInstallation, manageProjectHooks } from '../src/core/install.ts';
import { installClaudeHooks } from '../src/adapters/hosts/hook-install.ts';
import { initializePrompt, uninstallPrompt, type PromptIO } from '../src/cli/interactive.ts';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function prompts(answers: string[]) {
  const output: string[] = [];
  const io: PromptIO = { question: async text => { output.push(text); assert.ok(answers.length, '提问超出预期'); return answers.shift()!; }, write: text => output.push(text), close: () => {} };
  return { io, output };
}
test('交互多选与取消不写资产，卸载只呈现已登记平台', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-prompts-'));
  try {
    const cancelled = prompts(['q']);
    assert.equal(await initializePrompt(root, cancelled.io), undefined);
    assert.deepEqual(await readdir(root), []);
    const selected = prompts(['9', '1,2', '', '', '', 'n', 'y']);
    const options = await initializePrompt(root, selected.io);
    assert.deepEqual(options?.hosts, ['codex', 'claude']);
    assert.deepEqual(await readdir(root), []);
    await initialize(root, options);
    const exit = prompts(['2', 'n']);
    assert.equal(await uninstallPrompt(root, exit.io), undefined);
    assert.deepEqual(await registeredPlatforms(root), ['codex', 'claude']);
    await uninstall(root, { hosts: ['claude'] });
    const only = prompts(['q']); await uninstallPrompt(root, only.io);
    assert.doesNotMatch(only.output.join(''), /Claude Code/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('独立Hook入口统一预检，第二个平台冲突不会先改变第一个平台', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-hooks-all-'));
  try {
    await initialize(root, { hosts: ['codex', 'claude'], hooks: true, cliEntry: resolve('old/index.js') });
    const file = join(root, '.claude/settings.json');
    await writeFile(file, (await readFile(file, 'utf8')).replace('"timeout": 5', '"timeout": 8'));
    const paths = ['.codex/hooks.json', '.product-docs/codex-hooks.json', '.claude/settings.json', '.product-docs/claude-hooks.json'];
    const before = await Promise.all(paths.map(path => readFile(join(root, path), 'utf8')));
    await assert.rejects(manageProjectHooks(root, 'install', resolve('new/index.js')), /用户修改/);
    await assert.rejects(manageProjectHooks(root, 'remove'), /用户修改/);
    assert.deepEqual(await Promise.all(paths.map(path => readFile(join(root, path), 'utf8'))), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('旧版未登记平台的Hook阻止最终卸载，统一移除后才清理共享配置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-legacy-hook-only-'));
  try {
    await initialize(root, { host: 'codex' });
    await installClaudeHooks(root, { cli_entry: resolve('src/index.ts') });
    const config = await readFile(join(root, 'product-docs.config.json'), 'utf8');
    await assert.rejects(uninstall(root), /未登记的 claude Hook/);
    assert.equal(await readFile(join(root, 'product-docs.config.json'), 'utf8'), config);
    await manageProjectHooks(root, 'remove');
    await assert.rejects(access(join(root, '.claude/settings.json')));
    await uninstall(root);
    await assert.rejects(access(join(root, 'product-docs.config.json')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('两平台旧Hook恢复统一预检，用户修改阻止全部回滚，排除冲突后共同恢复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-hooks-recover-all-'));
  try {
    await initialize(root, { hosts: ['codex', 'claude'], hooks: true });
    const originals = new Map<string, string>();
    for (const host of ['codex', 'claude']) {
      const hook = host === 'codex' ? '.codex/hooks.json' : '.claude/settings.json';
      const changes = await Promise.all([hook, `.product-docs/${host}-hooks.json`].map(async path => {
        const original = await readFile(join(root, path), 'utf8'); originals.set(path, original);
        await writeFile(join(root, path), original + '\n');
        return { path, original, intended: original + '\n' };
      }));
      await writeFile(join(root, `.product-docs/${host}-hooks-journal.json`), JSON.stringify({ schema_version: '1.0', id: randomUUID(), status: 'prepared', operation: 'install', changes }));
    }
    const file = join(root, '.claude/settings.json');
    await writeFile(file, '用户在中断后修改');
    const codexBefore = await readFile(join(root, '.codex/hooks.json'), 'utf8');
    await assert.rejects(manageProjectHooks(root, 'recover'), /用户修改/);
    assert.equal(await readFile(join(root, '.codex/hooks.json'), 'utf8'), codexBefore);
    await access(join(root, '.product-docs/codex-hooks-journal.json'));
    await writeFile(file, originals.get('.claude/settings.json')! + '\n');
    await manageProjectHooks(root, 'recover');
    for (const [path, original] of originals) assert.equal(await readFile(join(root, path), 'utf8'), original);
    for (const host of ['codex', 'claude']) await assert.rejects(access(join(root, `.product-docs/${host}-hooks-journal.json`)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('多平台入口与Hook的中断事务使用同一恢复日志还原，不留下半更新', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-assets-recover-'));
  try {
    await initialize(root, { hosts: ['codex', 'claude'], hooks: true });
    const manifest = JSON.parse(await readFile(join(root, '.product-docs/install-manifest.json'), 'utf8'));
    const paths = [...manifest.files.map((file: { path: string }) => file.path), 'AGENTS.md', 'CLAUDE.md', '.codex/hooks.json', '.claude/settings.json', '.product-docs/codex-hooks.json', '.product-docs/claude-hooks.json', '.product-docs/install-manifest.json'];
    const changes = await Promise.all(paths.map(async path => { const original = await readFile(join(root, path), 'utf8'); return { path, original, intended: original + '\n' }; }));
    await writeFile(join(root, '.product-docs/install-journal.json'), JSON.stringify({ schema_version: '1.0', status: 'prepared', backup: '故障注入事务原稿', changes }));
    for (const change of changes.filter((_, index) => index % 2 === 0)) await writeFile(join(root, change.path), change.intended);
    await assert.rejects(upgrade(root), /未完成安装/);
    await recoverInstallation(root);
    for (const change of changes) assert.equal(await readFile(join(root, change.path), 'utf8'), change.original);
    assert.deepEqual(await registeredPlatforms(root), ['codex', 'claude']);
    await upgrade(root);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('一次更新全部平台及已启用Hook，修复旧资产并保留其他处理器', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-update-all-'));
  try {
    await mkdir(join(root, '.claude'));
    await writeFile(join(root, '.claude/settings.json'), '{"env":{"TEAM":"保留"},"hooks":{"Stop":[{"hooks":[{"type":"command","command":"team-hook"}]}]}}');
    await initialize(root, { hosts: ['codex', 'claude'], hooks: true, artifactSkills: true, cliEntry: resolve('old/index.js') });
    const manifestFile = join(root, '.product-docs/install-manifest.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    for (const name of ['.agents', '.claude']) {
      const path = `${name}/skills/manual-site/SKILL.md`, old = '旧发行的技能内容';
      await writeFile(join(root, path), old);
      manifest.files.find((file: { path: string }) => file.path === path).hash = hash(old);
    }
    await writeFile(manifestFile, JSON.stringify(manifest));
    const result = await upgrade(root, { cliEntry: resolve('new/index.js') });
    assert.deepEqual(result.updated_platforms, ['codex', 'claude']);
    assert.deepEqual(result.hooks_review_required, ['codex', 'claude']);
    for (const path of ['.agents', '.claude']) assert.match(await readFile(join(root, path, 'skills/manual-site/SKILL.md'), 'utf8'), /name: manual-site/);
    for (const name of ['codex', 'claude']) assert.equal(JSON.parse(await readFile(join(root, `.product-docs/${name}-hooks.json`), 'utf8')).cli_entry, resolve('new/index.js'));
    const settings = await readFile(join(root, '.claude/settings.json'), 'utf8');
    assert.match(settings, /team-hook/); assert.match(settings, /保留/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('部分卸载自动解除自己的Hook，保留另一平台；最终卸载保留资料、锁和接管技能', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-remove-selected-'));
  try {
    await initialize(root, { hosts: ['codex', 'claude'], hooks: true, artifactSkills: true });
    const codex = await readFile(join(root, '.codex/hooks.json'), 'utf8');
    await mkdir(join(root, 'docs/product'), { recursive: true });
    await writeFile(join(root, 'docs/product/note.md'), '用户资料');
    await writeFile(join(root, '.claude/skills/manual-site/SKILL.md'), '用户接管');
    const result = await uninstall(root, { hosts: ['claude'] });
    assert.deepEqual(result.registered_platforms, ['codex']);
    assert.equal(await readFile(join(root, '.codex/hooks.json'), 'utf8'), codex);
    await assert.rejects(access(join(root, '.claude/settings.json')));
    assert.equal(await readFile(join(root, '.claude/skills/manual-site/SKILL.md'), 'utf8'), '用户接管');
    await access(join(root, '.product-docs/inputs/README.md'));
    assert.deepEqual(JSON.parse(await readFile(join(root, 'product-docs.config.json'), 'utf8')).hosts, ['codex']);
    await upgrade(root);
    assert.equal(await readFile(join(root, '.claude/skills/manual-site/SKILL.md'), 'utf8'), '用户接管');
    await uninstall(root, { hosts: ['codex'] });
    await assert.rejects(access(join(root, 'product-docs.config.json')));
    await assert.rejects(access(join(root, '.codex/hooks.json')));
    await access(join(root, 'product-docs.lock.json'));
    assert.equal(await readFile(join(root, 'docs/product/note.md'), 'utf8'), '用户资料');
    assert.deepEqual(await registeredPlatforms(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('另一平台的Hook归属冲突时更新与卸载均预检失败，全部资产原样保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-preflight-all-'));
  try {
    await initialize(root, { hosts: ['codex', 'claude'], hooks: true });
    const paths = ['AGENTS.md', 'CLAUDE.md', 'product-docs.config.json', '.product-docs/install-manifest.json', '.codex/hooks.json'];
    const before = await Promise.all(paths.map(path => readFile(join(root, path), 'utf8')));
    const file = join(root, '.claude/settings.json');
    await writeFile(file, (await readFile(file, 'utf8')).replace('"timeout": 5', '"timeout": 8'));
    await assert.rejects(upgrade(root), /用户修改/);
    await assert.rejects(uninstall(root), /用户修改/);
    assert.deepEqual(await Promise.all(paths.map(path => readFile(join(root, path), 'utf8'))), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});
