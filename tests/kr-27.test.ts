import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { calibrationSummary, parseCalibration } from '../src/core/knowledge/calibration.ts';
import type { Sample } from '../src/core/knowledge/evaluation-samples.ts';
import { digest } from '../src/schema/knowledge.ts';
import { assessEvaluation, reuseDecision } from '../src/core/knowledge/evaluation.ts';
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const policy = { version: 1, development_before: '2026-09-01T00:00:00Z', calibration_before: '2026-10-01T00:00:00Z',
  sampling_protocol: digest('独立同分布抽样方案') };
const now = Date.parse('2026-12-01T00:00:00Z');
type Outcome = { level: NonNullable<Sample['first']>['prediction']['level']; direct: boolean; usable: boolean };
function sample(id: string, project: string, observed_at: string, options: Outcome = { level: 'A', direct: true, usable: true }): Sample {
  return {
    key: digest(id),
    scenario: { id, unit: { scenario: id, phase: '确认', conditions: '普通仓', expected: '仍未预占' }, question: '能否确认',
      origin: 'benchmark', critical: true, evidence: [digest('来源' + id)],
      calibration: { project, observed_at, family: digest('同源场景' + id) } },
    first: { actor: '待评宿主', prediction: { sample: id, level: options.level, may_rely_on_scope: options.direct,
      answer: '样例答复', gaps: [], citations: [], next_action: '', receipt_digest: digest('首次回执' + id) } },
    verdict: { sample: id, blind_digest: digest('盲评' + id), usable: options.usable,
      factual_error: false, omissions: options.usable ? 0 : 1, defect_detected: false },
  };
}

const development = sample('旧题', '开发项目', '2026-08-20T00:00:00Z');
const fit = Array.from({ length: 30 }, (_, i) => sample('校准-' + i, '校准项目', '2026-09-20T00:00:00Z'));
const heldOut = (size: number) =>
  Array.from({ length: size }, (_, i) => sample('保留-' + i, '目标项目', '2026-10-20T00:00:00Z'));

test('保留题跨项目复用开发来源时拒绝登记，保留区内的同源改写只计一次', () => {
  const [held] = heldOut(1);
  const variant = structuredClone(held);
  variant.key = digest('改写');
  variant.scenario.id = '保留题改写';
  const data = [development, ...fit, held, variant];
  const parsed = parseCalibration(policy, data, '目标项目', now);
  assert.ok(parsed);
  const result = calibrationSummary(parsed, data);
  assert.equal(result.partitions.holdout, 1);
  assert.equal(result.variants_excluded, 1);
  const sameProject = structuredClone(fit[0]);
  sameProject.scenario.calibration!.project = '目标项目';
  assert.equal(parseCalibration(policy, [development, sameProject, held], '目标项目', now), undefined);
  held.scenario.evidence.push(development.scenario.evidence[0]);
  assert.equal(parseCalibration(policy, data, '目标项目', now), undefined);
});

test('在独立同分布的零失败样例中，298 次只能显示等级，299 次通过单侧上界门槛', () => {
  const run = (size: number) => {
    const samples = [development, ...fit, ...heldOut(size)];
    return calibrationSummary(parseCalibration(policy, samples, '目标项目', now)!, samples);
  };
  const tooFew = run(298);
  assert.equal(tooFew.direct_false_accepts.denominator, 298);
  assert.ok(tooFew.direct_false_accepts.upper_95! > 0.01);
  assert.equal(tooFew.display, undefined);
  const enough = run(299);
  assert.equal(enough.direct_false_accepts.denominator, 299);
  assert.ok(Math.abs(enough.direct_false_accepts.upper_95! - 0.009969146792899269) < 1e-12);
  assert.deepEqual(enough.display, { version: 1, probability: 0.96875, holdout_direct: 299 });
  assert.equal(enough.calibration_error_a, 0.03125);
  assert.equal(enough.risk_coverage[0].coverage.ratio, 1);
});

test('保留首次 A 级误判、实际错误放行和待裁定的独立分母', () => {
  const keep = heldOut(299);
  const bad = sample('误判拦下', '目标项目', '2026-10-20T00:00:00Z', { level: 'A', direct: false, usable: false });
  const pending = sample('尚未裁定', '目标项目', '2026-10-20T00:00:00Z');
  delete pending.verdict;
  const samples = [development, ...fit, ...keep, bad, pending];
  const report = calibrationSummary(parseCalibration(policy, samples, '目标项目', now)!, samples);
  assert.equal(report.first_a_errors.numerator, 1);
  assert.equal(report.first_a_errors.denominator, 300);
  assert.ok(Math.abs(report.first_a_errors.upper_95! - 0.01571455489158) < 1e-8);
  assert.equal(report.direct_false_accepts.numerator, 0);
  assert.equal(report.direct_false_accepts.denominator, 299);
  assert.equal(report.pending.holdout, 1);
  assert.equal(report.display, undefined);
  bad.first!.prediction.may_rely_on_scope = true;
  const escaped = calibrationSummary(parseCalibration(policy, samples, '目标项目', now)!, samples);
  assert.equal(escaped.first_a_errors.numerator, 1);
  assert.equal(escaped.direct_false_accepts.numerator, 1);
  assert.equal(escaped.direct_false_accepts.denominator, 300);
});

test('复验只能用未暴露的新保留题，重复回执也不能补足独立放行样本', () => {
  const samples = [development, ...fit, ...heldOut(299)];
  const parsed = parseCalibration(policy, samples, '目标项目', now)!;
  const old = structuredClone(samples.at(-1)!);
  old.first!.prediction.receipt_digest = digest('上轮回执');
  assert.equal(calibrationSummary(parsed, samples, [old]).reason, 'HOLDOUT_PREVIOUSLY_EXPOSED');
  samples.at(-1)!.first!.prediction.receipt_digest = samples.at(-2)!.first!.prediction.receipt_digest;
  const report = calibrationSummary(parsed, samples);
  assert.equal(report.direct_false_accepts.denominator, 297);
  assert.equal(report.display, undefined);
});

test('验证范围可显示 A 级概率，模型换代、领域漂移、过期或暂停时撤下', async () => {
  const { evaluation: _legacy, digest: _old, ...scopeReport } = reliability.scope_reports[0];
  const host = { id: 'codex', model: '模型-版本-1', guidance: { version: '1', digest: digest('指引') } };
  const scope = { ...scopeReport.scope, host };
  const reviewBody = { ...scopeReport, scope };
  const review = { ...reviewBody, digest: digest(reviewBody) };
  const risk = reliability.risks.find(item => item.id === scope.risk)!;
  const body = { ...reliability.evaluations[0], scope, status: 'validated',
    published_at: '2026-11-01T00:00:00Z', expires_at: '2026-12-13T00:00:00Z',
    review_digest: review.digest, summary_digest: digest('评测汇总'),
    statistics: { samples: 330, adjudicated: 329, critical_false_accepts: 0, false_rejects: 0 },
    calibration: { version: 1, probability: 0.96875, holdout_direct: 299 } };
  const { digest: _reportDigest, ...reportBody } = body;
  const entry = { baseline: review.baseline, scope_digest: digest([scope, risk]), review_digest: review.digest,
    report: { ...reportBody, digest: digest(reportBody) } };
  const authority = { version: 1 as const, host, entries: [entry] };
  const assessment = async (model: string, target = review, date = now, current = authority) =>
    assessEvaluation(authority, target, risk, date, 'codex', current, model);
  const current = await assessment(host.model);
  assert.deepEqual(reuseDecision('A', current, 'development').assessment.calibration, body.calibration);
  assert.equal(reuseDecision('C', current, 'development').assessment.calibration, undefined);
  assert.equal((await assessment('新模型')).calibration, undefined);
  assert.equal((await assessment(host.model, { ...review, scope: { ...scope, domain_model: { ...scope.domain_model, version: '2' } } })).calibration, undefined);
  assert.equal((await assessment(host.model, review, Date.parse('2026-12-13T00:00:00Z'))).calibration, undefined);
  const suspended = { ...entry, suspension: { reason: 'CRITICAL_EVALUATION_FINDING' as const, digest: digest('暂停') } };
  assert.equal((await assessment(host.model, review, now, { ...authority, entries: [suspended] })).calibration, undefined);
});

test('评测 CLI 冻结分组并发布带摘要的校准结果，待裁定时无概率', t => {
  const base = mkdtempSync(join(tmpdir(), 'KR-27 独立裁定 '));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, '样例项目');
  const ledger = join(base, 'ledger.json');
  mkdirSync(project);
  const entry = fileURLToPath(new URL(process.env.KR27_COMPILED === '1' ? '../dist/index.js' : '../src/index.ts', import.meta.url));
  const clock = 'data:text/javascript,' + encodeURIComponent(`
    globalThis.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : ['2026-12-01T00:00:00Z'])); }
      static now() { return +new Date(); }
    };
  `);
  const run = (command: string, input: unknown, confirmed = false) => {
    const result = spawnSync(process.execPath, ['--import', clock, entry, 'evaluation', command, '--json', ...(confirmed ? ['--yes'] : [])], {
      cwd: project, input: JSON.stringify(input), encoding: 'utf8', timeout: 30000,
      env: { ...process.env, ONTOWICK_EVALUATION_TRUST: join(base, 'access.json'),
        ONTOWICK_EVALUATION_LEDGER: ledger, ONTOWICK_EVALUATION_ACTOR: '独立裁定人' },
    });
    assert.ifError(result.error);
    return JSON.parse(result.stdout || result.stderr);
  };
  const review = reliability.scope_reports[0];
  const risk = reliability.risks.find(item => item.id === review.scope.risk)!;
  const fixture = structuredClone([development, ...fit, ...heldOut(299)]);
  for (const held of fixture.slice(31)) held.scenario.calibration!.project = review.baseline.project_id;
  const defect = sample('注入反例', '目标项目', '2026-10-20T00:00:00Z', { level: 'C', direct: false, usable: false });
  defect.scenario.origin = 'injection';
  delete defect.scenario.calibration;
  defect.verdict!.defect_detected = true;
  fixture.push(defect);
  const cases = fixture.map(item => item.scenario);
  const scope = { ...review.scope, host: { id: 'codex', model: '固定模型', guidance: { version: '1', digest: digest('引导') } } };
  const input = { id: 'calibration', revision: 1, baseline: review.baseline, scope, risk,
    review_digest: review.digest, benchmark: review.inventory.questions, policy: reliability.evaluations[0].policy,
    expires_at: '2026-12-31T00:00:00Z', adjudicator: '独立裁定人', calibration: policy, cases };
  const collision = cases.map((item, index) => index === 1
    ? { ...item, calibration: { ...item.calibration, project: review.baseline.project_id } } : item);
  assert.notEqual(run('open', { ...input, cases: collision }).status, 'completed');
  assert.equal(run('open', input).status, 'completed');
  const summary = run('summary', {}).summary.calibration;
  assert.deepEqual(summary.partitions, { development: 1, calibration: 30, holdout: 299 });
  assert.deepEqual(summary.pending, { calibration: 30, holdout: 299 });
  assert.equal(summary.direct_false_accepts.upper_95, null);
  assert.equal(summary.display, undefined);
  assert.doesNotMatch(JSON.stringify(summary), /独立裁定人|目标项目|保留-0/);

  // 用合成的已裁定台账复测发布门禁，避免把逐条模拟调用冒充真实样本。
  const state = JSON.parse(readFileSync(ledger, 'utf8'));
  for (const stored of state.runs[0].samples) {
    const adjudicated = fixture.find(item => item.scenario.id === stored.scenario.id)!;
    Object.assign(stored, { first: adjudicated.first, verdict: adjudicated.verdict });
  }
  writeFileSync(ledger, JSON.stringify(state), 'utf8');
  const published = run('publish', {}, true);
  assert.equal(published.status, 'completed', JSON.stringify(published));
  assert.deepEqual(published.report.calibration, { version: 1, probability: 0.96875, holdout_direct: 299 });
  assert.equal(published.report.summary_digest, digest(published.summary));
  assert.deepEqual(run('report', {}), published);
});
