import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const legacyCommit = '64c494e30238b95a2bca0220a2f51464ac4c8279';
const knowledgeLegacyCommit = 'aac847f8c7ca0c08597dec216cb32f78e9f47b84';
const legacyFeature = 'feature_8a4c1098-957a-4757-872b-73134e90a742';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const absent = path => assert.rejects(access(path), { code: 'ENOENT' });

async function installHistoricalPackage({ repository, output, npm, run, commit }) {
  const source = join(output, 'legacy-source');
  const consumer = join(output, '旧程序 安装目录');
  await mkdir(output, { recursive: true });
  await mkdir(consumer);
  await run('git', ['clone', '--local', '--shared', '--no-checkout', '--', repository, source], output);
  await run('git', ['-c', 'advice.detachedHead=false', 'checkout', '--detach', commit], source);
  const runNpm = (args, cwd) => run(process.execPath, [npm, ...args], cwd);
  await runNpm(['ci', '--ignore-scripts', '--no-fund'], source);
  await runNpm(['run', 'build'], source);
  const packed = (await runNpm(['pack', '--ignore-scripts', '--pack-destination', output], source)).stdout.trim();
  assert.equal(packed, basename(packed));
  const archive = join(output, packed);
  // 两个历史版本使用同一包名和版本号，旧包须放在不同目录以便独立核验。
  await writeFile(join(consumer, 'package.json'), '{"name":"legacy-validation","private":true}\n');
  await runNpm(['install', '--omit=dev', '--ignore-scripts', '--no-fund', archive], consumer);
  const installed = join(consumer, 'node_modules/product-docs-workspace');
  const lock = await readFile(join(consumer, 'package-lock.json'));
  return { installed, entry: join(installed, 'dist/index.js'), receipt: {
    source_commit: commit, archive_sha256: sha(await readFile(archive)), installed_lock_sha256: sha(lock),
  } };
}

async function assertHandoff(bundle, receiver, installedCommand) {
  const expected = await readJson(join(bundle, 'transfer-receipt.json'));
  await cp(join(bundle, 'project'), receiver, { recursive: true, errorOnExist: true, force: false });
  await absent(join(receiver, 'node_modules'));
  await absent(join(receiver, '.product-docs/cache'));
  for (const [file, digest] of Object.entries(expected.files)) {
    assert.equal(sha(await readFile(join(receiver, file))), digest, file);
  }
  const query = await installedCommand('ontowick', ['search', legacyFeature, '--json'], receiver);
  assert.equal(JSON.parse(query.stdout).results[0].record.id, legacyFeature);
  const legacy = await installedCommand('pdocs', ['validate', '--json'], receiver);
  assert.equal(JSON.parse(legacy.stdout).status, 'completed');
  const index = await installedCommand('ontowick', ['knowledge', 'rebuild-index', '--json'], receiver);
  assert.equal(JSON.parse(index.stdout).index.status, 'ready');
  const pending = await readJson(join(receiver, 'docs/product/provenance/hooks/checkpoint.json'));
  assert.deepEqual(pending.pending_runs, expected.pending);
  return { from: expected.platform, to: process.platform, transfer_receipt_sha256: sha(await readFile(join(bundle, 'transfer-receipt.json'))),
    knowledge_sha256: expected.files['docs/knowledge/revisions/0000000000000001.json'], rebuilt_index: 'ready',
    pending_ids_preserved: pending.pending_runs.length };
}

async function upgradeLegacyProject({ output, legacy, run, installedCommand }) {
  const project = join(output, '旧资料 迁移项目');
  const docs = 'docs/product';
  const pendingId = 'run_80000000-0000-4000-8000-000000000001';
  const checkpointFile = docs + '/provenance/hooks/checkpoint.json';
  const lockFile = 'product-docs.lock.json';
  const revisionFile = 'docs/knowledge/revisions/0000000000000001.json';
  const rules = { 'AGENTS.md': '# 既有 Codex 团队规则\n', 'CLAUDE.md': '# 既有 Claude 团队规则\n' };
  await cp(join(legacy.installed, 'examples/generated-cli'), join(project, docs), { recursive: true });
  await run('git', ['init', '--quiet'], project);
  for (const [file, content] of Object.entries(rules)) await writeFile(join(project, file), content);
  await mkdir(join(project, '.product-docs/inputs'), { recursive: true });
  await writeFile(join(project, '.product-docs/inputs/init.json'), '{"hosts":["codex","claude"],"hooks":false}\n');
  const old = async args => JSON.parse((await run(process.execPath, [legacy.entry, ...args, '--json'], project)).stdout);
  const candidate = async (name, args) => JSON.parse((await installedCommand(name, [...args, '--json'], project)).stdout);
  assert.deepEqual((await old(['init', '--yes'])).registered_platforms, ['codex', 'claude']);
  assert.equal((await old(['validate'])).status, 'completed');
  await mkdir(join(project, dirname(checkpointFile)), { recursive: true });
  await writeFile(join(project, checkpointFile), JSON.stringify({ pending_runs: [pendingId] }) + '\n');
  const [{ source_id }] = (await readJson(join(project, docs, 'manifest.json'))).sources;
  await writeFile(join(project, docs, 'provenance/source-identities.json'),
    JSON.stringify({ schema_version: '1.0', identities: { 'project-source:.': source_id } }) + '\n');
  const manualFile = docs + '/人工交接.md';
  await writeFile(join(project, manualFile), '# 待复核事项\n夜班申请仍由业务负责人确认。\n');
  const oldLock = await readFile(join(project, lockFile));
  const plan = await candidate('pdocs', ['migrate', 'plan']);
  const apply = ['migrate', 'apply', plan.plan_id, '--legacy-writers', 'paused'];
  const receipt = await candidate('ontowick', apply);
  const archive = await readJson(join(project, receipt.archive));
  assert.deepEqual(archive.pending.runs, [pendingId]);
  assert.equal(receipt.original_sha256, plan.original.before_sha256);
  assert.deepEqual(await candidate('pdocs', apply), receipt);
  assert.equal((await candidate('ontowick', ['search', legacyFeature])).results[0].record.id, legacyFeature);
  assert.equal((await old(['validate'])).status, 'completed');
  await candidate('ontowick', ['upgrade']);
  assert.deepEqual(await readFile(join(project, lockFile)), oldLock);

  const bundle = join(output, 'handoff');
  const portableFiles = ['product-docs.config.json', lockFile, manualFile, checkpointFile, revisionFile, ...Object.keys(rules)];
  for (const path of [docs, 'docs/knowledge/revisions', ...portableFiles.filter(file => !file.includes('/'))]) {
    await cp(join(project, path), join(bundle, 'project', path), { recursive: true });
  }
  const files = Object.fromEntries(await Promise.all(portableFiles.map(async file =>
    [file, sha(await readFile(join(bundle, 'project', file)))])));
  await writeFile(join(bundle, 'transfer-receipt.json'), JSON.stringify({ platform: process.platform, files, pending: [pendingId] }, null, 2) + '\n');
  const localHandoff = await assertHandoff(bundle, join(output, '交接 干净副本'), installedCommand);

  const taken = '.claude/skills/manual-update/SKILL.md';
  const original = await readFile(join(project, taken), 'utf8');
  const takeover = original + '\n人工接管，保留本项目的培训约定。\n';
  await writeFile(join(project, taken), takeover);
  await assert.rejects(candidate('ontowick', ['upgrade']), error => {
    assert.equal(error.code, 1);
    assert.match(error.stdout + error.stderr, /停止覆盖/);
    return true;
  });
  await writeFile(join(project, '.product-docs/inputs/uninstall.json'), '{"hosts":["claude"]}\n');
  assert.deepEqual((await candidate('pdocs', ['uninstall', '--yes'])).registered_platforms, ['codex']);
  assert.equal(await readFile(join(project, taken), 'utf8'), takeover);
  assert.equal((await readFile(join(project, 'CLAUDE.md'), 'utf8')).trimEnd(), rules['CLAUDE.md'].trimEnd());
  assert.match(await readFile(join(project, 'AGENTS.md'), 'utf8'), /既有 Codex 团队规则/);
  assert.deepEqual(await readFile(join(project, lockFile)), oldLock);
  assert.equal(sha(await readFile(join(project, revisionFile))), files[revisionFile]);
  return { migration: { input_sha256: receipt.original_sha256, knowledge_sha256: receipt.revision_digest,
    legacy_valid_before_and_after: true, both_aliases_same_receipt: true, pending_legacy_runs: archive.pending.runs.length },
  selective_uninstall: { remaining_platforms: ['codex'], user_takeover_preserved: true, upgrade_rejected_user_edit: true,
    original_host_rules_and_project_lock_preserved: true }, local_handoff: localHandoff };
}

export async function validateCoreScenarios(options) {
  const { repository, output, npm, cli, run, installedCommand } = options;
  const legacy = await installHistoricalPackage({ repository, output: join(output, 'historical'), npm, run, commit: legacyCommit });
  const scenarios = await upgradeLegacyProject({ output, legacy, run, installedCommand });
  // 早期迁移样例没有 knowledge 命令。写入保护须由已有该命令的旧客户端验证。
  const knowledgeLegacy = await installHistoricalPackage({
    repository, output: join(output, 'historical-knowledge'), npm, run, commit: knowledgeLegacyCommit,
  });
  const suites = {
    'ow-17': 'OW17_ENTRY', 'ow-19': 'OW19_ENTRY', 'ow-20': 'OW20_ENTRY', 'ow-22': 'OW22_CORE_ENTRY',
    'ow-23': 'OW23_ENTRY', 'ow-24': 'OW24_ENTRY', 'ow-27': 'OW27_ENTRY', 'ow-28': 'OW28_ENTRY', 'ow-32': 'OW32_ENTRY',
  };
  const env = { ...process.env, ...Object.fromEntries(Object.values(suites).map(name => [name, cli])),
    OW25_LEGACY_ENTRY: knowledgeLegacy.entry, OW24_LEGACY_EXAMPLE: join(legacy.installed, 'examples/generated-cli') };
  const args = ['--test', '--test-concurrency=1', '--test-reporter=tap', ...Object.keys(suites).map(name => 'tests/' + name + '.test.ts')];
  const result = spawnSync(process.execPath, args, { cwd: repository, env, encoding: 'utf8', timeout: 480000, maxBuffer: 8 * 1024 * 1024 });
  await writeFile(join(output, 'core-suite.tap'), result.stdout ?? '');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^# skipped 0$/m);
  const tests = Number(result.stdout.match(/^# tests (\d+)$/m)?.[1]);
  assert.ok(tests > 0);
  const cross = process.env.OW43_HANDOFF_FROM;
  return { historical_package: legacy.receipt, historical_knowledge_package: knowledgeLegacy.receipt, ...scenarios,
    cross_platform_handoff: cross ? await assertHandoff(cross, join(output, '跨平台 交接'), installedCommand) : 'pending',
    executable_suites: { suites: Object.keys(suites), tests, failures: 0, skipped: 0, tap_sha256: sha(result.stdout) } };
}
