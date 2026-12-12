import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const rule = '采购单审核后才能提交入库申请。';

function project(t: TestContext, leaseSeconds = 120, maxItems = 1) {
  const root = mkdtempSync(join(tmpdir(), 'OW-12 分域 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  writeFileSync(join(root, 'agreement.md'), rule);
  const input = (name: string, value: unknown) => writeFileSync(join(root, '.product-docs/inputs', name + '.json'), JSON.stringify(value));
  const candidate = (claim: { result_input: string }, findings: unknown[]) => {
    assert.match(claim.result_input, /^\.product-docs\/inputs\/investigation-results\/[a-f0-9]{64}\.json$/);
    mkdirSync(join(root, '.product-docs/inputs/investigation-results'), { recursive: true });
    writeFileSync(join(root, claim.result_input), JSON.stringify({ findings }));
  };
  const cli = (code: number, ...args: string[]) => {
    const output = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(output.status, code, output.stderr || output.stdout);
    return JSON.parse(output.stdout || output.stderr);
  };
  const knowledge = (...args: string[]) => cli(0, 'knowledge', ...args);
  const run = cli(0, 'run', 'create');
  const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];
  const reference = { source_id: run.source.source_id, path: 'agreement.md', locator: rule };
  input('inventory', { scope: 'full', base_digest: null, run_id: run.run_id, unavailable_sources: [],
    views: views.map(view => ({ view, status: view === 'requirement' ? 'inspected' : 'not_applicable', reason: '隔离规格样例' })),
    clues: [{ ...reference, id: 'purchase', view: 'requirement', note: '采购与入库交接', disposition: 'included', reason: '来源有明确约定' }],
  });
  const candidates = cli(0, 'inventory', 'save', 'candidates');
  input('inventory', { scope: 'full', base_digest: null, candidates_revision: candidates.revision,
    targets: [{ id: 'action_03dd3207-61ea-4af9-b21d-73f31538435d', key: 'purchase-approval', kind: 'action', clue_id: 'purchase' }],
  });
  cli(0, 'inventory', 'save', 'expected');
  input('investigation', { run_id: run.run_id, inventory_scope: 'full', max_items: maxItems, lease_seconds: leaseSeconds,
    scopes: [{ id: 'stock', title: '库存查询' }, { id: 'sales', title: '销售订单' }],
  });
  return { root, input, knowledge, cli, reference, candidate };
}

test('紧急采购可占用保留名额，同项共享；提交后全量分母保留并优先接续最早积压', t => {
  const p = project(t);
  assert.deepEqual(p.knowledge('create').full, { completed: 0, total: 2 });
  const original = p.knowledge('claim', 'codex');
  assert.equal(original.scope.id, 'stock');
  p.input('investigation', { id: 'purchase', title: '紧急采购' });
  p.knowledge('prioritize');
  const urgent = p.knowledge('claim', 'claude');
  assert.equal(urgent.scope.id, 'purchase');
  const sameItem = p.knowledge('prioritize');
  assert.equal(sameItem.status, 'shared');
  assert.equal(sameItem.token, undefined);
  const findings = [
    { kind: 'rule', title: '申请前先审核', detail: rule, state: 'supported', sources: [p.reference] },
    { kind: 'field_linkage', title: '入库数量联动', detail: '固定材料没有说明数量如何带入。', state: 'unknown', sources: [] },
    { kind: 'decision_table', title: '审核先决条件', detail: '已审核可申请，未审核不可申请。', hit_policy: 'Unique', state: 'supported', sources: [p.reference] },
    { kind: 'state', title: '审核状态', detail: '只有已审核的订单满足申请先决条件。', state: 'supported', sources: [p.reference] },
    { kind: 'workflow', title: '采购到入库', detail: '采购审核完成后交接给仓储提交入库申请。', state: 'supported', sources: [p.reference] },
  ];
  p.candidate(urgent, [{ ...findings[0], sources: [{ ...p.reference, locator: '不存在的证据' }] }]);
  assert.match(p.cli(1, 'knowledge', 'submit', 'purchase', urgent.token).message, /固定来源/);
  p.candidate(urgent, findings);
  const result = p.knowledge('submit', 'purchase', urgent.token);
  assert.equal(result.status, 'candidate_submitted');
  assert.deepEqual(result.full, { completed: 0, total: 2 });
  assert.equal(p.knowledge('submit', 'purchase', urgent.token).candidate_digest, result.candidate_digest);
  assert.deepEqual(p.knowledge('investigation', 'purchase').candidate.findings, findings);
  p.input('investigation', { id: 'purchase-pricing', title: '紧急采购报价' });
  p.knowledge('prioritize');
  assert.equal(p.knowledge('claim', 'claude').status, 'budget_exhausted');
  p.knowledge('pause');
  p.knowledge('resume');
  assert.match(p.cli(1, 'knowledge', 'submit', 'stock', original.token).message, /令牌/);
  assert.equal(p.knowledge('claim', 'claude').scope.id, 'stock');
});

test('持有认领的宿主进程强退后，活跃租约保护同项，过期后可换宿主接续', async t => {
  const p = project(t, 5, 2);
  p.knowledge('create');
  const clock = join(p.root, '.product-docs', 'test-clock.mjs');
  writeFileSync(clock, 'Date.now = () => Number(process.env.OW12_TEST_CLOCK);\n');
  const clockURL = pathToFileURL(clock).href;
  const start = Date.now();
  const at = (time: number) => ({ ...process.env, OW12_TEST_CLOCK: String(time) });
  const knowledgeAt = (time: number, code: number, ...args: string[]) => {
    const output = spawnSync(process.execPath, ['--import', clockURL, entry, 'knowledge', ...args, '--json'],
      { cwd: p.root, encoding: 'utf8', env: at(time) });
    assert.equal(output.status, code, output.stderr || output.stdout);
    return JSON.parse(output.stdout || output.stderr);
  };
  const program = `const { spawnSync } = require('node:child_process');
    const claim = spawnSync(process.execPath, ['--import', process.argv[2], process.argv[1], 'knowledge', 'claim', 'codex', '--json'], { encoding: 'utf8' });
    if (claim.status !== 0) { process.stderr.write(claim.stderr); process.exit(1); }
    process.stdout.write(claim.stdout.trim() + '\\n');
    setInterval(() => {}, 60000);`;
  const owner = spawn(process.execPath, ['-e', program, entry, clockURL], { cwd: p.root, env: at(start), stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { owner.kill(); });
  const exited = once(owner, 'exit');
  const [output] = await Promise.race([
    once(owner.stdout!, 'data') as Promise<[Buffer]>,
    exited.then(([code]) => { throw new Error('认领宿主提前退出：' + code); }),
  ]);
  const original = JSON.parse(output.toString());
  assert.equal(original.scope.id, 'stock');
  owner.kill();
  await exited;
  knowledgeAt(start + 100, 0, 'resume');
  const other = knowledgeAt(start + 200, 0, 'claim', 'claude');
  assert.equal(other.scope.id, 'sales');
  assert.match(knowledgeAt(start + 300, 1, 'renew', 'stock', other.token).message, /令牌/);
  assert.match(knowledgeAt(start + 6000, 1, 'renew', 'stock', original.token).message, /令牌/);
  knowledgeAt(start + 6100, 0, 'resume');
  const recovered = knowledgeAt(start + 6200, 0, 'claim', 'claude');
  assert.equal(recovered.scope.id, 'stock');
  assert.notEqual(recovered.token, original.token);
  assert.equal(recovered.scope.attempts, 2);
});

test('并发宿主各领独立范围，来源变化后原清单和收据保留、停止继续提交', async t => {
  const p = project(t, 120, 2);
  p.knowledge('create');
  const execute = promisify(execFile);
  const claims = await Promise.all(['codex', 'claude', 'third'].map(host =>
    execute(process.execPath, [entry, 'knowledge', 'claim', host, '--json'], { cwd: p.root }).then(result => JSON.parse(result.stdout))));
  assert.deepEqual(claims.flatMap(result => result.scope ? [result.scope.id] : []).sort(), ['sales', 'stock']);
  const winner = claims.find(result => result.scope?.id === 'stock');
  p.candidate(winner, [{ kind: 'rule', title: '库存查询权限', state: 'unknown', detail: '尚无盘点依据。', sources: [] }]);
  // 产生候选后仍要核对下一次提交的固定版本。
  const remaining = claims.find(result => result.scope?.id === 'sales');
  p.candidate(remaining, [{ kind: 'rule', title: '销售订单权限', state: 'unknown', detail: '尚无盘点依据。', sources: [] }]);
  const submitted = p.knowledge('submit', 'stock', winner.token);
  assert.equal(p.knowledge('investigation', 'stock').candidate.findings[0].title, '库存查询权限');
  writeFileSync(join(p.root, 'agreement.md'), '审核约定已修改。');
  assert.match(p.cli(1, 'knowledge', 'submit', 'sales', remaining.token).message, /固定调查来源已变化/);
  assert.match(p.cli(1, 'knowledge', 'resume').message, /固定调查来源已变化/);
  const record = p.knowledge('investigation', 'stock');
  assert.equal(record.candidate.digest, submitted.candidate_digest);
  assert.deepEqual(record.full, { completed: 1, total: 2 });
  writeFileSync(join(p.root, 'agreement.md'), rule);
  assert.deepEqual(p.knowledge('resume').full, { completed: 1, total: 2 });
});
