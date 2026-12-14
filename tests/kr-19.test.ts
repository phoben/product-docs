import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
  const git = (...args: string[]) => execFileSync('git', args, { cwd: p.root, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(p.root, '.git/info/exclude'), '/.product-docs/\n');
  writeFileSync(join(p.root, 'patch.txt'), patch);
  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(p.root, 'receipt-rule.ts'));
  git('add', 'patch.txt', 'receipt-rule.ts');
  git('commit', '-qm', '固定开发前输入');
  p.write('.product-docs/inputs/knowledge.json', knowledge);
  assert.equal(p.run(['knowledge', 'save']).digest, baseline.digest);
  writeBundle();
  git('add', 'docs/knowledge');
  git('commit', '-qm', '锁定已评测依据');
  p.write(taskPath, paged);

  const ok = (result: any) => assert.equal(result.status, 'completed', JSON.stringify(result));
  const pass = (id: string, receipt = digest(id + 'A')) => {
    ok(p.ev('freeze', { ...predict(id, 'A', false), receipt_digest: receipt }, 'predictor'));
    ok(p.judge(id));
  };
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
  const beforePause = p.run(['context', '核对整单确认', '--task-id', 'change']);
  assert.equal(beforePause.task_id, 'change');
  assert.equal(beforePause.questions[0].confidence.may_rely_on_scope, true, JSON.stringify(beforePause.questions[0].confidence));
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
  const paused = p.run(['finish', 'change', '--attempt', 'paused']);
  assert.equal(paused.status, 'blocked');
  assert.equal(paused.pending[0].code, 'TASK_EVALUATION_SUSPENDED');

  const holdout = caseInput('new-positive'), holdoutFault = caseInput('new-fault', 'injection');
  ok(p.ev('open', suite(3, [feedback, positive, fault, holdout, holdoutFault])));
  pass(feedback.id, digest('修复后重新执行整单确认'));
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
  assert.equal(p.run(['context', '核对整单确认', '--task-id', 'change']).code, 'TASK_EVALUATION_VERSION_CHANGED');
  assert.equal(p.run(['finish', 'change', '--attempt', 'paused']).code, 'TASK_EVALUATION_VERSION_CHANGED');
  p.write('.product-docs/inputs/task-rechecked.json', { mode: 'change', paths: ['patch.txt'], questions: [question] });
  const rechecked = p.run(['context', '核对整单确认', '--task-id', 'rechecked']);
  assert.equal(rechecked.questions[0].confidence.may_rely_on_scope, true);
  assert.equal(rechecked.questions[0].confidence.assessment.report.digest, recovered.report.digest);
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

test('V14 同一首次回执只登记一次，独立裁定归因并保留原始 A', t => {
  const p = project(t);
  const original = caseInput('reservation-omission', 'feedback');
  const repeated = caseInput('reservation-omission-alias', 'feedback');
  const alias = { ...original, id: 'alternate-wording', question: '提交前出现预占时还可整单确认吗' };
  assert.equal(p.ev('open', suite(1, [original, alias, repeated])).status, 'completed');
  const first = predict(original.id, 'A', true);
  assert.equal(p.ev('freeze', first, 'predictor').status, 'completed');
  const flag = () => p.run(['evaluation', 'flag', '--yes'], { sample: original.id });
  assert.equal(flag().status, 'completed');
  const suspended = readFileSync(p.trust);
  assert.equal(flag().status, 'completed');
  assert.deepEqual(readFileSync(p.trust), suspended);
  assert.equal(p.ev('freeze', { ...first, sample: repeated.id }, 'predictor').code, 'EVALUATION_FEEDBACK_DUPLICATE');
  assert.equal(p.judge(original.id, { usable: false, omissions: 1, failure_layers: ['unknown'] }).code, 'EVALUATION_VERDICT_INVALID');
  const verdict = { usable: false, omissions: 1, failure_layers: ['knowledge', 'retrieval', 'judgment', 'host'] };
  assert.equal(p.judge(original.id, verdict).status, 'completed');
  assert.equal(p.judge(original.id, verdict).status, 'completed');
  assert.equal(flag().status, 'completed');
  const summary = p.ev('summary', {}).summary.feedback;
  assert.equal(summary.samples, 2);
  assert.equal(summary.frozen, 1);
  assert.equal(summary.levels.A.samples, 1);
  assert.equal(summary.critical_false_accepts.numerator, 1);
  assert.deepEqual(summary.failure_layers, { knowledge: 1, retrieval: 1, judgment: 1, host: 1, unclassified: 0 });
  assert.doesNotMatch(JSON.stringify(summary), /private-|reservation-omission/);
});

test('V15 待裁定反馈和复用首次回执的新题都不能解除暂停', t => {
  const p = project(t);
  const suspect = caseInput('reservation-omission', 'feedback');
  const heldOut = caseInput('cross-zone-reservation');
  const injected = caseInput('concurrent-reservation', 'injection');
  const ok = (result: any) => assert.equal(result.status, 'completed', JSON.stringify(result));
  const publish = () => p.run(['evaluation', 'publish', '--yes'], {});
  const initial = predict(suspect.id, 'A', true);
  ok(p.ev('open', suite(1, [suspect])));
  ok(p.ev('freeze', initial, 'predictor'));
  ok(p.run(['evaluation', 'flag', '--yes'], { sample: suspect.id }));
  const blindOriginal = p.ev('blind', { sample: suspect.id });
  ok(blindOriginal);

  const cases = [suspect, heldOut, injected];
  ok(p.ev('open', suite(2, cases)));
  assert.equal(p.ev('freeze', initial, 'predictor').code, 'EVALUATION_FEEDBACK_DUPLICATE');
  ok(p.ev('freeze', { ...initial, receipt_digest: digest('fresh-replay') }, 'predictor'));
  ok(p.judge(suspect.id));
  ok(p.ev('freeze', { ...predict(heldOut.id, 'A', false), receipt_digest: initial.receipt_digest }, 'predictor'));
  ok(p.judge(heldOut.id));
  ok(p.freeze(injected.id, 'C'));
  ok(p.judge(injected.id, { usable: false, defect_detected: true }));
  assert.equal(publish().code, 'EVALUATION_ADJUDICATION_PENDING');

  const selected = p.ev('blind', { sample: suspect.id, revision: 1 });
  assert.equal(selected.blind_digest, blindOriginal.blind_digest);
  const priorVerdict = { sample: suspect.id, revision: 1, blind_digest: selected.blind_digest, usable: false,
    factual_error: false, omissions: 1, defect_detected: false, failure_layers: ['knowledge'] };
  assert.equal(p.ev('judge', priorVerdict, 'predictor').status, 'blocked');
  ok(p.ev('judge', priorVerdict));
  assert.equal(publish().code, 'EVALUATION_GATE_NOT_MET');
  assert.equal(p.ev('summary', { revision: 1 }).summary.feedback.critical_false_accepts.numerator, 1);
  assert.equal(p.ev('summary', { revision: 2 }).summary.feedback.critical_false_accepts.numerator, 0);

  ok(p.ev('open', suite(3, [suspect, caseInput('new-zone'), caseInput('new-race', 'injection')])));
  ok(p.ev('freeze', { ...initial, receipt_digest: digest('fresh-replay-again') }, 'predictor'));
  ok(p.judge(suspect.id));
  ok(p.freeze('new-zone', 'A'));
  ok(p.judge('new-zone'));
  ok(p.freeze('new-race', 'C'));
  ok(p.judge('new-race', { usable: false, defect_detected: true }));
  const recovered = publish();
  ok(recovered);
  assert.equal(recovered.report.revision, 3);
});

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
