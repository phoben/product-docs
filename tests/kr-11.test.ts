import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { digest } from '../src/schema/knowledge.ts';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const compiled = process.env.KR11_COMPILED === '1';
const entry = fileURLToPath(new URL(compiled ? '../dist/index.js' : '../src/index.ts', import.meta.url));
const task: typeof import('../src/core/orchestration/task.ts') = await import(new URL(compiled
  ? '../dist/core/orchestration/task.js' : '../src/core/orchestration/task.ts', import.meta.url).href);
const clock = 'data:text/javascript,' + encodeURIComponent(
  "globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['2026-12-13T12:00:00Z'])); } };");
const [scopeReport, runtimeReport] = reliability.scope_reports;
const goal = '核对确认入库规则';
const question = { id: 'SOURCE', purpose: 'development', text: goal, lookup: knowledge.inventory[0].key, domain: 'wms',
  checks: { report: scopeReport.id, action: reliability.checks[0].action, phase: 'confirm',
    conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' } } };
const baseline = reliability.baseline;

function seal<T extends object>({ digest: _original, ...body }: T & { digest?: string }) {
  return { ...body, digest: digest(body) };
}

function project(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'KR-11 独立评测 '));
  const root = join(parent, 'project');
  const trust = join(parent, 'evaluations.json');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const write = (path: string, data: unknown) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  };
  const run = (mode: string | undefined, ...args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', clock, entry, ...args, '--json'], { cwd: root,
      encoding: 'utf8', timeout: 30000, env: { ...process.env, ONTOWICK_EVALUATION_TRUST: trust, ONTOWICK_EVIDENCE_MODE: mode } });
    assert.ifError(result.error);
    return JSON.parse(result.stdout || result.stderr);
  };
  const cli = (...args: string[]) => run(undefined, ...args);
  const context = (...args: string[]) => cli('context', goal, '--task-id', 'review', ...args);
  const evaluated = seal({ ...reliability.evaluations[0], status: 'validated', adjudicator: '评测内部裁定人', limits: ['评测内部明细'] });
  const reportFile = 'docs/knowledge/reliability/0000000000000001.json';
  const pin = ({ id, revision, digest }: typeof evaluated) => ({ id, revision, digest });
  const publish = (evaluation = evaluated, scope = scopeReport.scope, currentBaseline = baseline) => {
    const review = scopeReport.inventory.questions;
    const scoped = seal({ ...scopeReport, scope, baseline: currentBaseline, evaluation: pin(evaluation),
      inventory: { independence: 'independent', candidates: review, expected: review, questions: review } });
    const runtime = seal({ ...runtimeReport, baseline: currentBaseline, inventory: scoped.inventory });
    const bundle = seal({ ...reliability, baseline: currentBaseline, scope_reports: [scoped, runtime], evaluations: [evaluation] });
    write(`docs/knowledge/reliability/${String(currentBaseline.revision).padStart(16, '0')}.json`, bundle);
    return bundle;
  };
  const authority = (report: unknown = evaluated, scope = scopeReport.scope, currentBaseline = baseline) =>
    ({ version: 1 as const, entries: [{ baseline: currentBaseline, scope_digest: digest([scope, reliability.risks[0]]), report }] });
  const authorize = (...args: Parameters<typeof authority>) => writeFileSync(trust, JSON.stringify(authority(...args)));
  write('.product-docs/inputs/knowledge.json', knowledge);
  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(root, 'receipt-rule.ts'));
  assert.equal(cli('knowledge', 'save').digest, baseline.digest);
  write('.product-docs/inputs/task-review.json', { questions: [question] });
  const bundle = publish();
  return { root, write, cli, run, context, publish, authority, authorize, evaluated, pin, reportFile, bundle };
}

test('KR-18 观察保留候选结论，严格检查明示缺少能力，回退后重新计算可信范围', t => {
  const { run, write, authorize } = project(t);
  authorize();
  const ask = (mode: string, id = 'review') =>
    run(mode, 'context', goal, '--task-id', id, '--max-tokens', '10000');
  assert.deepEqual(run('strict', 'knowledge', 'evidence-mode'), { status: 'completed', protocol: 1, mode: 'strict' });
  const strict = ask('strict');
  assert.equal(strict.questions[0].confidence.may_rely_on_scope, true);
  const stateful = (mode: string) => run(mode, 'context', goal, '--task-id', 'review');
  assert.equal(stateful('strict').status, 'completed');
  const resumed = stateful('observe');
  assert.equal(resumed.status, 'needs_agent');
  assert.equal(resumed.questions[0].confidence, undefined);
  assert.deepEqual(stateful('observe').pending, resumed.pending);
  const observed = ask('observe');
  assert.deepEqual(observed.results.map((item: { record: { id: string } }) => item.record.id),
    strict.results.map((item: { record: { id: string } }) => item.record.id));
  assert.equal(observed.questions[0].observation.level, 'A');
  assert.equal(observed.questions[0].observation.may_rely_on_scope, false);
  assert.equal(observed.questions[0].confidence, undefined);
  const rolledBack = ask('rollback');
  assert.equal(rolledBack.questions[0].confidence, undefined);
  assert.equal(rolledBack.questions[0].observation, undefined);
  assert.equal(rolledBack.status, 'needs_agent');
  write('.product-docs/inputs/task-legacy.json', { questions: [{ id: 'legacy', text: question.lookup, purpose: 'development' }] });
  assert.equal(ask('observe', 'legacy').questions[0].observation.level, 'C');
  assert.equal(ask('strict', 'legacy').code, 'EVIDENCE_CAPABILITY_REQUIRED');
  assert.equal(ask('future').code, 'EVIDENCE_CAPABILITY_REQUIRED');
  const restored = ask('strict');
  assert.equal(restored.status, strict.status);
  assert.deepEqual(restored.questions, strict.questions);
  assert.deepEqual(restored.results, strict.results);
});

test('V13 单靠项目内自报的通过结果无法放行，有授权且当前报告有效才允许 A 直接复用', t => {
  const { context, authorize, evaluated, pin } = project(t);
  const before = context('--max-tokens', '10000').questions[0].confidence;
  assert.equal(before.level, 'A');
  assert.equal(before.may_rely_on_scope, false);
  assert.equal(before.assessment.status, 'unverified');
  assert.equal(context().status, 'needs_agent');
  authorize();
  const after = context('--max-tokens', '10000').questions[0].confidence;
  assert.equal(after.level, 'A');
  assert.equal(after.may_rely_on_scope, true);
  assert.equal(after.assessment.status, 'validated');
  assert.deepEqual(after.assessment.report, pin(evaluated));
  assert.match(after.next_action, /回归/);
  assert.doesNotMatch(JSON.stringify(after), /评测内部/);
  assert.equal(context().status, 'completed');
});

test('等级和评测状态分别计算，覆盖 12 种组合', t => {
  const { root, write, cli, context, publish, authorize, evaluated } = project(t);
  const [action, source, claim] = knowledge.records;
  const optional = { ...source, id: 'evidence_103aac56-8303-4128-adca-d1c19861c865', path: 'optional.txt',
    source_id: 'public-supplement', sha256: createHash('sha256').update('可选依据').digest('hex') };
  writeFileSync(join(root, optional.path), '可选依据');
  write('.product-docs/inputs/knowledge.json', { ...knowledge, base_digest: baseline.digest,
    records: [action, source, { ...claim, revision: 2, evidence_ids: [source.id, optional.id] }, optional] });
  const saved = cli('knowledge', 'save');
  assert.equal(saved.revision, 2, JSON.stringify(saved));
  const currentBaseline = { ...baseline, revision: 2, digest: saved.digest };
  const statuses = ['validated', 'unverified', 'suspended'] as const;
  for (const status of statuses) {
    const development = seal({ ...evaluated, status });
    const runtime = seal({ ...development, id: 'runtime-eval', scope: runtimeReport.scope });
    const bundle = publish(development, scopeReport.scope, currentBaseline);
    const runtimeReview = seal({ ...bundle.scope_reports[1], evaluation: { id: runtime.id, revision: runtime.revision, digest: runtime.digest } });
    write('docs/knowledge/reliability/0000000000000002.json', seal({ ...bundle,
      scope_reports: [bundle.scope_reports[0], runtimeReview], evaluations: [development, runtime] }));
    const projectAuthority = (evaluation: typeof development) => ({ baseline: currentBaseline,
      scope_digest: digest([evaluation.scope, reliability.risks[0]]), report: evaluation });
    const trustFile = join(root, '..', 'evaluations.json');
    writeFileSync(trustFile, JSON.stringify({ version: 1, entries: [projectAuthority(development), projectAuthority(runtime)] }));
    write('.product-docs/inputs/task-review.json', { questions: [question, { ...question, id: 'ONLINE', purpose: 'runtime',
      checks: { ...question.checks, report: runtimeReport.id } }] });
    const assertDecision = (item: { confidence: { level: string; assessment: { status: string }; may_rely_on_scope: boolean; next_action?: string } }, level: string) => {
      assert.equal(item.confidence.level, level, JSON.stringify(item));
      assert.equal(item.confidence.assessment.status, status);
      assert.equal(item.confidence.may_rely_on_scope, level === 'A' && status === 'validated');
      if (status === 'suspended') assert.match(item.confidence.next_action ?? '', /暂停/);
    };
    writeFileSync(join(root, optional.path), '可选依据');
    const full = context('--max-tokens', '10000').questions;
    assertDecision(full[0], 'A');
    assertDecision(full[1], 'C');
    rmSync(join(root, optional.path));
    assertDecision(context('--max-tokens', '10000').questions[0], 'B');
    const sourceFile = join(root, source.path);
    rmSync(sourceFile);
    assertDecision(context('--max-tokens', '10000').questions[0], 'D');
    cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), sourceFile);
  }
});

test('V13 错域、用途、风险、策略、宿主和版本均收紧，过期、缺字段和错误摘要不会放行', t => {
  const { context, publish, authorize, authority, evaluated, root, write } = project(t);
  const read = () => context('--max-tokens', '10000').questions[0].confidence;
  for (const replacement of [{ domain: 'other' }, { purpose: 'runtime', deployment: runtimeReport.scope.deployment },
    { risk: 'other-risk' }, { retrieval_version: 'different' }, { domain_model: { ...evaluated.scope.domain_model, version: 'next' } }]) {
    authorize(seal({ ...evaluated, scope: { ...evaluated.scope, ...replacement } }));
    assert.equal(read().assessment.reason, 'EVALUATION_SCOPE_MISMATCH');
  }
  for (const [report, expected] of [
    [seal({ ...evaluated, revision: 2 }), 'EVALUATION_VERSION_MISMATCH'],
    [{ ...evaluated, expires_at: undefined }, 'EVALUATION_FIELDS_INCOMPLETE'],
    [{ ...evaluated, expires_at: '2026-12-15T00:00:00Z' }, 'EVALUATION_DIGEST_MISMATCH'],
  ] as const) {
    authorize(report);
    const result = read();
    assert.equal(result.may_rely_on_scope, false);
    assert.equal(result.assessment.reason, expected);
  }
  const expired = seal({ ...evaluated, expires_at: '2026-12-13T12:00:00Z' });
  publish(expired);
  authorize(expired);
  assert.equal(read().assessment.reason, 'EVALUATION_OUTSIDE_VALIDITY');
  const unsupported = seal({ ...evaluated, scope: { ...evaluated.scope, judge_version: '99' } });
  publish(unsupported, unsupported.scope);
  authorize(unsupported, unsupported.scope);
  assert.equal(read().assessment.reason, 'EVALUATION_VERSION_MISMATCH');
  const scoped = { ...evaluated.scope, host: { id: 'codex', model: 'sample', guidance: evaluated.policy } };
  const bound = seal({ ...evaluated, scope: scoped });
  publish(bound, scoped);
  authorize(bound, scoped);
  assert.equal(read().assessment.reason, 'EVALUATION_HOST_MISMATCH');
  const registered = authority(bound, scoped);
  const trustFile = join(root, '..', 'evaluations.json');
  writeFileSync(trustFile, JSON.stringify({ ...registered, host: { ...scoped.host, model: 'different' } }));
  assert.equal(read().assessment.reason, 'EVALUATION_HOST_MISMATCH');
  writeFileSync(trustFile, JSON.stringify({ ...registered, host: scoped.host }));
  assert.equal(read().may_rely_on_scope, true);
  write('.product-docs/inputs/task-review.json', { host: 'claude', questions: [question] });
  assert.equal(read().assessment.reason, 'EVALUATION_HOST_MISMATCH');
});

test('宿主独立授予范围与评测权限，普通回执只公开获准引用', async t => {
  const { root, bundle, authority, evaluated, pin } = project(t);
  const host = { subject: 'reader', permissionVersion: '1', records: knowledge.records, cursorKey: Buffer.alloc(32, 2),
    now: () => new Date('2026-12-13T12:00:00Z'), checkReports: [{ id: scopeReport.id, bundleDigest: bundle.digest }] };
  const query = async (authorization: import('../src/core/query/access.ts').QueryHost) => {
    const result = await task.readAuthorizedTaskContext(root, 'review', goal, authorization);
    assert.ok('questions' in result && result.questions, JSON.stringify(result));
    return result.questions[0].confidence!;
  };
  const visible = await query({ ...host, evaluationAuthority: authority() });
  assert.deepEqual(visible.assessment.report, pin(evaluated));
  const noReport = await query(host);
  assert.equal(noReport.may_rely_on_scope, false);
  assert.equal(noReport.assessment.report, undefined);
  const revoked = await query({ ...host, checkReports: [], evaluationAuthority: authority() });
  assert.equal(revoked.assessment.reason, 'EVALUATION_UNAVAILABLE');
  assert.equal(revoked.assessment.report, undefined);
  const restricted = authority(seal({ ...evaluated, status: 'suspended' }));
  const hidden = await query({ ...host, evaluationAuthority: { ...restricted,
    entries: restricted.entries.map(entry => ({ ...entry, visibility: 'restricted' })) } });
  assert.equal(hidden.assessment.status, 'suspended');
  assert.doesNotMatch(JSON.stringify(hidden), /评测内部|example-development/);
});

test('V14 暂停使旧任务收据和游标失去采用权限，新报告恢复后仍需提交回归结果', t => {
  const { root, write, cli, context, authorize, evaluated, publish, pin } = project(t);
  write('.product-docs/inputs/task-review.json', { questions: [question, { ...question, id: 'SECOND' }] });
  authorize();
  const first = context('--max-tokens', '1300');
  assert.ok(first.next_cursor, JSON.stringify(first));
  assert.equal(first.questions[0].confidence.may_rely_on_scope, true);
  assert.equal(first.questions[1].confidence.may_rely_on_scope, false);
  write('.product-docs/inputs/task-review.json', { mode: 'change', paths: ['patch.txt'], questions: [question] });
  const opening = context();
  assert.equal(opening.questions[0].confidence.may_rely_on_scope, true, JSON.stringify(opening));
  const pause = seal({ ...evaluated, revision: 2, status: 'suspended', supersedes: pin(evaluated),
    statistics: { ...evaluated.statistics, critical_false_accepts: 1 } });
  authorize(pause);
  const resumed = context().questions[0].confidence;
  assert.equal(resumed.level, 'A');
  assert.equal(resumed.may_rely_on_scope, false);
  assert.equal(resumed.assessment.status, 'suspended');
  assert.deepEqual(resumed.assessment.report, pin(pause));
  const after = '变更后的合成补丁';
  const sha256 = createHash('sha256').update(after).digest('hex');
  const finish = (attempt: string, taskId = 'review') => cli('finish', taskId, '--attempt', attempt);
  const checks = [{ path: 'patch.txt', expected: '样例断言通过', actual: '样例断言通过' }];
  const submit = (attempt: string, evidence: object[], taskId = 'review') => write(`.product-docs/inputs/task-${taskId}.${attempt}.json`, {
    checkpoint: 0, status: 'completed', summary: '申请验收', files: { 'patch.txt': sha256 }, checks: evidence,
  });
  submit('paused', checks);
  assert.equal(finish('paused').status, 'blocked');
  write('.product-docs/inputs/task-review.json', { questions: [question, { ...question, id: 'SECOND' }] });
  assert.equal(context('--cursor', first.next_cursor).code, 'CURSOR_INVALID');
  assert.equal(context('--max-tokens', '10000').questions[1].confidence.assessment.status, 'suspended');
  const replacement = seal({ ...evaluated, revision: 3, supersedes: pin(pause),
    inputs: { ...evaluated.inputs, digest: digest('新增预占拒绝回归及保留题') } });
  authorize(replacement);
  publish(replacement);
  const scope = { mode: 'change', paths: ['patch.txt'], questions: [question] };
  write('.product-docs/inputs/task-review.json', scope);
  assert.equal(context().code, 'TASK_EVALUATION_VERSION_CHANGED');
  assert.equal(finish('paused').code, 'TASK_EVALUATION_VERSION_CHANGED');
  write('.product-docs/inputs/task-fresh-review.json', scope);
  const recovered = cli('context', goal, '--task-id', 'fresh-review');
  assert.equal(recovered.questions[0].confidence.may_rely_on_scope, true, JSON.stringify(recovered.questions[0].confidence));
  writeFileSync(join(root, 'patch.txt'), after);
  submit('unchecked', [], 'fresh-review');
  assert.equal(finish('unchecked', 'fresh-review').status, 'needs_agent');
});

test('V14 线上用途暂停优先，源码用途可继续采用有效结论', t => {
  const { root, write, context, bundle, authority, evaluated } = project(t);
  const runtime = seal({ ...evaluated, id: 'runtime-pause', scope: runtimeReport.scope, status: 'suspended' });
  const entries = [...authority().entries, ...authority(runtime, runtimeReport.scope).entries];
  writeFileSync(join(root, '..', 'evaluations.json'), JSON.stringify({ version: 1, entries }));
  write('.product-docs/inputs/task-review.json', { questions: [{ ...question, id: 'ONLINE', purpose: 'runtime',
    checks: { ...question.checks, report: bundle.scope_reports[1].id } }, question] });
  const answer = context('--max-tokens', '10000');
  assert.equal(answer.status, 'needs_agent');
  assert.equal(answer.questions[0].confidence.level, 'C');
  assert.equal(answer.questions[0].confidence.assessment.status, 'suspended');
  assert.equal(answer.questions[1].confidence.may_rely_on_scope, true);
});
