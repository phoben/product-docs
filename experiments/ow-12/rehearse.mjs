import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { digest } from '../../src/schema/knowledge.ts';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const [labArg, codex, mode = 'git'] = process.argv.slice(2);
assert(process.platform === 'win32' && labArg && codex && isAbsolute(codex), '需要 Windows、新样例目录和 Codex 本机可执行文件');
assert(['git', 'directory'].includes(mode), '来源类型须为 git 或 directory');
const lab = resolve(labArg);
const labParent = mode === 'git' ? join(repo, 'build') : tmpdir();
const labLocation = relative(labParent, lab);
assert(labLocation && !labLocation.startsWith('..') && !isAbsolute(labLocation), 'Git 样例须在 build 内，普通目录样例须在本机临时目录内');
const root = join(lab, 'sample');
const log = join(lab, 'commands.jsonl');
const inputs = join(root, '.product-docs/inputs');
const entry = join(root, 'node_modules/product-docs-workspace/dist/index.js');
const stage = join(root, 'stage.mjs');
const agreements = [
  '采购单经采购主管审核通过后，仓储人员可提交入库申请。',
  '入库申请关联采购单号，仓储人员填写计划收货件数。',
  '采购单从待审核进入已审核；退回后仍为待审核。',
  '仓储人员从库存查询查看仓库现有库存；销售员核对已登记的销售订单。',
];
const fixture = agreements.join('\n') + '\n';
const modifiedFixture = fixture + '合成样例新增规则：入库申请必须填写到货日期。\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const put = (name, value) => writeFileSync(join(inputs, name + '.json'), JSON.stringify(value));
const results = [];

function invoke(label, file, args, sandbox = true) {
  const launch = ['sandbox', '-C', root, '-P', ':workspace', '-c', 'windows.sandbox="unelevated"', '--', process.execPath, file, ...args];
  const start = performance.now();
  const result = spawnSync(sandbox ? codex : process.execPath, sandbox ? launch : [file, ...args],
    { cwd: root, encoding: 'utf8', timeout: 12000, windowsHide: true });
  let response;
  for (const line of [result.stderr, result.stdout].filter(Boolean).join('\n').trim().split(/\r?\n/).reverse()) {
    try { response = JSON.parse(line); break; } catch { /* 沙箱诊断行可能与 JSON 同时出现。 */ }
  }
  appendFileSync(log, JSON.stringify({ label, sandbox, args, code: result.status, error: result.error?.code, stdout: result.stdout, stderr: result.stderr }) + '\n');
  if (sandbox) results.push({ label, exit: result.status, status: response?.status, code: response?.code,
    ms: Math.round(performance.now() - start) });
  return { exit: result.status, response };
}

function cli(label, sandbox, ...args) {
  return invoke(label, entry, [...args, '--json'], sandbox);
}

function ok(result, label) {
  assert(result.exit === 0 && result.response, label);
  return result.response;
}

function seed() {
  mkdirSync(dirname(lab), { recursive: true });
  mkdirSync(lab);
  mkdirSync(join(root, 'business'), { recursive: true });
  mkdirSync(inputs, { recursive: true });
  writeFileSync(join(root, 'business/agreement.md'), fixture);
  const pkg = join(root, 'node_modules/product-docs-workspace');
  for (const name of ['dist', 'schemas', 'docs', 'skills', 'agents', 'third-party', 'package.json']) {
    cpSync(join(repo, name), join(pkg, name), { recursive: true });
  }
  for (const name of ['ajv', 'fast-deep-equal', 'fast-uri', 'json-schema-traverse', 'require-from-string']) {
    cpSync(join(repo, 'node_modules', name), join(root, 'node_modules', name), { recursive: true, dereference: true });
  }
  // 这个进程只准备本项目的 CLI 输入，不启动子进程，也不向项目外写入。
  writeFileSync(stage, `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [file, content] = process.argv.slice(2);
if (!['business/agreement.md', 'business/.git'].includes(file) && !/^\\.product-docs\\/inputs\\/(?:investigation\\.json|(?:investigation-results\\/[a-f0-9]{64})\\.json)$/.test(file)) throw new Error('不在样例输入范围');
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, Buffer.from(content, 'base64'));
console.log(JSON.stringify({status:'staged'}));`);
  put('init', { hosts: ['codex', 'claude'], sources: ['business'], hooks: false, artifactSkills: false });
  assert.deepEqual(ok(cli('初始化', false, 'init', '--yes'), '样例初始化').registered_platforms, ['codex', 'claude']);
  if (mode === 'directory') {
    const scope = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: root, windowsHide: true, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
    });
    assert.match(scope.stderr ?? '', /not a git repository/i, '普通目录样例不能位于 Git 工作区内');
  } else {
    for (const args of [['init', '-q'], ['add', '--', 'business/agreement.md'], [
      '-c', 'user.name=OW-12 样例', '-c', 'user.email=ow12@example.invalid', 'commit', '-qm', '固定合成业务来源',
    ]]) {
      assert.equal(spawnSync('git', args, { cwd: root, windowsHide: true }).status, 0, '初始化样例 Git');
    }
  }
  const run = ok(cli('固定来源', false, 'run', 'create'), '固定来源');
  assert.equal(run.source.kind, mode);
  assert.deepEqual(run.source.files.map(file => [file.path, file.hash]), [['agreement.md', hash(fixture)]]);
  const ref = { source_id: run.source.source_id, path: 'agreement.md', locator: agreements[0] };
  const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];
  put('inventory', { scope: 'full', base_digest: null, run_id: run.run_id, unavailable_sources: [],
    views: views.map(view => ({ view, status: view === 'requirement' ? 'inspected' : 'not_applicable', reason: '脱敏合成样例' })),
    clues: [{ ...ref, id: 'purchase', view: 'requirement', note: '采购与入库交接', disposition: 'included', reason: '原文有明确约定' }],
  });
  const candidates = ok(cli('保存盘点候选', false, 'inventory', 'save', 'candidates'), '保存盘点候选');
  put('inventory', { scope: 'full', base_digest: null, candidates_revision: candidates.revision,
    targets: [{ id: 'action_03dd3207-61ea-4af9-b21d-73f31538435d', key: 'purchase-approval', kind: 'action', clue_id: 'purchase' }] });
  ok(cli('保存应有对象', false, 'inventory', 'save', 'expected'), '保存应有对象');
  put('investigation', { run_id: run.run_id, inventory_scope: 'full', max_items: 3, lease_seconds: 20,
    scopes: [{ id: 'stock', title: '库存查询' }, { id: 'sales', title: '销售订单' }] });
  return { baseline: ok(cli('建立原计划', false, 'knowledge', 'create'), '创建原计划'), ref, snapshot: run.source.snapshot_id };
}

function current() {
  const dir = join(root, '.product-docs/investigation');
  const name = readdirSync(dir).filter(file => /^\d{16}\.json$/.test(file)).sort().at(-1);
  const record = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  assert.equal(record.digest, digest(record.body), '磁盘回执摘要不匹配');
  assert.equal(record.body.sequence, Number(name.slice(0, -5)), '磁盘回执序号不匹配');
  return record.body;
}

function ready(body, baseline, claim, receipt, now = Date.now()) {
  const stock = body.scopes.find(scope => scope.id === 'stock');
  const purchase = body.scopes.find(scope => scope.id === 'purchase');
  return body.id === baseline.plan_id && body.run_id === baseline.run_id &&
    body.inventory.digest === baseline.inventory.digest && JSON.stringify(body.sources) === JSON.stringify(baseline.sources) &&
    !body.paused && body.max_items === 3 && body.spent === 1 &&
    body.scopes.filter(scope => scope.full).map(scope => scope.id).join(',') === 'stock,sales' &&
    claim?.status === 'claimed' && typeof claim.token === 'string' && claim.scope?.id === 'stock' &&
    stock?.lease?.host === 'codex' && stock.lease.expires > now && stock.lease.hash === digest(claim.token) &&
    receipt?.status === 'candidate_submitted' && /^[a-f0-9]{64}$/.test(receipt.candidate_digest) &&
    purchase?.result?.candidate?.digest === receipt.candidate_digest && purchase.result.candidate.submitted_by === 'codex';
}

function ownedProcess() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, closed };
}

async function controller(body, baseline, claim, receipt) {
  const target = ownedProcess();
  const witness = ownedProcess();
  const sameChild = child => child.exitCode === null && child.signalCode === null;
  function stopIfReady(snapshot, stdoutClaim, stdoutReceipt) {
    if (!ready(snapshot, baseline, stdoutClaim, stdoutReceipt)) return false;
    return target.child.kill();
  }
  try {
    assert.equal(stopIfReady(body, null, null), false);
    assert(sameChild(target.child));
    const started = performance.now();
    assert(stopIfReady(body, claim, receipt));
    const exit = await target.closed;
    assert.equal(exit.signal, 'SIGTERM');
    assert(sameChild(witness.child));
    return { exit, missingReceiptsKeptAlive: true, unrelatedChildKeptAlive: true, ms: Math.round(performance.now() - started) };
  } finally {
    for (const owned of [target, witness]) {
      if (sameChild(owned.child)) owned.child.kill();
      await owned.closed;
    }
  }
}

function substitute(baseline) {
  const token = '零模型替身';
  const candidateDigest = 'a'.repeat(64);
  const body = { ...current(), spent: 1 };
  body.scopes.find(scope => scope.id === 'stock').lease = { host: 'codex', expires: Date.now() + 20000, hash: digest(token) };
  body.scopes.push({ id: 'purchase', full: false, result: { candidate: { digest: candidateDigest, submitted_by: 'codex' } } });
  const claim = { status: 'claimed', scope: { id: 'stock' }, token };
  const receipt = { status: 'candidate_submitted', candidate_digest: candidateDigest };
  assert(!ready(current(), baseline, claim, receipt));
  assert(!ready(body, baseline, { ...claim, token: '错误令牌' }, receipt));
  assert(!ready(body, baseline, claim, { ...receipt, candidate_digest: 'b'.repeat(64) }));
  assert(!ready(body, baseline, claim, receipt, Date.now() + 30000));
  return controller(body, baseline, claim, receipt);
}

const { baseline, ref, snapshot } = seed();
const initial = ok(cli('直接读回原计划', true, 'knowledge', 'investigation'), '沙箱读回原计划');
assert.deepEqual(initial.full, { completed: 0, total: 2 });
assert.deepEqual(initial.budget, { spent: 0, max_items: 3, urgent_slots: 1 });
assert.equal(initial.plan_id, baseline.plan_id);
const stageInput = (name, path, value) => invoke(name, stage, [path, Buffer.from(JSON.stringify(value)).toString('base64')]);
const stageText = (name, path, value) => invoke(name, stage, [path, Buffer.from(value).toString('base64')]);
const diskBefore = current();
let stopReason;
let handoff;
let final;
let diagnostics;
let sourceDiagnosticWritten;
let drift;
let marker;

try {
  cli('未修改时复查固定来源', true, 'run', 'resume', baseline.run_id);
  const planInput = JSON.parse(readFileSync(join(inputs, 'investigation.json'), 'utf8'));
  ok(stageInput('验证沙箱内写入', '.product-docs/inputs/investigation.json', planInput), '沙箱内输入写入受阻');
  const stock = ok(cli('认领库存', true, 'knowledge', 'claim', 'codex'), '认领库存受阻');
  assert.equal(stock.status, 'claimed');
  assert.equal(stock.scope.id, 'stock');
  ok(stageInput('写入紧急采购输入', '.product-docs/inputs/investigation.json', { id: 'purchase', title: '紧急采购' }), '采购输入受阻');
  ok(cli('登记紧急采购', true, 'knowledge', 'prioritize'), '登记紧急采购受阻');
  const purchase = ok(cli('认领紧急采购', true, 'knowledge', 'claim', 'codex'), '认领紧急采购受阻');
  assert.equal(purchase.scope.id, 'purchase');
  const findings = [{ kind: 'rule', title: '审核准入', detail: agreements[0], state: 'supported', sources: [ref] }];
  ok(stageInput('写入候选输入', purchase.result_input, { findings }), '候选输入受阻');
  const receipt = ok(cli('提交采购候选', true, 'knowledge', 'submit', 'purchase', purchase.token), '提交采购候选受阻');
  const committed = current();
  handoff = await controller(committed, baseline, stock, receipt);
  await sleep(Math.max(0, committed.scopes[0].lease.expires - Date.now() + 50));
  const resumed = ok(cli('无编号接续', true, 'knowledge', 'resume'), '接续受阻');
  assert.equal(resumed.plan_id, baseline.plan_id);
  assert.deepEqual(resumed.full, initial.full);
  assert.equal(resumed.budget.spent, 1);
  const denied = cli('拒绝旧令牌', true, 'knowledge', 'renew', 'stock', stock.token);
  assert.equal(denied.exit, 1);
  assert.match(denied.response.message, /令牌/);
  const recovered = ok(cli('另一宿主标识认领', true, 'knowledge', 'claim', 'claude'), '库存接手受阻');
  assert.equal(recovered.scope.id, 'stock');
  assert.equal(recovered.scope.attempts, 2);
  assert.equal(recovered.budget.spent, 2);
  final = ok(cli('读回采购候选', true, 'knowledge', 'investigation', 'purchase'), '采购读回受阻');
  assert.deepEqual(final.full, initial.full);
  assert.equal(final.candidate.digest, receipt.candidate_digest);
} catch (error) {
  stopReason = error instanceof Error ? error.message.split('\n')[0] : '专项受阻';
}

if (!handoff) {
  handoff = { substitute: await substitute(baseline) };
  // 单独核对固定来源失败原因，不再尝试认领或代写调查收据。
  const check = cli('核对固定来源', true, 'run', 'resume', baseline.run_id);
  diagnostics = check.response?.diagnostics?.map(item => ({
    code: item.code,
    spawnDenied: /spawn(?:Sync)?(?:\s+git)?\s+EPERM|EPERM/.test(item.message),
  }));
  if (diagnostics?.some(item => item.code === 'source_unavailable')) {
    const runFile = join(root, '.product-docs/runs', baseline.run_id, 'run.json');
    const saved = JSON.parse(readFileSync(runFile, 'utf8'));
    assert(saved.diagnostics.some(item => item.code === 'source_unavailable'));
    sourceDiagnosticWritten = true;
  }
}
if (mode === 'directory') {
  const changed = stageText('修改样例原件', 'business/agreement.md', modifiedFixture);
  if (changed.exit === 0) {
    const actual = hash(readFileSync(join(root, 'business/agreement.md')));
    assert.equal(actual, hash(modifiedFixture));
    const resumed = cli('修改原件后接续', true, 'knowledge', 'resume');
    const check = cli('修改原件后核对固定来源', true, 'run', 'resume', baseline.run_id);
    assert.equal(resumed.exit, 1);
    assert.equal(resumed.response?.status, 'blocked');
    drift = { originalSha256: hash(fixture), editedSha256: actual, resumeExit: resumed.exit,
      diagnostics: check.response?.diagnostics?.map(item => item.code) };
    if (final) {
      assert(drift.diagnostics?.includes('source_changed'), '修改原件后应识别来源漂移');
      assert.deepEqual(check.response.source_drift[0].changed_paths, ['agreement.md']);
      ok(stageText('恢复样例原件', 'business/agreement.md', fixture), '恢复样例原件');
      ok(cli('恢复原件后复查', true, 'run', 'resume', baseline.run_id), '恢复原件后复查');
      ok(stageText('新增工作树标记', 'business/.git', 'gitdir: ../other/.git\n'), '新增工作树标记');
      const probe = cli('复查新增工作树标记', true, 'run', 'resume', baseline.run_id);
      assert.equal(probe.exit, 1);
      const diagnostic = probe.response?.diagnostics?.[0];
      assert.equal(diagnostic?.code, 'source_unavailable');
      assert.match(diagnostic.message, /工作树标记/);
      marker = { exit: probe.exit, code: diagnostic.code, refused: true };
    }
  }
}
const diskAfter = current();
const readback = ok(cli('受阻后只读核对', true, 'knowledge', 'investigation'), '结束后原计划读回');
const summary = { mode, snapshot, fixtureSha256: hash(fixture), results, stopReason, handoff, diagnostics, sourceDiagnosticWritten, drift, marker,
  before: { seq: diskBefore.sequence, budget: initial.budget, full: initial.full },
  after: { seq: diskAfter.sequence, budget: readback.budget, full: readback.full },
  candidate: final?.candidate?.digest };
writeFileSync(join(lab, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
if (stopReason) process.exitCode = 2;
