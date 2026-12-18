import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createRun } from '../src/core/runs.ts';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const execute = promisify(execFile);
const dist = process.env.KU02_DIST;
const cliEntry = dist ? resolve(dist, 'index.js') : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const clueEntry = dist ? pathToFileURL(resolve(dist, 'core/knowledge/change-clues.js'))
  : new URL('../src/core/knowledge/change-clues.ts', import.meta.url);
function cluesModule(): Promise<typeof import('../src/core/knowledge/change-clues.ts')> {
  return import(clueEntry.href);
}
async function cli(root: string, ...args: string[]) {
  const { stdout } = await execute(process.execPath, [cliEntry, ...args, '--json'], { cwd: root, timeout: 15000 });
  return JSON.parse(stdout);
}
async function git(root: string, ...args: string[]) {
  return (await execute('git', ['-C', root, '-c', 'user.name=KU-02', '-c', 'user.email=fixture@example.invalid', ...args],
    { timeout: 12000 })).stdout.trim();
}

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), '知识线索-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

const report = {
  project_id: 'warehouse', task_id: 'receiving-update', scopes: ['A 仓收货'],
  source_id: 'warehouse-source', source_version: 'rule-v2',
  location: { path: 'receiving/guard.ts', line: 12, symbol: 'validateReceipt' },
  rule_id: 'receiving-limit', test_evidence: ['tests/receiving.test.ts#超收被拒绝'],
} as const;

test('同一规则同一版本重复登记十次只有一项，后续测试索引可补入', async t => {
  const root = await workspace(t);
  const { recordKnowledgeClue, listKnowledgeClues } = await cluesModule();
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    recordKnowledgeClue(root, { ...report, test_evidence: i === 9 ? ['case-retry'] : report.test_evidence }, 'allow')));
  const [saved, ...duplicates] = await listKnowledgeClues(root, report.project_id);
  assert.equal(duplicates.length, 0);
  assert.equal(saved.status, 'pending');
  assert.equal(saved.project_id, report.project_id);
  assert.match(saved.worktree_id, /^[a-f0-9]{64}$/);
  assert.deepEqual(saved.task_ids, [report.task_id]);
  assert.deepEqual(saved.scopes, [...report.scopes]);
  assert.equal(saved.source_version, report.source_version);
  assert.deepEqual(saved.locations, [report.location]);
  assert.deepEqual(saved.test_evidence, ['case-retry', ...report.test_evidence]);
  assert.ok(results.every(result => result.status === 'recorded' && result.clue.id === saved.id));
});

test('禁止持久化时只报告本轮缺口，不创建项目登记目录', async t => {
  const root = await workspace(t);
  const { recordKnowledgeClue, listKnowledgeClues } = await cluesModule();
  const result = await recordKnowledgeClue(root, report, 'deny');
  assert.equal(result.status, 'report_only');
  assert.equal(result.code, 'CLUE_PERSISTENCE_NOT_ALLOWED');
  assert.equal(result.clue.source_version, report.source_version);
  assert.deepEqual(await listKnowledgeClues(root, report.project_id), []);
  assert.deepEqual(await readdir(root), []);
});

test('网络和非 Git 子进程受限时仍能对账并登记线索', async t => {
  const root = await workspace(t);
  const run = await createRun(root, '.');
  await writeFile(join(root, 'exception.ts'), 'export const deny = true;');
  const guard = join(root, '.product-docs/no-model.mjs');
  await writeFile(guard, `
    import child from 'node:child_process';
    import net from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    const forbidden = () => { throw new Error('知识线索调用了网络或外部程序'); };
    globalThis.fetch = forbidden;
    net.Socket.prototype.connect = forbidden;
    const { execFile } = child;
    const execute = promisify(execFile);
    child.execFile = (file, ...args) => file === 'git' ? execFile(file, ...args) : forbidden();
    child.execFile[promisify.custom] = (file, ...args) => file === 'git' ? execute(file, ...args) : forbidden();
    child.exec = child.spawn = child.fork = child.execSync = child.execFileSync = child.spawnSync = forbidden;
    syncBuiltinESMExports();
  `);
  const { stdout } = await execute(process.execPath, ['--import', pathToFileURL(guard).href, '--input-type=module',
    '--eval', `const { reconcileKnowledgeClues } = await import(process.argv[1]);
      console.log(JSON.stringify(await reconcileKnowledgeClues(process.cwd(), JSON.parse(process.argv[2]), 'allow')));`,
    clueEntry.href, JSON.stringify({ ...report, run_id: run.run_id })], { cwd: root, timeout: 15000 });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'recorded');
  assert.deepEqual(result.clues.map((clue: { locations: { path: string }[] }) => clue.locations[0].path), ['exception.ts']);
});

test('无监听时对账发现新入口，忽略生成物及逐版本确认的整理', async t => {
  const root = await workspace(t);
  const { reconcileKnowledgeClues, listKnowledgeClues } = await cluesModule();
  await writeFile(join(root, 'format.md'), '旧格式');
  const baseline = await createRun(root, '.');
  const input = { ...report, run_id: baseline.run_id };
  await mkdir(join(root, 'docs/knowledge/content'), { recursive: true });
  await writeFile(join(root, 'docs/knowledge/content/generated.md'), '工具写入的资料');
  const generated = await reconcileKnowledgeClues(root, input, 'allow');
  assert.deepEqual(generated.clues, []);
  await writeFile(join(root, 'format.md'), '新格式');
  for (let i = 0; i < 10; i++) await writeFile(join(root, 'new-entry.ts'), 'export const rejectsUnapproved = true;');
  const preview = await reconcileKnowledgeClues(root, input, 'deny');
  assert.deepEqual(preview.clues.map(clue => clue.locations[0].path).sort(), ['format.md', 'new-entry.ts']);
  assert.deepEqual(await listKnowledgeClues(root, report.project_id), []);
  const formatted = preview.clues.find(clue => clue.locations[0].path === 'format.md')!;
  const decisions = { ...input, no_business_impact: [{
    source_id: formatted.source_id, source_version: formatted.source_version, path: 'format.md',
  }] };
  const found = await reconcileKnowledgeClues(root, decisions, 'allow');
  assert.equal(found.status, 'recorded');
  assert.equal(found.clues.length, 1);
  assert.equal(found.clues[0].action, 'discover');
  assert.deepEqual(found.clues[0].scopes, [...report.scopes]);
  assert.deepEqual(found.clues[0].locations, [{ path: 'new-entry.ts' }]);
  assert.deepEqual(await reconcileKnowledgeClues(root, decisions, 'allow'), found);
  assert.deepEqual(await listKnowledgeClues(root, report.project_id), found.clues);
  await writeFile(join(root, 'format.md'), '改变拒绝条件');
  const next = await reconcileKnowledgeClues(root, decisions, 'allow');
  assert.ok(next.clues.some(clue => clue.locations[0].path === 'format.md'));
  assert.ok(next.clues.every(clue => clue.source_version !== found.clues[0].source_version));
});

test('已有规则的来源变更仅将有证据关系的旧结论和范围列为待复核', async t => {
  const root = await workspace(t);
  const { reconcileKnowledgeClues, recordKnowledgeClue, listKnowledgeClues } = await cluesModule();
  const [action, evidence, claim] = warehouse.records;
  const active = { from: '2026-01-01T00:00:00Z', to: null };
  const feature = (last: string) => ({ schema_version: '2.0', kind: 'feature',
    id: 'feature_00000000-0000-4000-8000-00000000000' + last, name: '收货 ' + last,
    domain: 'wms', revision: 1, lifecycle: 'active' });
  const [a, b] = ['1', '2'].map(feature);
  const pin = ({ id, revision }: { id: string; revision: number }) => ({ id, revision });
  await writeFile(join(root, 'agreement.md'), await readFile(new URL('../fixtures/ow-03/agreement.md', import.meta.url)));
  const run = await createRun(root, '.');
  const sources = run.task.source_versions;
  const scopes = ['A 仓收货', 'B 仓收货'];
  const project = { ...warehouse, submission_id: 'fixture', records: [action, claim, a, b,
    { ...evidence, source_id: run.source.source_id, source_version: run.source.snapshot_id }],
    dependencies: [...[a, b].map((owner, i) => ({ owner: pin(owner), kind: 'collection', object_kind: 'claim',
      scope_id: scopes[i], sources, conditions: { warehouse: 'A' }, results: [], reason: '收货范围', valid_time: active })),
      { owner: pin(a), kind: 'direct', target: pin(claim), reason: 'A 仓引用该上限', valid_time: active }],
    scopes: scopes.map(id => ({ id, inventory_revision: '固定盘点', sources, completeness: 'complete', pending: [] })),
  };
  await mkdir(join(root, '.product-docs/inputs'), { recursive: true });
  await writeFile(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(project));
  assert.equal((await cli(root, 'knowledge', 'submit')).status, 'prepared');
  assert.equal((await cli(root, 'knowledge', 'publish', 'fixture')).status, 'completed');
  await writeFile(join(root, 'agreement.md'), '新的 A 仓超收上限');
  const input = { ...report, project_id: warehouse.project_id, run_id: run.run_id, scopes };
  const result = await reconcileKnowledgeClues(root, input, 'allow');
  assert.equal(result.status, 'recorded');
  assert.equal(result.clues.length, 1);
  const [clue] = result.clues;
  assert.equal(clue.action, 'review');
  assert.deepEqual(clue.affected_records, [claim.id, a.id]);
  assert.deepEqual(clue.scopes, [scopes[0]]);
  assert.deepEqual((await reconcileKnowledgeClues(root, { ...input, scopes: [scopes[1]] }, 'allow')).clues, []);
  const agent = await recordKnowledgeClue(root, { ...input, scopes: [scopes[0]], source_id: clue.source_id,
    source_version: clue.source_version, rule_id: claim.id, location: { path: 'agreement.md', line: 1 },
    test_evidence: ['case-a-only'] }, 'allow');
  assert.equal(agent.clue.id, clue.id);
  assert.equal((await listKnowledgeClues(root, warehouse.project_id)).length, 1);
});

test('外部合并与监听强退后的改动下次对账可见，另一工作树独立', { timeout: 30000 }, async t => {
  const sandbox = await workspace(t);
  const root = join(sandbox, '主工作树'), peer = join(sandbox, '同仓工作树');
  const { reconcileKnowledgeClues, listKnowledgeClues } = await cluesModule();
  await mkdir(root);
  await git(root, 'init', '-b', 'main');
  await writeFile(join(root, '.gitignore'), '.product-docs/\n');
  await writeFile(join(root, 'guard.ts'), 'export const max = 8;\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', '隔离来源基线');
  await git(root, 'worktree', 'add', '-b', 'peer', peer);
  const base = await createRun(root, '.');
  const sibling = await createRun(peer, '.');
  const input = { ...report, run_id: base.run_id };
  assert.deepEqual((await reconcileKnowledgeClues(root, input, 'allow')).clues, []);
  assert.equal((await reconcileKnowledgeClues(peer, input, 'allow')).code, 'CLUE_BASELINE_UNAVAILABLE');
  const copied = join('.product-docs', 'runs', base.run_id);
  await mkdir(join(peer, copied), { recursive: true });
  await copyFile(join(root, copied, 'run.json'), join(peer, copied, 'run.json'));
  assert.equal((await reconcileKnowledgeClues(peer, input, 'allow')).code, 'CLUE_BASELINE_UNAVAILABLE');
  await writeFile(join(peer, 'branch-guard.ts'), 'export const deny = true;\n');
  await git(peer, 'add', 'branch-guard.ts');
  await git(peer, 'commit', '-m', '外部分支新增拒绝条件');
  await git(root, 'merge', '--no-ff', 'peer', '-m', '合并外部拒绝条件');
  const merged = await reconcileKnowledgeClues(root, input, 'allow');
  assert.deepEqual(merged.clues.map(clue => clue.locations[0].path), ['branch-guard.ts']);
  assert.deepEqual(await listKnowledgeClues(peer, input.project_id), []);
  const other = await reconcileKnowledgeClues(peer, { ...input, run_id: sibling.run_id }, 'allow');
  assert.equal(other.clues.length, 1);
  assert.notEqual(other.clues[0].worktree_id, merged.clues[0].worktree_id);
  assert.notEqual(other.clues[0].id, merged.clues[0].id);

  type WatchReady = { compensation: string; last_batch: { changes: { path: string }[] } };
  async function supervise(run: (watcher: ReturnType<typeof spawn>, ready: WatchReady) => Promise<void>) {
    const watcher = spawn(process.execPath, [cliEntry, 'watch', '--json'], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
    const exited = once(watcher, 'close');
    const lines = createInterface({ input: watcher.stdout });
    try {
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
      await run(watcher, JSON.parse(line));
    } finally { lines.close(); watcher.stdin.end(); await exited; }
  }
  await supervise(async (watcher, ready) => {
    assert.equal(ready.compensation, 'complete');
    assert.equal(watcher.kill('SIGKILL'), true);
  });
  await writeFile(join(root, 'guard.ts'), 'export const max = 4;\n');
  await supervise(async (_watcher, ready) => {
    assert.equal(ready.compensation, 'complete');
    assert.ok(ready.last_batch.changes.some(change => change.path === 'guard.ts'));
  });
  const restarted = await reconcileKnowledgeClues(root, input, 'allow');
  assert.ok(restarted.clues.some(clue => clue.locations[0].path === 'guard.ts'), JSON.stringify(restarted));
  assert.ok(restarted.clues.every(clue => clue.source_version !== merged.clues[0].source_version));
  assert.deepEqual(await reconcileKnowledgeClues(root, input, 'allow'), restarted);
});
