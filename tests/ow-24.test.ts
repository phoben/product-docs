import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const entry = process.env.OW24_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const example = fileURLToPath(new URL('../examples/generated-cli', import.meta.url));
const sourceId = 'source_740fb0f2-06e1-42b8-b9e7-86400286fd1d';
const featureId = 'feature_8a4c1098-957a-4757-872b-73134e90a742';
const docs = '业务 资料';

function cli(cwd: string, args: string[], exit = 0) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd, encoding: 'utf8' });
  assert.equal(result.status, exit, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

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
});
