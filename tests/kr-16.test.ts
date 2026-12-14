import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/schema/knowledge.ts';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const entry = process.env.KR16_ENTRY ? resolve(process.env.KR16_ENTRY)
  : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const policy = 'export const confirm = ({ reserved }) => !reserved;\n';
const testFile = `import assert from 'node:assert/strict';
import test from 'node:test';
import { confirm } from './warehouse.mjs';
test('空闲库位允许确认', () => assert.equal(confirm({ reserved: false }), true));
test('预占库位拒绝确认', () => assert.equal(confirm({ reserved: true }), false));
`;
const clock = 'data:text/javascript,' + encodeURIComponent(
  "globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['2026-12-13T12:00:00Z'])); } };");
const seal = <T extends object>({ digest: _original, ...body }: T & { digest?: string }) => ({ ...body, digest: digest(body) });

function fixture(t: TestContext, options: { questions?: object[]; runtimeRequired?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), '开发收据复核 '));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, '项目');
  const trust = join(directory, 'authorized.json');
  const evaluations = join(directory, 'evaluations.json');
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path: string, value: string) => writeFileSync(resolve(root, path), value, 'utf8');
  const input = (name: string, value: object) => write('.product-docs/inputs/task-' + name + '.json', JSON.stringify(value));
  const cli = (args: string[], authority: string | null = trust, cwd = root) => {
    const env = { ...process.env };
    delete env.ONTOWICK_RECEIPT_TRUST;
    if (authority) env.ONTOWICK_RECEIPT_TRUST = authority;
    env.ONTOWICK_EVALUATION_TRUST = evaluations;
    const result = spawnSync(process.execPath, ['--import', clock, entry, ...args, '--json'],
      { cwd, env, encoding: 'utf8', timeout: 45000 });
    assert.ok(result.status !== null, String(result.error));
    return { exit: result.status, report: JSON.parse(result.stdout || result.stderr) };
  };
  const commit = (message: string) => {
    git('add', '--all');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  write('.git/info/exclude', '/.product-docs/\n');
  write('warehouse.mjs', policy);
  write('warehouse.test.mjs', testFile);
  let base = commit('规则基线');
  git('checkout', '-q', '--detach', base);
  const scope = {
    goal: '修改整单确认', mode: 'change', purpose: 'development', paths: ['warehouse.mjs'],
    ...(options.questions ? { questions: options.questions } : {}),
    rule_verification: { version: 1, authorization: 'DEMO-16', rules: [{
      id: 'reservation', required: true, paths: ['warehouse.mjs'], intent: 'preserve', risk: 'high',
      ...(options.runtimeRequired ? { runtime_required: true } : {}),
      tests: [
        { path: 'warehouse.test.mjs', name: '空闲库位允许确认', kind: 'positive' },
        { path: 'warehouse.test.mjs', name: '预占库位拒绝确认', kind: 'negative' },
      ],
    }] },
  };
  const { goal, ...request } = scope;
  const start = () => {
    input('confirm', request);
    const result = cli(['context', goal, '--task-id', 'confirm']).report;
    assert.deepEqual(result.scope, scope);
    return result;
  };
  let originalFinish: unknown;
  const finish = (attempt: string, checkpoint: number) => {
    input('confirm.' + attempt, { checkpoint, status: 'completed', summary: '开发收尾' });
    const report = cli(['finish', 'confirm', '--attempt', attempt]).report;
    originalFinish = structuredClone(report);
    return report;
  };
  const receipt = (tested_commit: string, finish: object) => input('confirm.ci', { version: 1, tested_commit, finish });
  const grant = (tested_commit: string, overrides: object = {}, path = trust) => {
    write(path, JSON.stringify({
      version: 1, task_id: 'confirm', status: 'active', base_commit: base, tested_commit,
      scope_sha256: digest(scope), node_version: process.version,
      receipt_sha256: digest({ version: 1, tested_commit, finish: originalFinish }),
      test_sha256: { 'warehouse.test.mjs': createHash('sha256').update(testFile).digest('hex') },
      ...overrides,
    }));
  };
  const check = (sha: string, authority: string | null = trust, cwd = root) =>
    cli(['check-receipt', 'confirm', '--commit', sha], authority, cwd);
  const cleanCheckout = () => {
    const checkout = join(directory, '干净检出');
    git('clone', '--quiet', '--no-hardlinks', '--config', 'core.autocrlf=false', root, checkout);
    mkdirSync(join(checkout, '.product-docs/inputs'), { recursive: true });
    write(join(checkout, '.git/info/exclude'), '/.product-docs/\n');
    cpSync(join(root, '.product-docs/inputs/task-confirm.ci.json'), join(checkout, '.product-docs/inputs/task-confirm.ci.json'));
    return checkout;
  };
  const freezeBase = () => { base = commit('锁定已评测依据'); };
  return { root, git, write, commit, start, finish, receipt, grant, check, scope, cli, freezeBase, evaluations, cleanCheckout };
}

test('本机收尾默认可用，受控复核须显式授权，正确收据可跨干净检出重复执行', t => {
  const p = fixture(t);
  p.start();
  p.write('warehouse.mjs', policy + 'export const label = "整单确认";\n');
  const finish = p.finish('review', 0);
  assert.equal(finish.status, 'completed');
  const sha = p.commit('已复核改动');
  p.receipt(sha, finish);
  p.grant(sha);
  assert.equal(p.check(sha, null).report.code, 'CI_RECEIPT_AUTHORITY_REQUIRED');
  p.grant(sha, {}, join(p.root, '.product-docs/in-project.json'));
  assert.equal(p.check(sha, join(p.root, '.product-docs/in-project.json')).report.code, 'CI_RECEIPT_AUTHORITY_REQUIRED');
  const checkout = p.cleanCheckout();
  const checked = p.check(sha, undefined, checkout);
  assert.equal(checked.exit, 0, JSON.stringify(checked.report));
  assert.equal(checked.report.tested_commit, sha);
  assert.equal(checked.report.verification.rules[0].tests[1].exit_code, 0);
  assert.deepEqual(p.check(sha, undefined, checkout), checked);
});

test('提交前移除预占、跳过拒绝测试或伪造自动通过，复跑仍给出逐项证据', t => {
  const p = fixture(t);
  p.start();
  p.write('warehouse.mjs', 'export const confirm = () => true;\n');
  const failed = p.finish('failed', 0);
  assert.equal(failed.status, 'needs_agent');
  const forged = structuredClone(failed);
  forged.status = 'completed';
  forged.rule_verification.rules[0].outcome = 'preserved';
  Object.assign(forged.rule_verification.rules[0].tests[1], { actual: 'pass', exit_code: 0 });
  const base = p.git('rev-parse', 'HEAD');
  const broken = p.commit('缺少预占判断');
  p.grant(broken, { receipt_sha256: digest({ version: 1, tested_commit: broken, finish: forged }) });
  p.receipt(broken, forged);
  const regression = p.check(broken);
  assert.equal(regression.exit, 1);
  assert.equal(regression.report.code, 'CI_RECEIPT_CHECKS_FAILED');
  assert.equal(regression.report.verification.rules[0].tests[1].actual, 'fail');
  assert.equal(regression.report.verification.rules[0].tests[1].exit_code, 1);

  p.git('checkout', '-q', '--detach', base);
  const skippedTest = testFile.replace("test('预占", "test.skip('预占");
  p.write('warehouse.test.mjs', skippedTest);
  const skipped = p.commit('跳过拒绝测试');
  p.grant(skipped);
  p.receipt(skipped, forged);
  assert.equal(p.check(skipped).report.code, 'CI_RECEIPT_TEST_NOT_AUTHORIZED');
  p.grant(skipped, { test_sha256: { 'warehouse.test.mjs': createHash('sha256').update(skippedTest).digest('hex') } });
  const replay = p.check(skipped);
  assert.equal(replay.exit, 1);
  assert.equal(replay.report.code, 'CI_RECEIPT_CHECKS_FAILED');
  assert.equal(replay.report.verification.rules[0].tests[1].actual, 'skipped');
  assert.equal(replay.report.verification.rules[0].tests[1].exit_code, 0);

  p.git('checkout', '-q', '--detach', base);
  p.write('warehouse.mjs', policy + 'export const label = "恢复预占检查";\n');
  const repaired = p.finish('repaired', 1);
  assert.equal(repaired.status, 'completed');
  const fixed = p.commit('保持预占拒绝并更新提示');
  p.grant(fixed);
  p.receipt(fixed, repaired);
  assert.equal(p.check(fixed).exit, 0);
});

test('缺少观察、修改范围、换成同一文件树的另一提交和撤权均拒绝，恢复后可复跑', t => {
  const p = fixture(t);
  p.start();
  p.write('warehouse.mjs', policy + 'export const label = "整单确认";\n');
  const finish = p.finish('review', 0);
  const sha = p.commit('待复核');
  p.grant(sha);
  const missing = structuredClone(finish);
  missing.rule_verification.rules[0].tests.pop();
  p.receipt(sha, missing);
  p.grant(sha, { receipt_sha256: digest({ version: 1, tested_commit: sha, finish: missing }) });
  assert.equal(p.check(sha).report.code, 'CI_RECEIPT_EVIDENCE_MISMATCH');
  p.grant(sha);
  p.receipt(sha, { ...finish, project: { ...finish.project, worktree_id: '仿造来源' } });
  assert.equal(p.check(sha).report.code, 'CI_RECEIPT_EVIDENCE_MISMATCH');
  p.receipt(sha, { ...finish, scope: { ...p.scope, paths: [] } });
  assert.equal(p.check(sha).report.code, 'CI_RECEIPT_SCOPE_MISMATCH');
  p.receipt(sha, finish);
  p.grant(sha, { status: 'revoked' });
  assert.equal(p.check(sha).report.code, 'CI_RECEIPT_AUTHORITY_INACTIVE');
  p.grant(sha);
  p.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', '同文件树的新提交');
  const different = p.git('rev-parse', 'HEAD');
  assert.equal(p.git('rev-parse', different + '^{tree}'), p.git('rev-parse', sha + '^{tree}'));
  assert.equal(p.check(sha).report.code, 'CI_RECEIPT_COMMIT_MISMATCH');
  assert.equal(p.check(different).report.code, 'CI_RECEIPT_COMMIT_MISMATCH');
  p.grant(different);
  assert.equal(p.check(different).report.code, 'CI_RECEIPT_COMMIT_MISMATCH');
  p.git('checkout', '-q', '--detach', sha);
  p.grant(sha);
  p.write('warehouse.mjs', 'export const confirm = () => true;\n');
  assert.equal(p.check(sha).report.code, 'CI_RECEIPT_CHECKOUT_DIRTY');
  p.git('restore', 'warehouse.mjs');
  assert.equal(p.check(sha).exit, 0);
});

test('需要运行观察时，两条自动用例都通过仍保留业务待验，未知改动也单独列出', t => {
  const p = fixture(t, { runtimeRequired: true });
  p.start();
  p.write('warehouse.mjs', policy + 'export const label = "整单确认";\n');
  p.write('new-entry.mjs', 'export const changed = true;\n');
  const finish = p.finish('review', 0);
  assert.equal(finish.status, 'needs_agent');
  const sha = p.commit('仍需核查运行行为');
  p.grant(sha);
  p.receipt(sha, finish);
  const checked = p.check(sha);
  assert.equal(checked.exit, 1);
  assert.equal(checked.report.code, 'CI_RECEIPT_CHECKS_FAILED');
  assert.deepEqual(checked.report.verification.unmapped_paths, ['new-entry.mjs']);
  const rule = checked.report.verification.rules[0];
  assert.equal(rule.business_runtime, 'required_pending');
  assert.equal(rule.native_host, 'pending');
  assert.ok(rule.tests.every((item: { exit_code: number; actual: string }) => item.exit_code === 0 && item.actual === 'pass'));
});

test('V14 独立评测发现误放或撤回授权后，旧开发收据不能绕过当前状态', t => {
  const [scopeReport, runtimeReport] = reliability.scope_reports;
  const question = { id: 'SOURCE', purpose: 'development', text: '核对确认入库规则', lookup: knowledge.inventory[0].key, domain: 'wms',
    checks: { report: scopeReport.id, action: reliability.checks[0].action, phase: 'confirm',
      conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' } } };
  const p = fixture(t, { questions: [question] });
  const { baseline } = reliability;
  const evaluated = seal({ ...reliability.evaluations[0], status: 'validated', adjudicator: '独立裁定人', limits: ['虚构示例'] });
  const { id, revision, digest: hash } = evaluated;
  const questionPin = scopeReport.inventory.questions;
  const scoped = seal({ ...scopeReport, evaluation: { id, revision, digest: hash },
    inventory: { independence: 'independent', candidates: questionPin, expected: questionPin, questions: questionPin } });
  const runtime = seal({ ...runtimeReport, inventory: scoped.inventory });
  const bundle = seal({ ...reliability, scope_reports: [scoped, runtime], evaluations: [evaluated] });
  mkdirSync(join(p.root, 'docs/knowledge/reliability'), { recursive: true });
  p.write('.product-docs/inputs/knowledge.json', JSON.stringify(knowledge));
  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(p.root, 'receipt-rule.ts'));
  assert.equal(p.cli(['knowledge', 'save']).report.digest, baseline.digest);
  p.write('docs/knowledge/reliability/0000000000000001.json', JSON.stringify(bundle));
  const publish = (report: unknown) => p.write(p.evaluations, JSON.stringify({
    version: 1, entries: [{ baseline, scope_digest: digest([scopeReport.scope, reliability.risks[0]]), report }],
  }));
  publish(evaluated);
  p.freezeBase();
  const opening = p.start();
  assert.equal(opening.questions[0].confidence.may_rely_on_scope, true, JSON.stringify(opening.questions[0].confidence));
  p.write('warehouse.mjs', policy + 'export const label = "整单确认";\n');
  const finish = p.finish('review', 0);
  assert.equal(finish.status, 'completed');
  const sha = p.commit('旧收据已经通过的提交');
  p.grant(sha);
  p.receipt(sha, finish);
  assert.equal(p.check(sha).exit, 0);
  const suspended = seal({ ...evaluated, status: 'suspended', revision: 2,
    statistics: { ...evaluated.statistics, critical_false_accepts: 1 } });
  publish(suspended);
  assert.equal(p.check(sha).report.code, 'TASK_EVALUATION_SUSPENDED');
  const replacement = seal({ ...evaluated, revision: 3, supersedes: { id: suspended.id, revision: suspended.revision, digest: suspended.digest } });
  const updated = seal({ ...scoped, evaluation: { id: replacement.id, revision: replacement.revision, digest: replacement.digest } });
  p.write('docs/knowledge/reliability/0000000000000001.json', JSON.stringify(seal({
    ...bundle, scope_reports: [updated, runtime], evaluations: [replacement],
  })));
  // 独立评测恢复了范围，之前的 CI 收据仍固定在当时采用的报告。
  const newer = p.commit('登记替代评测报告');
  p.grant(newer);
  p.receipt(newer, finish);
  publish(replacement);
  assert.equal(p.check(newer).report.code, 'TASK_EVALUATION_VERSION_CHANGED');
  rmSync(p.evaluations);
  assert.equal(p.check(newer).report.code, 'TASK_EVALUATION_REVIEW');
});
