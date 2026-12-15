import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const rule = '采购单审核后才能提交入库申请。';

test('两种宿主的项目规则都能从原工作树发现分域调查及预算', t => {
  const root = mkdtempSync(join(tmpdir(), 'OW-12 双宿主 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  writeFileSync(join(root, '.product-docs/inputs/init.json'), '{"hosts":["codex","claude"]}');
  const output = spawnSync(process.execPath, [entry, 'init', '--yes', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(output.status, 0, output.stderr || output.stdout);
  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    const instructions = readFileSync(join(root, file), 'utf8');
    assert.ok(instructions.includes('knowledge investigation --json'), file + ' 缺少按工作树查回分域调查的入口');
    assert.match(instructions, /knowledge investigation --json[^\n]*无需用户提供任务号[^\n]*本轮预算[^\n]*knowledge resume --json/);
  }
});

function project(t: TestContext, leaseSeconds = 120, maxItems = 1, parent = tmpdir()) {
  const root = mkdtempSync(join(parent, 'OW-12 分域 '));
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
  return { root, input, knowledge, cli, reference, candidate, run };
}

test('无 Git 子进程时普通目录仍按固定内容复查和认领', t => {
  const p = project(t);
  assert.equal(p.run.source.kind, 'directory');
  p.knowledge('create');
  const preload = join(p.root, '.product-docs', 'reject-git.mjs');
  writeFileSync(preload, `import processes from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const execFile = processes.execFile;
processes.execFile = function (file, ...args) {
  if (file === 'git') throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
  return execFile.call(this, file, ...args);
};
syncBuiltinESMExports();`);
  const restricted = (code: number, ...args: string[]) => {
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, entry, ...args, '--json'],
      { cwd: p.root, encoding: 'utf8' });
    assert.equal(child.status, code, child.stdout || child.stderr);
    return JSON.parse(child.stdout || child.stderr);
  };

  const resumed = restricted(0, 'run', 'resume', p.run.run_id);
  assert.deepEqual(resumed.source_drift, []);
  const claim = restricted(0, 'knowledge', 'claim', 'codex');
  assert.equal(claim.scope.id, 'stock');
  p.candidate(claim, [{ kind: 'rule', title: '采购审核约定', state: 'supported', detail: rule, sources: [p.reference] }]);
  assert.equal(restricted(0, 'knowledge', 'submit', 'stock', claim.token).full.completed, 1);
  writeFileSync(join(p.root, 'agreement.md'), '原件规则已修改。');
  const drift = restricted(1, 'run', 'resume', p.run.run_id);
  assert.equal(drift.diagnostics[0].code, 'source_changed');
  assert.deepEqual(drift.source_drift[0].changed_paths, ['agreement.md']);
  assert.match(restricted(1, 'knowledge', 'claim', 'claude').message, /固定调查来源/);
});

test('固定普通目录遇到新工作树标记、Git 祖先或路由覆盖时停止接续', t => {
  const parent = mkdtempSync(join(tmpdir(), 'OW-12 来源隔离 '));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const p = project(t, 120, 1, parent);
  p.knowledge('create');
  const sibling = join(parent, '独立 Git');
  mkdirSync(sibling);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: sibling }).status, 0);
  assert.equal(p.knowledge('resume').status, 'resumed');

  const marker = join(p.root, '.git');
  writeFileSync(marker, 'gitdir: ../独立 Git/.git\n');
  const markerFailure = p.cli(1, 'run', 'resume', p.run.run_id);
  assert.equal(markerFailure.diagnostics[0].code, 'source_unavailable');
  assert.match(markerFailure.diagnostics[0].message, /工作树标记/);
  rmSync(marker);

  mkdirSync(join(parent, '.git'));
  assert.match(p.cli(1, 'knowledge', 'claim', 'codex').message, /固定调查来源/);
  rmSync(join(parent, '.git'), { recursive: true });

  const routed = spawnSync(process.execPath, [entry, 'run', 'resume', p.run.run_id, '--json'], {
    cwd: p.root, encoding: 'utf8', env: { ...process.env, GIT_DIR: join(sibling, '.git') },
  });
  assert.equal(routed.status, 1);
  assert.match(JSON.parse(routed.stdout).diagnostics[0].message, /Git 路由环境/);
  assert.deepEqual(p.knowledge('resume').budget, { spent: 0, max_items: 1, urgent_slots: 1 });
});

test('固定的 Git 来源失去仓库元数据后不能按普通目录接续', t => {
  const root = mkdtempSync(join(tmpdir(), 'OW-12 固定 Git '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'agreement.md'), rule);
  const git = (...args: string[]) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  git('init', '-q');
  git('add', 'agreement.md');
  git('-c', 'user.email=ow12@example.invalid', '-c', 'user.name=OW-12 样例', 'commit', '-qm', '固定业务原件');
  const cli = (...args: string[]) => spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
  const created = cli('run', 'create');
  assert.equal(created.status, 0);
  const run = JSON.parse(created.stdout);
  assert.equal(run.source.kind, 'git');
  renameSync(join(root, '.git'), join(root, '.product-docs', 'former-git'));
  const resumed = cli('run', 'resume', run.run_id);
  assert.equal(resumed.status, 1);
  assert.equal(JSON.parse(resumed.stdout).diagnostics[0].code, 'source_unavailable');
});

test('普通目录改为指向另一位置的链接时，即使原件内容相同也停止复查', t => {
  const root = mkdtempSync(join(tmpdir(), 'OW-12 固定路径 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = join(root, 'business');
  const moved = join(root, 'moved-business');
  mkdirSync(original);
  writeFileSync(join(original, 'agreement.md'), rule);
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  writeFileSync(join(root, '.product-docs/inputs/init.json'), '{"hosts":["codex"],"sources":["business"]}');
  const cli = (...args: string[]) => spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(cli('init', '--yes').status, 0);
  const created = cli('run', 'create');
  assert.equal(created.status, 0, created.stderr);
  const run = JSON.parse(created.stdout);
  assert.equal(run.source.kind, 'directory');
  renameSync(original, moved);
  symlinkSync(moved, original, process.platform === 'win32' ? 'junction' : 'dir');
  const resumed = cli('run', 'resume', run.run_id);
  assert.equal(resumed.status, 1);
  assert.match(JSON.parse(resumed.stdout).diagnostics[0].message, /实际位置已变化/);
});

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

test('进程强退后换宿主无需任务号，原清单、候选和预算在并发接续时保留', async t => {
  const p = project(t, 5, 3);
  const created = p.knowledge('create');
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
  assert.deepEqual(original.budget, { spent: 1, max_items: 3, urgent_slots: 1 });
  p.input('investigation', { id: 'purchase', title: '紧急采购' });
  knowledgeAt(start + 20, 0, 'prioritize');
  const urgent = knowledgeAt(start + 30, 0, 'claim', 'codex');
  assert.equal(urgent.scope.id, 'purchase');
  p.candidate(urgent, [{ kind: 'rule', title: '申请前先审核', state: 'supported', detail: rule, sources: [p.reference] }]);
  const submitted = knowledgeAt(start + 40, 0, 'submit', 'purchase', urgent.token);
  assert.deepEqual(submitted.full, { completed: 0, total: 2 });
  assert.deepEqual(submitted.budget, original.budget);
  owner.kill();
  assert.deepEqual(await exited, [null, 'SIGTERM']);

  const resumed = knowledgeAt(start + 100, 0, 'resume');
  assert.equal(resumed.status, 'resumed');
  assert.equal(resumed.plan_id, created.plan_id);
  assert.equal(resumed.run_id, created.run_id);
  assert.deepEqual(resumed.sources, created.sources);
  assert.deepEqual(resumed.inventory, created.inventory);
  assert.deepEqual(resumed.full, submitted.full);
  assert.deepEqual(resumed.budget, original.budget);
  assert.equal(knowledgeAt(start + 110, 0, 'investigation', 'purchase').candidate.digest, submitted.candidate_digest);
  const other = knowledgeAt(start + 200, 0, 'claim', 'claude');
  assert.equal(other.scope.id, 'sales');
  assert.match(knowledgeAt(start + 300, 1, 'renew', 'stock', other.token).message, /令牌/);
  knowledgeAt(start + 400, 0, 'renew', 'sales', other.token);
  assert.match(knowledgeAt(start + 5050, 1, 'renew', 'stock', original.token).message, /令牌/);
  const execute = promisify(execFile);
  const concurrent = (time: number, ...args: string[]) =>
    execute(process.execPath, ['--import', clockURL, entry, 'knowledge', ...args, '--json'],
      { cwd: p.root, env: at(time) }).then(result => JSON.parse(result.stdout));
  const [resumedAfterExpiry, ...claims] = await Promise.all([
    concurrent(start + 5100, 'resume'), concurrent(start + 5100, 'claim', 'claude'), concurrent(start + 5100, 'claim', 'other'),
  ]);
  assert.equal(resumedAfterExpiry.plan_id, created.plan_id);
  assert.deepEqual(resumedAfterExpiry.full, submitted.full);
  assert.deepEqual(claims.map(claim => claim.status).sort(), ['budget_exhausted', 'claimed']);
  const recovered = claims.find(claim => claim.status === 'claimed');
  assert.equal(recovered.scope.id, 'stock');
  assert.notEqual(recovered.token, original.token);
  assert.equal(recovered.scope.attempts, 2);
  assert.deepEqual(recovered.budget, { spent: 3, max_items: 3, urgent_slots: 1 });
  const sales = recovered.scopes.find((scope: { id: string }) => scope.id === 'sales');
  assert.equal(sales.host, 'claude');
  assert.equal(sales.attempts, 1);
  assert.match(knowledgeAt(start + 5200, 1, 'submit', 'stock', original.token).message, /令牌/);
  p.candidate(recovered, [{ kind: 'rule', title: '库存查询权限', state: 'unknown', detail: '固定材料未说明查询权限。', sources: [] }]);
  const receipts = await Promise.all([
    concurrent(start + 5230, 'submit', 'stock', recovered.token),
    concurrent(start + 5230, 'submit', 'stock', recovered.token),
  ]);
  assert.equal(receipts[0].candidate_digest, receipts[1].candidate_digest);
  assert.deepEqual(receipts.map(receipt => receipt.full), [{ completed: 1, total: 2 }, { completed: 1, total: 2 }]);
  const final = knowledgeAt(start + 5250, 0, 'resume');
  assert.deepEqual(final.budget, recovered.budget);
  assert.equal(knowledgeAt(start + 5250, 0, 'investigation', 'purchase').candidate.digest, submitted.candidate_digest);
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
