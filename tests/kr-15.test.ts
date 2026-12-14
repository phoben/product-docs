import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const entry = process.env.KR15_ENTRY ? resolve(process.env.KR15_ENTRY)
  : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const execute = promisify(execFile);
const policy = 'export const select = ({ reserved }) => !reserved;\n';
const testFile = `import assert from 'node:assert/strict';
import test from 'node:test';
import { select } from './warehouse.mjs';
test('空闲库位允许提交', () => assert.equal(select({ reserved: false }), true));
test('预占库位拒绝提交', () => assert.equal(select({ reserved: true }), false));
`;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '规则验收 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  const write = (path: string, text: string) => writeFileSync(join(root, path), text, 'utf8');
  const input = (name: string, payload: object) => write('.product-docs/inputs/task-' + name + '.json', JSON.stringify(payload));
  const invoke = (args: string[], preloads: string[] = [], cwd = root) => {
    const result = spawnSync(process.execPath, [...preloads, entry, ...args, '--json'], { cwd, encoding: 'utf8', timeout: 45000 });
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  const cli = (...args: string[]) => invoke(args);
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  write('warehouse.mjs', policy);
  write('warehouse.test.mjs', testFile);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '--', 'warehouse.mjs', 'warehouse.test.mjs');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '规则基线');
  const reservation = {
    id: 'reservation', required: true, paths: ['warehouse.mjs'], intent: 'preserve', risk: 'high',
    tests: [
      { path: 'warehouse.test.mjs', name: '空闲库位允许提交', kind: 'positive' },
      { path: 'warehouse.test.mjs', name: '预占库位拒绝提交', kind: 'negative' },
    ],
  };
  const start = (rules: object[] = [reservation], id = 'selection') => {
    input(id, { mode: 'change', paths: ['warehouse.mjs'],
      rule_verification: { version: 1, authorization: 'DEMO-15 仅修改选位，保留提交约束', rules } });
    return cli('context', '修改选位', '--task-id', id);
  };
  const submit = (attempt: string, checkpoint: number, id = 'selection') => {
    input(id + '.' + attempt, { checkpoint, status: 'completed', summary: '完成选位修改' });
    return ['finish', id, '--attempt', attempt];
  };
  return { root, git, write, input, cli, invoke, reservation, start, submit };
}

test('删掉预占校验后，固定分母仍包含该规则且收尾报告实际回归', t => {
  const project = fixture(t);
  const context = project.start();
  assert.equal(context.scope?.rule_verification.rules[0].id, 'reservation', JSON.stringify(context));
  project.write('warehouse.mjs', 'export const select = () => true;\n');
  const result = project.cli(...project.submit('removed', 0));
  assert.equal(result.status, 'needs_agent');
  assert.deepEqual(result.rule_verification.rules.map(({ id, outcome }: { id: string; outcome: string }) => [id, outcome]),
    [['reservation', 'regression']], JSON.stringify(result.rule_verification));
  assert.deepEqual(result.rule_verification.rules[0].tests.map(({ actual }: { actual: string }) => actual), ['pass', 'fail']);
});

test('跳过、缺失和真实失败分别记录，补齐正反例后通过，重复收尾读取原收据', t => {
  const project = fixture(t);
  project.start();
  project.write('warehouse.mjs', 'export const select = () => true;\n');
  project.write('warehouse.test.mjs', testFile.replace("test('预占库位拒绝提交',", "test.skip('预占库位拒绝提交',"));
  const skipped = project.cli(...project.submit('skipped', 0));
  assert.equal(skipped.status, 'needs_agent');
  assert.equal(skipped.rule_verification.rules[0].outcome, 'insufficient');
  assert.deepEqual(skipped.rule_verification.rules[0].tests.map((item: { actual: string }) => item.actual), ['pass', 'skipped']);
  project.write('warehouse.test.mjs', testFile.split('\n').filter(line => !line.includes('预占库位拒绝提交')).join('\n'));
  const missing = project.cli(...project.submit('missing', 1));
  assert.equal(missing.status, 'needs_agent');
  assert.equal(missing.rule_verification.rules[0].tests[1].actual, 'missing');
  project.write('warehouse.test.mjs', testFile);
  const failed = project.cli(...project.submit('failed', 2));
  assert.equal(failed.rule_verification.rules[0].tests[1].actual, 'fail');
  project.write('warehouse.mjs', policy + 'export const selectionLabel = "整单确认";\n');
  const retry = project.submit('repaired', 3);
  const passed = project.cli(...retry);
  assert.equal(passed.status, 'completed');
  assert.equal(passed.rule_verification.rules[0].outcome, 'preserved');
  assert.equal(passed.rule_verification.rules[0].native_host, 'pending');
  assert.equal(passed.rule_verification.rules[0].business_runtime, 'pending');
  rmSync(join(project.root, '.product-docs/inputs/task-selection.repaired.json'));
  assert.deepEqual(project.cli(...retry), passed);
  assert.deepEqual(project.cli('finish', 'selection'), passed);
  assert.equal(project.cli('finish', 'selection', '--attempt', 'failed').rule_verification.receipt_state, 'stale');
  // 离线编辑没有触发任务命令，读取时仍应撤销旧核验。
  project.write('warehouse.mjs', policy + 'export const selectionLabel = "修改后";\n');
  const stale = project.cli(...retry);
  assert.equal(stale.status, 'blocked');
  assert.equal(stale.pending[0].code, 'TASK_RULE_EVIDENCE_STALE');
  assert.equal(stale.rule_verification.receipt_state, 'stale');
  assert.equal(stale.rule_verification.snapshot_digest, passed.rule_verification.snapshot_digest);
});

test('实际差异增加待验规则，获准变化单列，未知改动和待裁定变化阻止完成', t => {
  const project = fixture(t);
  const changedRule = { ...project.reservation, id: 'candidate-label', required: false, paths: ['labels.mjs'],
    intent: 'change', approval: { reference: 'DEMO-16', reason: '用户批准更新选位文案' },
    tests: [{ path: 'labels.test.mjs', name: '显示已批准的选位文案', kind: 'positive' }], risk: 'normal' };
  const unresolved = { ...changedRule, id: 'candidate-approval', paths: ['review.mjs'], intent: 'review', approval: undefined };
  project.start([project.reservation, changedRule, unresolved]);
  project.write('labels.mjs', 'export const label = "已选库位";\n');
  project.write('labels.test.mjs', `import assert from 'node:assert/strict';
import test from 'node:test';
import { label } from './labels.mjs';
test('显示已批准的选位文案', () => assert.equal(label, '已选库位'));`);
  project.write('unmapped.mjs', 'export const otherWriter = () => true;\n');
  const unmapped = project.cli(...project.submit('unmapped', 0));
  assert.equal(unmapped.status, 'needs_agent');
  assert.deepEqual(unmapped.rule_verification.unmapped_paths, ['unmapped.mjs']);
  assert.deepEqual(unmapped.rule_verification.rules.map(({ id, outcome }: { id: string; outcome: string }) => [id, outcome]),
    [['reservation', 'preserved'], ['candidate-label', 'approved_change'], ['candidate-approval', 'conflict']]);
  assert.deepEqual(unmapped.rule_verification.rules[1].approval, changedRule.approval);
  rmSync(join(project.root, 'unmapped.mjs'));
  assert.equal(project.cli(...project.submit('conflict', 1)).status, 'needs_agent');
  assert.equal(project.start([project.reservation, changedRule]).code, 'TASK_ID_CONFLICT');
});

test('同一检查点只有一份有效收据，复制旧任务到另一工作树和换分支均不能放行', async t => {
  const project = fixture(t);
  project.start();
  project.write('warehouse.mjs', policy + 'export const selectionLabel = "整单确认";\n');
  const commands = [project.submit('first', 0), project.submit('second', 0)];
  const outcomes = await Promise.all(commands.map(async args => {
    try {
      return JSON.parse((await execute(process.execPath, [entry, ...args, '--json'], { cwd: project.root })).stdout);
    } catch (error) {
      return JSON.parse((error as { stdout: string }).stdout);
    }
  }));
  assert.equal(outcomes.filter(result => result.status === 'completed').length, 1);
  assert.ok(outcomes.some(result => ['TASK_ALREADY_COMPLETED', 'TASK_CHECKPOINT_CONFLICT'].includes(result.code)));
  const taskPath = '.product-docs/tasks/selection';
  assert.equal(readdirSync(join(project.root, taskPath, 'checkpoints')).length, 1);
  const other = mkdtempSync(join(tmpdir(), '规则验收 关联树-'));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  project.git('worktree', 'add', '-q', '--detach', other, 'HEAD');
  cpSync(join(project.root, taskPath), join(other, taskPath), { recursive: true });
  assert.equal(project.invoke(['finish', 'selection'], [], other).code, 'TASK_RECEIPT_INVALID');
  project.git('checkout', '-qb', 'other');
  assert.equal(project.cli('finish', 'selection').rule_verification.receipt_state, 'stale');
});

test('核验中代码发生变化则保留原检查点，恢复后可重试且保留人工稿', t => {
  const project = fixture(t);
  project.write('manual.md', '人工样稿\n');
  project.start();
  project.write('warehouse.test.mjs', testFile + `import { appendFileSync } from 'node:fs';
appendFileSync('warehouse.mjs', '\\n// 运行期间的外部变更');
`);
  const attempt = project.submit('recover', 0);
  const blocked = project.cli(...attempt);
  assert.equal(blocked.code, 'TASK_RULE_EVIDENCE_STALE');
  assert.equal(project.cli('finish', 'selection').checkpoint, 0);
  project.write('warehouse.test.mjs', testFile);
  project.write('warehouse.mjs', policy + 'export const selectionLabel = "整单确认";\n');
  const recovered = project.cli(...attempt);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.checkpoint, 1);
  assert.deepEqual(project.cli(...attempt), recovered);
  assert.equal(readFileSync(join(project.root, 'manual.md'), 'utf8'), '人工样稿\n');
});

test('发布正式收据前注入文件写入失败，原尝试可安全恢复', t => {
  const project = fixture(t);
  project.write('.git/info/exclude', '/local-fault.mjs\n');
  project.write('local-fault.mjs', `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const link = fs.link;
fs.link = async (source, target) => {
  if (String(target).includes('checkpoints')) throw Object.assign(new Error('模拟在收据生效前中断'), { code: 'EIO' });
  return link(source, target);
};
syncBuiltinESMExports();`);
  project.start();
  project.write('warehouse.mjs', policy + 'export const selectionLabel = "整单确认";\n');
  const args = project.submit('recover', 0);
  const interrupted = project.invoke(args, ['--import', pathToFileURL(join(project.root, 'local-fault.mjs')).href]);
  assert.equal(interrupted.code, 'TASK_ENVIRONMENT_BLOCKED');
  assert.match(interrupted.message, /模拟在收据生效前中断/);
  assert.equal(project.cli('finish', 'selection').checkpoint, 0);
  const finished = project.cli(...args);
  assert.equal(finished.status, 'completed');
  assert.deepEqual(project.cli(...args), finished);
  assert.equal(readdirSync(join(project.root, '.product-docs/tasks/selection/checkpoints')).length, 1);
});

test('整单确认逐项核验原仓、存储用途、库存、预占与锁后复核', t => {
  const project = fixture(t);
  // 只用虚构的整单确认流程，拒绝条件分别触发。
  const submitPolicy = `export function confirm({ sameWarehouse, storage, stock, reserved }, readUnderLock) {
  return sameWarehouse && storage && !stock && !reserved && !readUnderLock().reserved;
}
`;
  const examples = [
    ['origin', '跨仓', '{ sameWarehouse: false }', 'false'],
    ['storage', '非普通存储位', '{ storage: false }', 'false'],
    ['stock', '已有库存', '{ stock: true }', 'false'],
    ['reservation', '已有预占', '{ reserved: true }', 'false'],
    ['locked', '锁定后出现预占', '{}', 'true'],
  ];
  project.write('confirm.mjs', submitPolicy);
  project.write('confirm.test.mjs', `import assert from 'node:assert/strict';
import test from 'node:test';
import { confirm } from './confirm.mjs';
const eligible = { sameWarehouse: true, storage: true, stock: false, reserved: false };
test('空闲普通库位允许确认', () => assert.equal(confirm(eligible, () => ({ reserved: false })), true));
` + examples.map(([, name, override, locked]) =>
    `test('${name}拒绝确认', () => assert.equal(confirm({ ...eligible, ...${override} }, () => ({ reserved: ${locked} })), false));`).join('\n'));
  project.git('add', 'confirm.mjs', 'confirm.test.mjs');
  project.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '完整确认基线');
  const rules = examples.map(([id, name]) => ({ ...project.reservation, id, paths: ['confirm.mjs'], tests: [
    { path: 'confirm.test.mjs', name: '空闲普通库位允许确认', kind: 'positive' },
    { path: 'confirm.test.mjs', name: name + '拒绝确认', kind: 'negative' },
  ] }));
  const baseline = project.start(rules);
  assert.equal(baseline.scope.rule_verification.rules.length, 5);
  project.write('confirm.mjs', submitPolicy.replace(' && !reserved', ''));
  const rejected = project.cli(...project.submit('removed', 0));
  assert.equal(rejected.status, 'needs_agent');
  assert.deepEqual(rejected.rule_verification.rules.map(({ id, outcome }: { id: string; outcome: string }) => [id, outcome]),
    examples.map(([id]) => [id, id === 'reservation' ? 'regression' : 'preserved']));
  project.write('confirm.mjs', submitPolicy + 'export const selectionLabel = "目标库位";\n');
  const repaired = project.cli(...project.submit('repaired', 1));
  assert.equal(repaired.status, 'completed');
  assert.deepEqual(repaired.rule_verification.rules.map(({ id, outcome }: { id: string; outcome: string }) => [id, outcome]),
    examples.map(([id]) => [id, 'preserved']));
});

test('缺少变化授权不能固定为获准改变，自动通过也不能代替必要的真实运行', t => {
  const project = fixture(t);
  assert.equal(project.start([{ ...project.reservation, intent: 'change' }]).code, 'TASK_RULE_PLAN_INVALID');
  project.start([{ ...project.reservation, runtime_required: true }]);
  project.write('warehouse.mjs', policy + 'export const selectionLabel = "整单确认";\n');
  const result = project.cli(...project.submit('runtime', 0));
  assert.equal(result.status, 'needs_agent');
  const rule = result.rule_verification.rules[0];
  assert.ok(rule.tests.every((item: { actual: string }) => item.actual === 'pass'));
  assert.equal(rule.outcome, 'insufficient');
  assert.equal(rule.business_runtime, 'required_pending');
});

test('同文件中出现未登记的失败时，已执行的规则仍单列结果，任务保持待查', t => {
  const project = fixture(t);
  project.start();
  project.write('warehouse.test.mjs', testFile + "test('其他入口失败', () => assert.fail('模拟回归'));\n");
  const result = project.cli(...project.submit('unknown-failure', 0));
  assert.equal(result.status, 'needs_agent');
  assert.equal(result.rule_verification.rules[0].outcome, 'preserved');
  assert.deepEqual(result.rule_verification.unexpected_test_failures, ['warehouse.test.mjs']);
  assert.ok(result.pending.some(({ code }: { code: string }) => code === 'TASK_RULE_TEST_RUN_FAILED'));
});
