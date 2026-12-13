import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { digest } from '../src/schema/knowledge.ts';

const entry = process.env.OW24_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const legacyEntry = process.env.OW25_LEGACY_ENTRY ?? entry;
const example = process.env.OW24_LEGACY_EXAMPLE ?? fileURLToPath(new URL('../examples/generated-cli', import.meta.url));
const sourceId = 'source_740fb0f2-06e1-42b8-b9e7-86400286fd1d';
const featureId = 'feature_8a4c1098-957a-4757-872b-73134e90a742';
const docs = '业务 资料';

function cli(cwd: string, args: string[], exit = 0) {
  return cliWith(entry, cwd, args, exit);
}

function cliWith(binary: string, cwd: string, args: string[], exit = 0) {
  const result = spawnSync(process.execPath, [binary, ...args, '--json'], { cwd, encoding: 'utf8' });
  assert.equal(result.status, exit, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test('KR-18 旧入口对未知知识格式拒绝写入并保留历史字节', async t => {
  const root = await fixture(t);
  assert.equal(cliWith(legacyEntry, root, ['knowledge', 'read', featureId]).schema_version, '1.0');
  const { plan_id } = cli(root, ['migrate', 'plan']);
  assert.equal(cliWith(legacyEntry, root, ['knowledge', 'read', featureId]).schema_version, '1.0');
  const applied = cli(root, ['migrate', 'apply', plan_id, '--legacy-writers', 'paused']);
  assert.equal(cliWith(legacyEntry, root, ['knowledge', 'read', featureId]).schema_version, '2.0');
  const revisions = 'docs/knowledge/revisions';
  const first = await readFile(join(root, revisions, '0000000000000001.json'));
  const current = JSON.parse(first.toString());
  const { digest: _saved, ...previous } = current;
  const unknown = { ...previous, schema_version: '99.0', revision: 2, previous_digest: applied.revision_digest,
    extension: { format: 'fixture' } };
  await put(root, revisions + '/0000000000000002.json', { ...unknown, digest: digest(unknown) });
  await put(root, '.product-docs/inputs/knowledge.json', { ...current, base_digest: applied.revision_digest });
  const before = await fingerprint(root);
  const rejected = cliWith(legacyEntry, root, ['knowledge', 'save'], 1);
  assert.equal(rejected.diagnostics[0].code, 'UNKNOWN_VERSION');
  assert.deepEqual(await fingerprint(root), before);
  if (process.env.OW25_LEGACY_ENTRY) {
    const oldNegotiation = spawnSync(process.execPath, [legacyEntry, 'context', '旧客户端', '--require-evidence-mode', 'strict', '--json'],
      { cwd: root, encoding: 'utf8' });
    assert.ifError(oldNegotiation.error);
    assert.equal(oldNegotiation.status, 1);
    assert.match(oldNegotiation.stdout || oldNegotiation.stderr, /未知参数 --require-evidence-mode/);
  }
});

async function put(root: string, file: string, text: string | object) {
  const location = join(root, file);
  await mkdir(dirname(location), { recursive: true });
  await writeFile(location, typeof text === 'string' ? text : JSON.stringify(text));
}

async function fixture(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), 'ow24-旧项目 '));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, '迁移验收使用的包含空格的长路径 样例项目');
  await cp(example, join(root, docs), { recursive: true });
  await put(root, 'product-docs.config.json', { schema_version: '1.0', docs_dir: docs });
  await put(root, docs + '/provenance/source-identities.json', { schema_version: '1.0', identities: { 'project-source:.': sourceId } });
  return root;
}

async function fingerprint(root: string, prefix = ''): Promise<Array<[string, string]>> {
  const output: Array<[string, string]> = [];
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  for (const item of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = prefix + item.name;
    if (item.isDirectory()) output.push([file + '/', 'directory'], ...await fingerprint(root, file + '/'));
    else output.push([file, createHash('sha256').update(await readFile(join(root, file))).digest('hex')]);
  }
  return output;
}

test('切换前验证写入者、事务、配置冲突和固定输入，拒绝时不修改项目', async t => {
  const root = await fixture(t);
  const { plan_id: planId } = cli(root, ['migrate', 'plan']);
  const pristine = await fingerprint(root);
  assert.equal(cli(root, ['migrate', 'apply', planId], 1).code, 'LEGACY_WRITERS_UNCONFIRMED');
  assert.deepEqual(await fingerprint(root), pristine);
  await put(root, '.product-docs/install.lock/owner.json', { pid: process.pid });
  await put(root, '.product-docs/checkpoint-journal.json', { schema_version: '1.0' });
  await put(root, '.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ command: 'pdocs hook --owner product-docs' }] }] } });
  await put(root, 'ontowick.config.json', { schema_version: '2.0' });
  const changed = await fingerprint(root);
  const apply = ['migrate', 'apply', planId, '--legacy-writers', 'paused'];
  const blocked = cli(root, apply, 1);
  for (const code of ['legacy_writer', 'legacy_hook_writer', 'unfinished_transaction', 'target_conflict', 'original_changed']) {
    assert.ok(blocked.findings.some((item: { code: string }) => item.code === code), code);
  }
  assert.deepEqual(await fingerprint(root), changed);
  for (const file of ['.product-docs/install.lock', '.product-docs/checkpoint-journal.json', '.codex/hooks.json', 'ontowick.config.json']) {
    await rm(join(root, file), { recursive: true });
  }
  await put(root, docs + '/人工说明.md', '# 预检后新增的人工说明');
  const edited = await fingerprint(root);
  assert.deepEqual(cli(root, apply, 1).findings.map((item: { code: string }) => item.code), ['original_changed']);
  assert.deepEqual(await fingerprint(root), edited);
});

test('迁移保留人工稿、旧身份及核验状态，试跑读入口并在重跑时原样返回收据', async t => {
  const root = await fixture(t);
  const readme = docs + '/README.md';
  const edited = (await readFile(join(root, readme), 'utf8')).replace('员工可以通过命令行提交申请', '夜班规则尚待人工确认');
  assert.match(edited, /夜班规则尚待人工确认/);
  await put(root, readme, edited);
  await put(root, docs + '/人工说明.md', '# 业务人员维护的说明');
  await put(root, 'build/product-docs/pdf/历史.pdf', '历史成品原字节');
  const pending = 'run_80000000-0000-4000-8000-000000000001';
  await put(root, docs + '/provenance/hooks/checkpoint.json', { pending_runs: [pending] });
  await put(root, 'product-docs.lock.json', { schema_version: '1.0', capabilities: [], dependencies: [] });
  const source = JSON.parse(await readFile(join(root, docs, 'manifest.json'), 'utf8')).sources;
  const before = await fingerprint(root);
  // 人工改稿须继续复核，预检保留原告警。
  const plan = cli(root, ['migrate', 'plan'], 1);
  assert.deepEqual(plan.findings.map((item: { code: string }) => item.code), ['block_conflict']);
  const args = ['migrate', 'apply', plan.plan_id, '--legacy-writers', 'paused'];
  const receipt = cli(root, args);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.plan_id, plan.plan_id);
  assert.equal(receipt.original_sha256, plan.original.before_sha256);
  const manifest = JSON.parse(await readFile(join(root, receipt.archive), 'utf8'));
  assert.deepEqual(manifest.source_versions, source);
  assert.deepEqual(manifest.pending.runs, [pending]);
  assert.deepEqual(manifest.entities, plan.entities);
  assert.deepEqual(manifest.dependency_lock, plan.dependency_lock);
  assert.deepEqual(manifest.retained, plan.retained);
  assert.ok(manifest.blocks.some((item: any) => item.baseline === 'review' && item.candidate.status === 'needs_review' &&
    item.candidate.valid_time === 'unknown' && item.candidate.verification === 'not_run' && item.historical_evidence_ids.length));
  const after = new Map(await fingerprint(root));
  for (const [file, hash] of before) assert.equal(after.get(file), hash, file);
  const originals = new Map(await fingerprint(join(root, dirname(receipt.archive), 'original')));
  for (const file of plan.original.files) {
    if (file.kind === 'file') assert.equal(originals.get(file.path), file.sha256, file.path);
  }

  assert.equal(cli(root, ['validate']).status, 'completed');
  assert.equal(cli(root, ['knowledge', 'read', featureId]).record.id, featureId);
  assert.equal(cli(root, ['search', featureId]).results[0].record.id, featureId);
  assert.deepEqual(cli(root, ['rules']).results, []);
  assert.deepEqual(cli(root, ['search', featureId, '--purpose', 'delivery']).results, []);
  const preview = await readFile(join(root, receipt.preview), 'utf8');
  assert.match(preview, /暂无已核对并可供读者使用的业务结论/);
  assert.doesNotMatch(preview, /夜班规则|命令行提交申请|business_impact/);
  await put(root, readme, edited + '\n\n迁移后接管');
  const takeover = await fingerprint(root);
  assert.deepEqual(cli(root, ['migrate', 'apply', plan.plan_id]), receipt);
  assert.deepEqual(await fingerprint(root), takeover);

  const fresh = await mkdtemp(join(tmpdir(), 'ow24-独立读取 '));
  t.after(() => rm(fresh, { recursive: true, force: true }));
  await cp(join(root, 'docs'), join(fresh, 'docs'), { recursive: true });
  await cp(join(root, docs), join(fresh, docs), { recursive: true });
  await cp(join(root, 'product-docs.config.json'), join(fresh, 'product-docs.config.json'));
  assert.equal(cli(fresh, ['validate']).status, 'completed');
  assert.equal(cli(fresh, ['search', featureId]).results[0].record.id, featureId);
});

test('实际强退发生在提交前时旧入口仍可读，重跑报告中断并保留现场', async t => {
  const root = await fixture(t);
  // 留足观察窗口，测试通过外部进程停止切换，生产入口无需故障注入参数。
  const history = 'build/product-docs/history';
  await mkdir(join(root, history), { recursive: true });
  await Promise.all(Array.from({ length: 100 }, (_, index) => writeFile(join(root, history, `${index}.pdf`), '旧作品字节')));
  const plan = cli(root, ['migrate', 'plan']);
  const before = await fingerprint(root);
  const args = ['migrate', 'apply', plan.plan_id, '--legacy-writers', 'paused'];
  const child = spawn(process.execPath, [entry, ...args, '--json'], { cwd: root, stdio: 'ignore' });
  const closed = once(child, 'close');
  const journal = join(root, '.product-docs/migrations', plan.plan_id, 'started.json');
  let started: string | undefined;
  try {
    for (let attempt = 0; attempt < 1500 && child.exitCode === null; attempt++) {
      try { started = await readFile(journal, 'utf8'); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await delay(15);
    }
    assert.ok(started, '切换应在提交前写入日志');
    assert.equal(JSON.parse(started).pid, child.pid);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await closed;
  }
  assert.equal(cli(root, ['validate']).status, 'completed');
  assert.equal(cli(root, ['knowledge', 'read', featureId]).schema_version, '1.0');
  const after = await fingerprint(root);
  for (const [file, hash] of before) assert.equal(new Map(after).get(file), hash, file);
  assert.equal(cli(root, args, 1).code, 'MIGRATION_INCOMPLETE');
  assert.deepEqual(await fingerprint(root), after);
  const recovery = cli(root, ['migrate', 'recover', plan.plan_id, '--legacy-writers', 'paused']);
  assert.equal(recovery.action, 'undone');
  assert.equal(recovery.input_sha256, plan.original.before_sha256);
  assert.deepEqual(cli(root, ['migrate', 'recover', plan.plan_id, '--legacy-writers', 'paused']), recovery);
  const receipt = cli(root, args);
  assert.deepEqual(cli(root, args), receipt);
});

test('修订已发布后进程强退，恢复补建索引并返回同一收据；外部改稿时保留现场', async t => {
  const root = await fixture(t);
  const plan = cli(root, ['migrate', 'plan']);
  const relative = 'docs/knowledge/revisions/0000000000000001.json';
  // 在正式修订文件发布后杀掉进程，截断最终清理而保留已写入的文件。
  const probe = [
    "import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';",
    "const original = fs.link; const target = process.argv.at(-1);",
    "fs.link = async (from, to) => { await original(from, to);",
    "if (to.replaceAll('\\\\', '/').endsWith('/' + target) && !to.includes('migrations')) process.kill(process.pid, 'SIGKILL'); };",
    "syncBuiltinESMExports();",
    "process.argv.pop();",
  ].join('\n');
  const apply = ['migrate', 'apply', plan.plan_id, '--legacy-writers', 'paused'];
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(probe),
    entry, ...apply, '--json', relative], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  await readFile(join(root, '.product-docs/migrations/write.lock'));
  const published = await readFile(join(root, relative), 'utf8');
  const recover = ['migrate', 'recover', plan.plan_id, '--legacy-writers', 'paused'];
  const catalog = join(root, docs, 'catalog.json');
  const original = await readFile(catalog, 'utf8');
  await writeFile(catalog, original + '\n');
  const conflict = cli(root, recover, 1);
  assert.equal(conflict.code, 'MIGRATION_EXTERNAL_EDIT');
  assert.equal(conflict.expected_sha256, plan.original.before_sha256);
  assert.notEqual(conflict.actual_sha256, conflict.expected_sha256);
  assert.equal(await readFile(catalog, 'utf8'), original + '\n');
  assert.equal(await readFile(join(root, relative), 'utf8'), published);
  await writeFile(catalog, original);
  const completed = cli(root, recover);
  assert.equal(completed.action, 'finalized');
  assert.equal(completed.revision_digest, JSON.parse(published).digest);
  assert.deepEqual(cli(root, recover), completed);
  assert.deepEqual(cli(root, apply), completed.receipt);
  assert.equal(cli(root, ['search', featureId]).results[0].record.id, featureId);
});

test('同一 Git 来源仍挂载其他工作树时阻止发布，移除工作树后可切换', async t => {
  const root = await fixture(t);
  const sibling = join(dirname(root), '共享来源的旧工作树');
  function git(...args: string[]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  git('init');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', '固定来源');
  git('worktree', 'add', '--detach', sibling, 'HEAD');
  const plan = cli(root, ['migrate', 'plan']);
  const args = ['migrate', 'apply', plan.plan_id, '--legacy-writers', 'paused'];
  const rejected = cli(root, args, 1);
  assert.ok(rejected.findings.some((item: { code: string }) => item.code === 'shared_source_worktrees'));
  await assert.rejects(readFile(join(root, 'docs/knowledge/revisions/0000000000000001.json')), { code: 'ENOENT' });
  git('worktree', 'remove', sibling);
  assert.equal(cli(root, args).status, 'completed');
});

test('回退先保全切换后新增修订，确认双宿主及锁可随知识移交并从零重建查询', async t => {
  const root = await fixture(t);
  const legacyDocs = 'docs/knowledge/' + docs;
  await mkdir(join(root, 'docs/knowledge'), { recursive: true });
  await rename(join(root, docs), join(root, legacyDocs));
  await put(root, 'product-docs.config.json', { schema_version: '1.0', docs_dir: legacyDocs });
  await put(root, 'AGENTS.md', 'Codex 用户规则\n');
  await put(root, 'CLAUDE.md', 'Claude 用户规则\n');
  await put(root, '.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ command: 'echo unrelated-codex' }] }] } });
  await put(root, '.claude/settings.json', { hooks: { Stop: [{ hooks: [{ command: 'echo unrelated-claude' }] }] } });
  await put(root, 'product-docs.lock.json', { schema_version: '1.0', capabilities: [], dependencies: [] });
  const originals = ['AGENTS.md', 'CLAUDE.md', '.codex/hooks.json', '.claude/settings.json', 'product-docs.lock.json'];
  const bytes = await Promise.all(originals.map(file => readFile(join(root, file), 'utf8')));
  const plan = cli(root, ['migrate', 'plan']);
  const receipt = cli(root, ['migrate', 'apply', plan.plan_id, '--legacy-writers', 'paused']);
  const data = JSON.parse(await readFile(join(root, 'docs/knowledge/revisions/0000000000000001.json'), 'utf8'));
  const newId = 'feature_f5dc8097-6596-4a8c-b36f-426491508af2';
  const candidate = { schema_version: '2.0', project_id: data.project_id, base_digest: receipt.revision_digest,
    domains: data.domains, inventory: data.inventory, records: [...data.records,
      { schema_version: '2.0', kind: 'feature', id: newId, name: '切换后新增功能', revision: 1, lifecycle: 'active', domain: 'legacy' }] };
  await put(root, '.product-docs/inputs/knowledge.json', candidate);
  const written = cli(root, ['knowledge', 'save']);
  assert.equal(written.revision, 2);
  const pending = '.product-docs/inputs/task-stock.json';
  const checkpoint = '.product-docs/tasks/stock/context.json';
  const manual = 'docs/knowledge/content/人工稿.md';
  const watch = '.product-docs/source-watch/gap.json';
  const goal = '补查尚未登记的月末盘点条件';
  await put(root, pending, { questions: [{ id: 'stock', text: goal, purpose: 'development' }] });
  const task = cli(root, ['context', goal, '--task-id', 'stock']);
  assert.equal(task.status, 'needs_agent');
  assert.ok(task.pending.some((item: { code: string }) => item.code === 'EVIDENCE_REQUIRED'));
  await put(root, manual, '# 人工补记\r\n\r\n尚待核对。\r\n');
  await put(root, watch, { code: 'TEST_ORIGINAL_WORKTREE' });
  const revisionFiles = ['0000000000000001.json', '0000000000000002.json'];
  const historicalBytes = await Promise.all(revisionFiles.map(file => readFile(join(root, 'docs/knowledge/revisions', file))));
  const pendingBytes = await readFile(join(root, pending));
  const checkpointBytes = await readFile(join(root, checkpoint));
  const manualBytes = await readFile(join(root, manual));
  assert.equal(cli(root, ['knowledge', 'rebuild-index']).index.status, 'ready');
  const rollback = ['migrate', 'rollback', plan.plan_id, '--legacy-writers', 'paused'];
  const probe = [
    "import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';",
    "const original = fs.rename;",
    "fs.rename = async (from, to) => { await original(from, to);",
    "if (to.endsWith('retired-revisions')) process.kill(process.pid, 'SIGKILL'); };",
    "syncBuiltinESMExports();",
  ].join('\n');
  const interrupted = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(probe),
    entry, ...rollback, '--json'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(interrupted.error, undefined);
  assert.notEqual(interrupted.status, 0, interrupted.stderr || interrupted.stdout);
  await readFile(join(root, '.product-docs/dependencies/project-write.lock'));
  assert.equal(cli(root, ['knowledge', 'read', featureId]).schema_version, '1.0');
  const result = cli(root, rollback);
  assert.equal(result.action, 'rolled_back');
  assert.equal(result.revision_digest, written.digest);
  assert.deepEqual(cli(root, rollback), result);
  assert.deepEqual(cli(root, ['migrate', 'recover', plan.plan_id, '--legacy-writers', 'paused']), result);
  assert.deepEqual(await Promise.all(originals.map(file => readFile(join(root, file), 'utf8'))), bytes);
  assert.equal(cli(root, ['knowledge', 'read', featureId]).schema_version, '1.0');
  assert.equal(cli(root, ['search', newId], 1).diagnostics[0].code, 'KNOWLEDGE_NOT_FOUND');
  await put(root, '.product-docs/inputs/knowledge.json', { ...candidate, base_digest: null });
  assert.ok(cli(root, ['knowledge', 'save'], 1).diagnostics.some((item: { code: string }) => item.code === 'MIGRATION_WRITE_PAUSED'));
  const fresh = join(dirname(root), '干净的接手目录');
  await cp(join(root, result.handoff), fresh, { recursive: true });
  assert.deepEqual(await readFile(join(fresh, pending)), pendingBytes);
  assert.deepEqual(await readFile(join(fresh, checkpoint)), checkpointBytes);
  assert.deepEqual(await readFile(join(fresh, manual)), manualBytes);
  assert.deepEqual(JSON.parse(await readFile(join(root, watch), 'utf8')), { code: 'TEST_ORIGINAL_WORKTREE' });
  await assert.rejects(readFile(join(fresh, watch)), { code: 'ENOENT' });
  assert.deepEqual(await Promise.all(revisionFiles.map(file => readFile(join(fresh, 'docs/knowledge/revisions', file)))), historicalBytes);
  await assert.rejects(readFile(join(fresh, '.product-docs/cache/knowledge.sqlite')), { code: 'ENOENT' });
  assert.equal(cli(fresh, ['knowledge', 'rebuild-index']).index.status, 'ready');
  assert.deepEqual(await Promise.all(originals.map(file => readFile(join(fresh, file), 'utf8'))), bytes);
  assert.equal(cli(fresh, ['validate']).status, 'completed');
  assert.equal(cli(fresh, ['search', newId]).results[0].record.id, newId);
});

test('旧客户端重新初始化两个宿主时，新知识保持不变且迁移恢复报告旧资产变化', async t => {
  const root = await fixture(t);
  await put(root, 'AGENTS.md', 'Codex 本地规则\n');
  await put(root, 'CLAUDE.md', 'Claude 本地规则\n');
  await put(root, '.product-docs/inputs/init.json', { hosts: ['codex', 'claude'], hooks: true });
  const plan = cli(root, ['migrate', 'plan']);
  const receipt = cli(root, ['migrate', 'apply', plan.plan_id, '--legacy-writers', 'paused']);
  const location = join(root, 'docs/knowledge/revisions/0000000000000001.json');
  const prior = await readFile(location, 'utf8');
  const reinitialize = () => spawnSync(process.execPath, [legacyEntry, 'init', '--yes', '--json'], { cwd: root, encoding: 'utf8' });
  const refused = reinitialize();
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  assert.match(refused.stdout + refused.stderr, /配置已有用户内容/);
  const config = join(root, 'product-docs.config.json');
  await writeFile(join(root, '操作方保留的旧配置.json'), await readFile(config));
  await rm(config);
  const old = reinitialize();
  assert.equal(old.status, 0, old.stderr || old.stdout);
  const result = JSON.parse(old.stdout);
  assert.deepEqual(result.registered_platforms, ['codex', 'claude']);
  for (const [host, config] of [['codex', '.codex/hooks.json'], ['claude', '.claude/settings.json']]) {
    const owned = JSON.parse(await readFile(join(root, '.product-docs', host + '-hooks.json'), 'utf8')).owned;
    const registered = JSON.parse(await readFile(join(root, config), 'utf8')).hooks;
    assert.ok(Object.keys(owned).length > 0);
    for (const [event, callback] of Object.entries(owned)) {
      assert.deepEqual(registered[event].flatMap((group: { hooks: unknown[] }) => group.hooks), [callback]);
    }
  }
  assert.match(await readFile(join(root, 'AGENTS.md'), 'utf8'), /^Codex 本地规则/m);
  assert.match(await readFile(join(root, 'CLAUDE.md'), 'utf8'), /^Claude 本地规则/m);
  assert.equal(await readFile(location, 'utf8'), prior);
  assert.equal(cli(root, ['search', featureId]).results[0].record.id, featureId);
  const recovery = cli(root, ['migrate', 'recover', plan.plan_id, '--legacy-writers', 'paused'], 1);
  assert.equal(recovery.code, 'MIGRATION_EXTERNAL_EDIT');
  assert.equal(recovery.expected_sha256, receipt.original_sha256);
});
