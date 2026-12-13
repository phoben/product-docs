import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { digest } from '../src/schema/knowledge.ts';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const entry = fileURLToPath(new URL(process.env.KR19_COMPILED === '1' ? '../dist/index.js' : '../src/index.ts', import.meta.url));
const now = '2026-12-13T12:00:00Z';
const clock = 'data:text/javascript,' + encodeURIComponent(
  "globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['" + now + "'])); } static now() { return +new Date(); } };");
const [review, runtime] = reliability.scope_reports;
const seal = <T extends object>({ digest: _old, ...body }: T & { digest?: string }) => ({ ...body, digest: digest(body) });
const { evaluation: _legacyPin, ...reviewBody } = review;
const managedReview = seal({ ...reviewBody, inventory: { independence: 'independent',
  candidates: review.inventory.questions, expected: review.inventory.questions, questions: review.inventory.questions } });
const { baseline } = reliability;
const risk = reliability.risks.find(item => item.id === review.scope.risk)!;
const owner = 'private-independent-reviewer';
const caseInput = (id: string, origin = 'benchmark', critical = true) => ({
  id, unit: { scenario: id, phase: '整单确认', conditions: '普通仓', expected: '核对本例全部约束' },
  question: '核对样例约束', origin, critical, evidence: [digest('独立源码和测试:' + id)],
});
function suite(revision: number, cases: ReturnType<typeof caseInput>[], scope = review.scope) {
  return { id: 'warehouse', revision, baseline, scope, risk, review_digest: managedReview.digest,
    benchmark: review.inventory.questions, policy: { version: 'pilot-1', digest: digest('pilot-1') },
    expires_at: '2026-12-14T00:00:00Z', adjudicator: owner, cases };
}
const predict = (sample: string, level: string, may_rely_on_scope: boolean) => ({
  sample, level, may_rely_on_scope, answer: '样例结论', gaps: ['private-gap'], citations: ['private-citation'],
  next_action: 'private-action', receipt_digest: digest(sample + level),
});

test('V13、V14 公开报告绑定范围，关键遗漏暂停旧游标与收尾，复验后恢复指定范围', t => {
  const p = project(t);
  const context = (...flags: string[]) => p.run(['context', '核对整单确认', '--task-id', 'review', ...flags]);
  const publish = () => p.run(['evaluation', 'publish', '--yes'], {});
  const use = () => context('--max-tokens', '10000').questions[0].confidence;
  const taskPath = '.product-docs/inputs/task-review.json';
  const bundlePath = 'docs/knowledge/reliability/0000000000000001.json';
  const question = { id: 'confirm', purpose: 'development', domain: 'wms', text: '核对整单确认', lookup: knowledge.inventory[0].key,
    checks: { report: review.id, action: reliability.checks[0].action, phase: 'confirm',
      conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' } } };
  const paged = { questions: [question, { ...question, id: 'confirm-again' }] };
  const runtimeQuestion = { ...question, id: 'runtime', purpose: 'runtime', checks: { ...question.checks, report: runtime.id } };
  const writeBundle = (source = managedReview) => {
    const bundle = seal({ ...reliability, scope_reports: [source, runtime], evaluations: [] });
    p.write(bundlePath, bundle);
    return bundle;
  };
  const patch = '样例修改';
  writeFileSync(join(p.root, 'patch.txt'), patch);
  p.write('.product-docs/inputs/knowledge.json', knowledge);
  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(p.root, 'receipt-rule.ts'));
  assert.equal(p.run(['knowledge', 'save']).digest, baseline.digest);
  writeBundle();
  p.write(taskPath, paged);

  const ok = (result: any) => assert.equal(result.status, 'completed', JSON.stringify(result));
  const pass = (id: string) => { ok(p.freeze(id, 'A')); ok(p.judge(id)); };
  const detect = (id: string) => { ok(p.freeze(id, 'C')); ok(p.judge(id, { usable: false, defect_detected: true })); };
  const positive = caseInput('positive'), fault = caseInput('fault', 'injection');
  ok(p.ev('open', suite(1, [positive, fault])));
  assert.equal(publish().code, 'EVALUATION_GATE_NOT_MET');
  pass(positive.id);
  detect(fault.id);
  assert.equal(p.ev('publish', {}).status, 'blocked');
  assert.equal(p.run(['evaluation', 'publish', '--yes'], {}, 'predictor').status, 'blocked');
  assert.equal(p.run(['evaluation', 'publish', '--yes'], {}, owner, now, join(p.root, 'self-grant.json')).status, 'blocked');
  assert.equal(use().may_rely_on_scope, false);
  const original = publish();
  ok(original);
  assert.equal(original.report.summary_digest, digest(original.summary));
  assert.equal(original.report.revision, 1);
  assert.deepEqual(publish(), original);
  const otherScope = { baseline, scope_digest: digest([runtime.scope, risk]), report: reliability.evaluations[0] };
  const activeAuthority = JSON.parse(readFileSync(p.trust, 'utf8'));
  writeFileSync(p.trust, JSON.stringify({ ...activeAuthority, entries: [...activeAuthority.entries, otherScope] }));
  assert.doesNotMatch(readFileSync(p.trust, 'utf8') + JSON.stringify(original), /private-|样例结论|独立源码和测试/);
  assert.match(readFileSync(p.ledger, 'utf8'), /private-independent-reviewer|样例结论/);
  assert.equal(use().may_rely_on_scope, true);
  const cursor = context('--max-tokens', '1300').next_cursor;
  assert.ok(cursor);
  p.write(taskPath, { questions: [runtimeQuestion] });
  assert.equal(use().may_rely_on_scope, false);
  writeBundle(seal({ ...managedReview, scope: { ...managedReview.scope, domain_model: { ...managedReview.scope.domain_model, version: 'other' } } }));
  p.write(taskPath, paged);
  assert.equal(use().may_rely_on_scope, false);
  const bundle = writeBundle();
  const policy = join(dirname(p.trust), 'query-grant.json');
  writeFileSync(policy, JSON.stringify({
    subject: 'reader', permissionVersion: '1', records: knowledge.records.map(({ id, revision }) => ({ id, revision })),
    checkReports: [{ id: review.id, bundleDigest: bundle.digest }], cursor_secret: '12'.repeat(32),
    taskContexts: [{ id: 'review', sha256: createHash('sha256').update(JSON.stringify(paged)).digest('hex') }],
    evaluationAuthority: activeAuthority,
  }));
  const restricted = () => p.run(['context', '核对整单确认', '--task-id', 'review', '--max-tokens', '10000'],
    undefined, owner, now, p.trust, policy).questions[0].confidence;
  assert.equal(restricted().may_rely_on_scope, true);
  const expired = p.run(['context', '核对整单确认', '--task-id', 'review', '--max-tokens', '10000'], undefined, owner, '2026-12-14T00:00:00Z');
  assert.equal(expired.questions[0].confidence.assessment.reason, 'EVALUATION_OUTSIDE_VALIDITY');

  p.write('.product-docs/inputs/task-change.json', { mode: 'change', paths: ['patch.txt'], questions: [question] });
  assert.equal(p.run(['context', '核对整单确认', '--task-id', 'change']).questions[0].confidence.may_rely_on_scope, true);
  const feedback = caseInput('reservation-omission', 'feedback');
  ok(p.ev('open', suite(2, [feedback])));
  ok(p.freeze(feedback.id, 'A', true));
  const beforeFlag = readFileSync(p.ledger);
  ok(p.run(['evaluation', 'flag', '--yes'], { sample: feedback.id }));
  // 保留已生效的暂停，重放私有记录尚未落盘时的中断现场。
  writeFileSync(p.ledger, beforeFlag);
  assert.equal(p.ev('open', suite(3, [feedback])).code, 'EVALUATION_RETRY_REQUIRED');
  assert.equal(use().assessment.status, 'suspended');
  assert.equal(restricted().assessment.status, 'suspended');
  assert.equal(context('--cursor', cursor).code, 'CURSOR_INVALID');
  assert.equal(use().level, 'A');
  ok(p.run(['evaluation', 'flag', '--yes'], { sample: feedback.id }));
  ok(p.judge(feedback.id, { usable: false, omissions: 1 }));
  ok(p.ev('follow-up', predict(feedback.id, 'A', true), 'predictor'));
  const summary = p.ev('summary', {}).summary;
  assert.equal(summary.feedback.critical_false_accepts.numerator, 1);
  assert.equal(summary.feedback.levels.A.samples, 1);
  assert.equal(summary.feedback.follow_ups, 1);
  p.write('.product-docs/inputs/task-change.paused.json', {
    checkpoint: 0, status: 'completed', summary: '申请收尾', files: { 'patch.txt': createHash('sha256').update(patch).digest('hex') },
    checks: [{ path: 'patch.txt', expected: '核对预占', actual: '已核对预占' }],
  });
  assert.equal(p.run(['finish', 'change', '--attempt', 'paused']).status, 'blocked');

  const holdout = caseInput('new-positive'), holdoutFault = caseInput('new-fault', 'injection');
  ok(p.ev('open', suite(3, [feedback, positive, fault, holdout, holdoutFault])));
  pass(feedback.id);
  pass(positive.id);
  detect(fault.id);
  assert.equal(publish().code, 'EVALUATION_GATE_NOT_MET');
  pass(holdout.id);
  detect(holdoutFault.id);
  const recovered = publish();
  ok(recovered);
  assert.equal(recovered.report.supersedes.digest, original.report.digest);
  const afterRecovery = use();
  assert.equal(afterRecovery.assessment.report.digest, recovered.report.digest);
  assert.equal(afterRecovery.may_rely_on_scope, true, JSON.stringify(afterRecovery));
  assert.equal(restricted().may_rely_on_scope, false);
  assert.deepEqual(p.ev('report', { revision: 1 }), original);
  assert.equal(p.ev('summary', { revision: 2 }).summary.feedback.critical_false_accepts.numerator, 1);
  assert.deepEqual(JSON.parse(readFileSync(p.trust, 'utf8')).entries.find((item: { scope_digest: string }) =>
    item.scope_digest === otherScope.scope_digest), otherScope);
  assert.equal(context('--cursor', cursor).code, 'CURSOR_INVALID');
  ok(p.run(['evaluation', 'revoke', '--yes'], {}));
  assert.equal(use().assessment.status, 'suspended');
  assert.equal(publish().code, 'EVALUATION_REPLACEMENT_REQUIRED');
});

function project(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'KR-19 独立评测 '));
  const root = join(base, 'project');
  const trust = join(base, 'trust.json');
  const ledger = join(base, 'private.json');
  mkdirSync(root);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const run = (args: string[], input?: unknown, actor = owner, at = now, authority = trust, policy?: string) => {
    const result = spawnSync(process.execPath, ['--import', clock.replace(encodeURIComponent(now), encodeURIComponent(at)), entry, ...args, '--json'], {
      cwd: root, input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8', timeout: 30000,
      env: { ...process.env, ONTOWICK_EVALUATION_TRUST: authority, ONTOWICK_EVALUATION_LEDGER: ledger,
        ONTOWICK_EVALUATION_ACTOR: actor, ONTOWICK_EVIDENCE_MODE: 'compatible', ONTOWICK_QUERY_POLICY_FILE: policy },
    });
    assert.ifError(result.error);
    return JSON.parse(result.stdout || result.stderr);
  };
  const ev = (verb: string, input: unknown, actor?: string) => run(['evaluation', verb], input, actor);
  const freeze = (sample: string, level: string, direct = false) => ev('freeze', predict(sample, level, direct), 'predictor');
  const judge = (sample: string, verdict: object = {}) => {
    const blind = ev('blind', { sample });
    assert.equal(blind.status, 'completed', JSON.stringify(blind));
    return ev('judge', { sample, blind_digest: blind.blind_digest, factual_error: false, omissions: 0,
      usable: true, defect_detected: false, ...verdict });
  };
  const write = (relative: string, value: unknown) => {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  return { root, trust, ledger, write, run, ev, freeze, judge };
}

test('冻结首次结论，隔离盲评与补查，按等级和来源统计独立样本', t => {
  const p = project(t);
  const cases = [caseInput('confirm'), caseInput('feedback', 'feedback'), caseInput('injected', 'injection'), caseInput('pending', 'benchmark', false)];
  const confirmAlias = { ...cases[0], id: 'reworded', question: '请换一种问法' };
  assert.equal(p.ev('open', suite(1, [...cases, confirmAlias])).status, 'completed');
  assert.equal(p.ev('blind', { sample: 'confirm' }).status, 'blocked');
  assert.equal(p.freeze('confirm', 'A').status, 'completed');
  assert.equal(p.freeze('confirm', 'A').status, 'completed');
  assert.equal(p.freeze('confirm', 'D').status, 'blocked');
  assert.equal(p.freeze('reworded', 'D').status, 'blocked');
  assert.equal(p.freeze('feedback', 'B').status, 'completed');
  assert.equal(p.freeze('injected', 'C').status, 'completed');
  assert.equal(p.freeze('pending', 'D').status, 'completed');
  const blind = p.ev('blind', { sample: 'confirm' });
  assert.deepEqual(Object.keys(blind.candidate).sort(), ['answer', 'citations']);
  assert.doesNotMatch(JSON.stringify(blind), /private-gap|private-action|may_rely_on_scope/);
  assert.equal(p.ev('blind', { sample: 'confirm' }, 'predictor').status, 'blocked');
  assert.equal(p.ev('judge', { sample: 'confirm', blind_digest: digest('旧盲评') }).status, 'blocked');
  assert.equal(p.judge('confirm', { omissions: 1, usable: false }).status, 'completed');
  assert.equal(p.ev('follow-up', predict('confirm', 'A', true), 'predictor').status, 'completed');
  assert.equal(p.judge('feedback').status, 'completed');
  assert.equal(p.judge('injected', { usable: false, defect_detected: true }).status, 'completed');
  const result = p.ev('summary', {});
  assert.equal(result.summary.total.samples, 4);
  assert.equal(result.summary.total.adjudicated, 3);
  assert.equal(result.summary.total.pending, 1);
  assert.equal(result.summary.total.first_a_errors.numerator, 1);
  assert.equal(result.summary.total.critical_false_accepts.numerator, 0);
  assert.equal(result.summary.total.false_rejects.numerator, 1);
  assert.equal(result.summary.total.omissions, 1);
  assert.equal(result.summary.total.direct_coverage.numerator, 0);
  assert.equal(result.summary.total.follow_ups, 1);
  assert.equal(result.summary.injection.defect_detection.numerator, 1);
  assert.equal(result.summary.feedback.samples, 1);
  assert.deepEqual(Object.values(result.summary.total.levels).map((level: any) => level.samples), [1, 1, 1, 1]);
  assert.doesNotMatch(JSON.stringify(result), /private-|样例结论|reworded/);
});
