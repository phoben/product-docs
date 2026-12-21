import { seedLegacySkills } from './helpers/legacy-skills.ts';
import { windowsShortPath } from './helpers/short-path.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { initialize } from '../src/core/install.ts';

const entry = process.env.OW08_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const example = fileURLToPath(new URL('../examples/generated-cli', import.meta.url));
const docs = '业务 资料';
const localId = 'source_740fb0f2-06e1-42b8-b9e7-86400286fd1d';
const gitId = 'source_f9ca754c-0dcc-4033-9ed1-12de4f9489b8';
const remoteId = 'source_134accb5-b2e0-40c5-abdd-54d99ab15f4a';
const origin = 'https://github.com/example/public-demo.git';
const featureId = 'feature_8a4c1098-957a-4757-872b-73134e90a742';
const evidenceId = 'evidence_de101f0c-87fc-4eff-9439-eb6e34c43540';
const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex');

async function fixture(t: import('node:test').TestContext, parent: string) {
  const root = await mkdtemp(join(tmpdir(), parent));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, '旧 项目');
  await initialize(project, { docsDir: docs, sources: ['本地 来源', '共同 仓库'], hosts: ['codex', 'claude'] });
  await seedLegacySkills(project, {
    '.agents/skills/manual-generate/SKILL.md': '旧 Codex 资料技能',
    '.claude/skills/manual-generate/SKILL.md': '旧 Claude 资料技能',
    '.claude/skills/manual-site/SKILL.md': '旧 Claude 网页技能',
  });
  await cp(example, join(project, docs), { recursive: true });
  return { root, project };
}

async function put(root: string, file: string, content: string | object) {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

async function fingerprint(root: string, prefix = ''): Promise<Array<[string, string]>> {
  const output: Array<[string, string]> = [];
  for (const item of (await readdir(join(root, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = prefix + item.name;
    if (item.isDirectory()) output.push([file + '/', 'directory'], ...await fingerprint(root, file + '/'));
    else output.push([file, hash(await readFile(join(root, file)))]);
  }
  return output;
}

function plan(cwd: string, expectedExit = 0) {
  const result = spawnSync(process.execPath, [entry, 'migrate', 'plan', '--json'], { cwd, encoding: 'utf8' });
  assert.equal(result.status, expectedExit, result.stderr || JSON.stringify(JSON.parse(result.stdout).findings));
  return JSON.parse(result.stdout);
}

test('移动含中文路径的 1.0 项目后仍可预览多来源、原编号和需要复核的候选，源文件字节不变', async t => {
  const { root, project } = await fixture(t, 'ow08-preview-');
  await mkdir(join(project, '本地 来源'));
  await mkdir(join(project, '共同 仓库'));
  execFileSync('git', ['init', '-q', '共同 仓库'], { cwd: project });
  await put(project, '共同 仓库/.git/.product-docs/source-identities.json', { schema_version: '1.0', scopes: { '.': gitId } });
  await put(project, docs + '/provenance/source-identities.json', { schema_version: '1.0', identities: {
    'project-source:本地 来源': localId, ['local:' + join(project, '本地 来源')]: localId, ['remote:' + origin]: remoteId,
  } });
  await put(project, docs + '/人工稿.md', '# 手工维护\n');
  await put(project, docs + '/media/素材.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await put(project, 'build/product-docs/pdf/历史.pdf', '旧作品字节');
  const siteLock = await readFile(new URL('../third-party/locks/site.txt', import.meta.url), 'utf8');
  const pinHash = hash(Buffer.from(siteLock));
  await put(project, 'product-docs.lock.json', { schema_version: '1.0', capabilities: ['site'], dependencies: [], runtime_locks: {
    site: { version: '1.6.1', source: 'https://pypi.org/simple', lock_text: siteLock, sha256: pinHash },
  } });
  const original = plan(project);
  const moved = join(root, '移动 后的项目');
  await rename(project, moved);
  const before = await fingerprint(moved);
  const preview = plan(moved);
  assert.equal(preview.status, 'completed');
  assert.equal(preview.docs_dir, docs);
  assert.match(preview.plan_id, /^migration_[0-9a-f]{64}$/);
  assert.equal(preview.plan_id, original.plan_id);
  assert.equal(preview.original.before_sha256, preview.original.after_sha256);
  assert.deepEqual(preview.sources.map(({ key, old_id, new_id }: { key: string; old_id: string; new_id: string }) => [key, old_id, new_id]), [
    ['project-source:本地 来源', localId, localId],
    ['project-source:共同 仓库', gitId, gitId],
    ['remote:' + origin, remoteId, remoteId],
  ]);
  assert.ok(preview.entities.some((item: { old_id: string; new_id: string }) => item.old_id === featureId && item.new_id === featureId));
  assert.ok(preview.entities.some((item: { old_id: string }) => item.old_id === evidenceId));
  const block = preview.blocks.find((item: { old_block_id: string }) => item.old_block_id === 'feature_intro');
  assert.equal(block.baseline, 'present');
  assert.deepEqual(block.historical_evidence_ids, [evidenceId]);
  assert.equal(block.candidate.verification, 'not_run');
  assert.equal(block.candidate.valid_time, 'unknown');
  for (const name of [docs + '/人工稿.md', docs + '/media/素材.svg', 'build/product-docs/pdf/历史.pdf', 'product-docs.lock.json',
    '.agents/skills/manual-generate/SKILL.md', '.claude/skills/manual-generate/SKILL.md']) {
    assert.ok(preview.original.files.some((file: { path: string; sha256: string }) => file.path === name && file.sha256 === new Map(before).get(name)), name);
  }
  assert.ok(preview.space.required_bytes >= preview.space.backup_bytes);
  assert.equal(preview.rollback.required, true);
  assert.deepEqual(preview.dependency_lock.runtime_locks, [{ capability: 'site', version: '1.6.1', sha256: pinHash }]);
  assert.deepEqual(await fingerprint(moved), before);
});

test('风险预览保留用户接管和冲突现场，显示待办、旧写者与缺失基线', async t => {
  const { project } = await fixture(t, 'ow08-risks-');
  const skill = '.claude/skills/manual-site/SKILL.md';
  const readme = docs + '/README.md';
  const baseline = docs + '/provenance/baselines/524541444d452e6d64.baseline';
  const checkpoint = docs + '/provenance/hooks/checkpoint.json';
  const eventState = docs + '/provenance/events/state.json';
  const oldLock = '.product-docs/install.lock/owner.json';
  const pendingId = 'run_80000000-0000-4000-8000-000000000001';
  const reminderId = 'reminder_80000000-0000-4000-8000-000000000002';
  const journal = '.product-docs/checkpoint-journal.json';
  await mkdir(join(project, '本地 来源'));
  await mkdir(join(project, '共同 仓库'));
  await put(project, skill, '用户接管后留下的技能内容');
  await put(project, readme, (await readFile(join(project, readme), 'utf8')).replace('员工可以通过命令行提交申请', '仅在白班可以提交申请'));
  await put(project, baseline, (await readFile(join(project, baseline), 'utf8')).replace(/<!-- product-docs:begin submit_result -->[\s\S]+?<!-- product-docs:end submit_result -->/, ''));
  const localDirectory = join(project, '本地 来源');
  const legacyPath = await windowsShortPath(localDirectory) ?? localDirectory;
  await put(project, docs + '/provenance/source-identities.json', { schema_version: '1.0', identities: {
    'project-source:本地 来源': localId, ['local:' + legacyPath]: gitId,
  } });
  await put(project, docs + '/未来.json', { schema_version: '9.0', kind: 'feature', note: '只留在原件中的内容' });
  await put(project, 'ontowick.config.json', { schema_version: '2.0' });
  await put(project, oldLock, { pid: process.pid });
  await put(project, journal, { schema_version: '1.0', run_id: pendingId });
  await put(project, '.claude/settings.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'pdocs hook --owner product-docs' }] }] } });
  await put(project, checkpoint, { pending_runs: [pendingId], suggestion: { business_impact: '待复核' } });
  await put(project, eventState, { schema_version: '1.0', reminders: [{ id: reminderId, status: 'pending' }], checkpoints: {}, shown: {} });
  const before = await fingerprint(project);
  const preview = plan(project, 1);
  assert.equal(preview.status, 'blocked');
  for (const [code, path] of [
    ['user_takeover', skill], ['block_conflict', readme + '#feature_intro'], ['missing_baseline', readme + '#submit_result'],
    ['unknown_format', docs + '/未来.json'], ['target_conflict', 'ontowick.config.json'], ['legacy_writer', '.product-docs/install.lock'],
    ['legacy_hook_writer', '.claude/settings.json'], ['unfinished_transaction', journal], ['source_identity_conflict', 'project-source:本地 来源'],
  ]) assert.ok(preview.findings.some((item: { code: string; path: string }) => item.code === code && item.path === path), code + ' ' + path);
  assert.deepEqual(preview.pending.runs, [pendingId]);
  assert.deepEqual(preview.pending.reminders, [reminderId]);
  assert.deepEqual(preview.pending.checkpoint, { path: checkpoint, has_suggestion: true });
  assert.equal(preview.sources[0].new_id, null);
  assert.equal(preview.original.before_sha256, preview.original.after_sha256);
  assert.doesNotMatch(JSON.stringify(preview), /只留在原件中的内容|用户接管后留下的技能内容/);
  assert.deepEqual(await fingerprint(project), before);
  const invalid = spawnSync(process.execPath, [entry, 'migrate', 'plan', '..', '--json'], { cwd: project, encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /只读取当前项目/);
  assert.deepEqual(await fingerprint(project), before);
});

test('资料放在根目录时，从外部 Git 工作树识别共同编号并保持两边原件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ow08-linked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, '项目 根目录');
  const repository = join(root, '公共 仓库');
  execFileSync('git', ['init', '-q', repository]);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid',
    'commit', '--allow-empty', '--no-gpg-sign', '-qm', '旧版'], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  execFileSync('git', ['-C', repository, 'worktree', 'add', '-q', '--detach', join(root, '外部 工作树')]);
  await initialize(project, { docsDir: '.', sources: ['../外部 工作树'] });
  await cp(example, project, { recursive: true });
  await put(project, '应用配置.json', { unrelated: true });
  await put(repository, '.git/.product-docs/source-identities.json', { schema_version: '1.0', scopes: { '.': localId } });
  const before = await fingerprint(root);
  const preview = plan(project);
  assert.equal(preview.docs_dir, '.');
  assert.equal(preview.sources[0].new_id, localId);
  assert.ok(preview.sources[0].evidence.some((item: { record: string }) => item.record === 'git_common_registry'));
  assert.ok(preview.original.files.some((file: { path: string }) => file.path === 'git-common/1/source-identities.json'));
  assert.ok(preview.retained.documents.includes('README.md'));
  assert.ok(!preview.retained.documents.includes('应用配置.json'));
  assert.deepEqual(await fingerprint(root), before);
});
