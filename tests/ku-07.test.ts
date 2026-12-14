import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import book from '../fixtures/kr-01/legacy-book.json' with { type: 'json' };
import questionSet from '../fixtures/kr-01/questions.json' with { type: 'json' };
import { digest } from '../src/schema/knowledge.ts';

const built = process.env.KU07_COMPILED === '1';
const entry = fileURLToPath(new URL(built ? '../dist/index.js' : '../src/index.ts', import.meta.url));
const { readTaskContext }: typeof import('../src/core/orchestration/task-context.ts') = await import(new URL(built
  ? '../dist/core/orchestration/task-context.js' : '../src/core/orchestration/task-context.ts', import.meta.url).href);
const { worktreePin }: typeof import('../src/core/knowledge/transaction.ts') = await import(new URL(built
  ? '../dist/core/knowledge/transaction.js' : '../src/core/knowledge/transaction.ts', import.meta.url).href);
const { summarizeTaskContribution }: typeof import('../src/core/orchestration/task-contribution.ts') = await import(new URL(built
  ? '../dist/core/orchestration/task-contribution.js' : '../src/core/orchestration/task-contribution.ts', import.meta.url).href);

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const id = (kind: string, number: number) => kind + '_00000000-0000-4000-a000-' + String(number).padStart(12, '0');
const goal = '核对 U01 上架的源码规则与线上表现';
const at = '2020-01-01T00:00:00Z';
const now = '2026-12-13T13:00:00Z';
const clock = 'data:text/javascript,' + encodeURIComponent(
  `globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['${now}'])); } static now() { return +new Date(); } };`);
const seal = <T extends object>(body: T) => ({ ...body, digest: digest(body) });

async function project(t: TestContext) {
  const scratch = mkdtempSync(join(tmpdir(), 'KU-07 仓储 '));
  const root = join(scratch, 'project');
  const trust = join(scratch, 'evaluation-trust.json');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  mkdirSync(join(root, 'warehouse'));
  writeFileSync(join(root, 'product-docs.config.json'), JSON.stringify({
    schema_version: '1.0', docs_dir: 'docs/product', sources: [{ path: '.', include_directories: ['warehouse'] }],
  }));
  const input = (name: string, data: unknown) => {
    const text = JSON.stringify(data);
    writeFileSync(join(root, '.product-docs', 'inputs', name + '.json'), text);
    return sha256(text);
  };
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', clock, entry, ...args, '--json'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, ONTOWICK_EVALUATION_TRUST: trust },
    });
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  const inventory = [], records = [], predicates = [];
  const rules = [book.rules[0], book.rules[1], book.rules[3]];
  for (const [index, rule] of rules.entries()) {
    const number = index + 1;
    const make = (kind: string, name: string) =>
      ({ schema_version: '2.0', kind, id: id(kind, number), name, revision: 1, lifecycle: 'active' });
    const path = 'warehouse/' + rule.key + '.md';
    const contents = rule.title + '\n';
    writeFileSync(join(root, path), contents);
    const predicate = 'warehouse:' + rule.key.replaceAll('-', '_');
    const claim = id('claim', number);
    predicates.push({ id: predicate, subject_kind: 'action', range: 'boolean', cardinality: { min: 1, max: 1 }, qualifiers: {} });
    inventory.push({ key: rule.key, id: claim, kind: 'claim' });
    records.push(make('action', rule.key + '动作'), {
      ...make('evidence', rule.key + '依据'), source_id: rule.key, source_version: book.version, path, locator: '全文',
      sha256: sha256(contents), supports: [claim], collected_at: at, method: 'fixture', perspective: 'implemented',
    }, {
      ...make('claim', rule.title), key: rule.key, subject: id('action', number), predicate, value: true,
      model_versions: { core: '1.0', warehouse: book.version }, conditions: {}, perspective: 'implemented',
      valid_time: { from: at, to: null }, record_time: { from: at, to: null }, evidence_ids: [id('evidence', number)],
    });
  }
  const projectId = id('project', 1);
  const domain = { namespace: 'warehouse', version: book.version, requires: { core: '1.0' }, predicates };
  input('knowledge', { schema_version: '2.0', project_id: projectId, base_digest: null, inventory, records, domains: [domain] });
  const saved = cli('knowledge', 'save');
  assert.equal(saved.status, 'completed', JSON.stringify(saved));
  const questions = rules.map((rule, index) => ({ id: 'Q' + (index + 1),
    text: questionSet.oldQuestions[[0, 1, 3][index]].text, lookup: rule.key, purpose: 'development' }));
  questions.push({ id: 'Q4', text: '目标部署中 U01 上架是否实际放行？', lookup: 'unit-target', purpose: 'runtime' });
  const taskId = 'putaway';
  const taskInputSha256 = input('task-' + taskId, { questions });
  const scope = { projectId, worktreeId: await worktreePin(root), subject: 'fixture-reviewer', sessionId: 'putaway-session',
    taskId, taskInputSha256 };
  const authorization = { subject: scope.subject, permissionVersion: '1', records: records.map(({ id, revision }) => ({ id, revision })),
    taskContexts: [{ id: taskId, sha256: taskInputSha256 }], cursorKey: new Uint8Array(32).fill(7),
    now: () => new Date(now) };
  const query = (maxTokens: number, cursor?: string) => readTaskContext(root, { taskId, goal, maxTokens, cursor }, authorization);
  return { root, scope, authorization, query, cli, input, questions, domain, trust,
    baseline: { project_id: projectId, revision: saved.revision, digest: saved.digest } };
}

async function pages(query: Awaited<ReturnType<typeof project>>['query']) {
  const initial = await query(1) as any;
  assert.equal(initial.code, 'QUERY_BUDGET_TOO_SMALL');
  const first = await query(initial.minimum_tokens + 10, initial.next_cursor) as any;
  assert.equal(first.results?.length, 1, JSON.stringify(first));
  const tail = await query(20000, first.next_cursor) as any;
  assert.equal(tail.more_required, false);
  return [first, tail];
}

function files(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isFile() ? sha256(readFileSync(path)) : null];
    }).sort(([a], [b]) => String(a).localeCompare(String(b)));
}

test('U01 上架四路并发、翻页和重试后，三道源码题可用且部署观察仍待补', async t => {
  const { root, scope, authorization, query } = await project(t);
  const batches = await Promise.all(Array.from({ length: 4 }, () => pages(query)));
  const queries = batches.flat().reverse().map((result, i) => ({ id: 'query-' + i, scope, result }));
  const before = files(root);
  const summary = await summarizeTaskContribution(root, { scope, goal, authorization, queries });
  assert.deepEqual(summary.counts, { available: 3, pending: 1 });
  assert.deepEqual(summary.items.map(({ questionId, purpose, status }) => [questionId, purpose, status]), [
    ['Q1', 'development', 'available'], ['Q2', 'development', 'available'],
    ['Q3', 'development', 'available'], ['Q4', 'runtime', 'pending'],
  ]);
  assert.equal(summary.items[3].code, 'RUNTIME_OBSERVATION_REQUIRED');
  assert.ok(summary.items.every(item => item.receiptIds.length > 0 &&
    item.receiptIds.every(receiptId => queries.some(receipt => receipt.id === receiptId))));
  assert.deepEqual(files(root), before);
  const page = batches[0][0];
  // 只保留实际交付的第一页，不能把游标中剩余的源码题算成已确认。
  rmSync(join(root, '.product-docs/cache/knowledge.sqlite'), { force: true });
  const noIndex = files(root);
  const partial = await summarizeTaskContribution(root, { scope, goal, authorization, queries: [{ id: 'one-page', scope, result: page }] });
  assert.deepEqual(partial.counts, { available: 1, pending: 0 });
  assert.deepEqual(partial.items.map(item => item.questionId), [page.results[0].question_id]);
  assert.deepEqual(files(root), noIndex);
});

const cite = (number: number) => ({ question: 'Q' + number,
  rules: [{ rule: id('claim', number), evidence: [id('evidence', number)] }] });

test('仅采纳终稿结构化引用，未提交引用时省略采用数', async t => {
  const { root, scope, authorization, query } = await project(t);
  const queries = (await pages(query)).map((result, i) => ({ id: 'query-' + i, scope, result }));
  const delivery = { id: 'final-answer', kind: 'answer' as const, scope, answerEvidence: [cite(1), cite(3)] };
  const request = { scope, goal, authorization, queries };
  const summary = await summarizeTaskContribution(root, { ...request, delivery });
  assert.deepEqual(summary.counts, { available: 3, pending: 1, adopted: 2 });
  assert.deepEqual(summary.items.flatMap(item => item.adoption ? [[item.questionId, item.adoption.receiptId]] : []),
    [['Q1', 'final-answer'], ['Q3', 'final-answer']]);
  assert.deepEqual((await summarizeTaskContribution(root, request)).counts, { available: 3, pending: 1 });
  const noCitations = { ...delivery, answerEvidence: [{ question: 'Q1', rules: [] }] };
  assert.deepEqual((await summarizeTaskContribution(root, { ...request, delivery: noCitations })).counts,
    { available: 3, pending: 1 });
  const unsupported = { ...delivery, answerEvidence: [cite(2), { ...cite(3), rules: cite(1).rules }] };
  assert.equal((await summarizeTaskContribution(root, { ...request, delivery: unsupported })).counts.adopted, 1);
  assert.deepEqual((await summarizeTaskContribution(root, { ...request,
    delivery: { ...delivery, scope: { ...scope, sessionId: 'other-session' } },
  })).counts, { available: 3, pending: 1 });
});

test('收尾重新核查源码，撤销原件授权和复制工作树后不暴露历史统计', async t => {
  const { root, scope, authorization, query } = await project(t);
  const queries = (await pages(query)).map((result, i) => ({ id: 'query-' + i, scope, result }));
  const request = { scope, goal, authorization, queries, delivery: {
    id: 'final-answer', kind: 'answer' as const, scope, answerEvidence: [cite(1), cite(3)],
  } };
  writeFileSync(join(root, 'warehouse/remaining.md'), '原件已变化');
  const drift = await summarizeTaskContribution(root, request);
  assert.deepEqual(drift.counts, { available: 2, pending: 2, adopted: 1 });
  assert.equal(drift.items[0].status, 'pending');
  assert.deepEqual(drift.items[0].citations, []);
  const revoked = await summarizeTaskContribution(root, { ...request, authorization: {
    ...authorization, permissionVersion: '2',
    records: authorization.records.filter(pin => pin.id !== id('evidence', 3)),
  } });
  assert.deepEqual(revoked.counts, { available: 1, pending: 1, adopted: 0 });
  assert.ok(!revoked.items.some(item => ['Q3', 'Q4'].includes(item.questionId)));
  const serialized = JSON.stringify(revoked);
  assert.ok(!serialized.includes(questionSet.oldQuestions[3].text));
  assert.ok(!serialized.includes(id('claim', 3)));
  assert.ok(!serialized.includes(id('evidence', 3)));
  const empty = { counts: { available: 0, pending: 0 }, items: [] };
  const otherRoot = mkdtempSync(join(tmpdir(), 'KU-07 跨树 '));
  t.after(() => rmSync(otherRoot, { recursive: true, force: true }));
  cpSync(root, otherRoot, { recursive: true });
  assert.deepEqual(await summarizeTaskContribution(otherRoot, request), empty);
  assert.deepEqual(await summarizeTaskContribution(root, { ...request,
    authorization: { ...authorization, taskContexts: [] },
  }), empty);
  for (const changed of [{ sessionId: 'other-session' }, { projectId: id('project', 2) },
    { taskId: 'other-task' }, { subject: 'other-subject' }]) {
    assert.deepEqual(await summarizeTaskContribution(root, { ...request, scope: { ...scope, ...changed } }), empty);
  }
});

test('固定来源日志无附属文件时只读核对，活跃 WAL 和未对账时转待查', async t => {
  const { root, scope, authorization, query, cli } = await project(t);
  const queries = (await pages(query)).map((result, i) => ({ id: 'query-' + i, scope, result }));
  const request = { scope, goal, authorization, queries, delivery: {
    id: 'final-answer', kind: 'answer' as const, scope, answerEvidence: [cite(1), cite(3)],
  } };
  const locate = () => cli('locate', 'remaining');
  assert.equal(locate().source_check?.compensation, 'complete');
  const path = join(root, '.product-docs/source-watch/events.sqlite');
  const prepare = new DatabaseSync(path);
  prepare.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  prepare.close();
  assert.equal(existsSync(path + '-shm'), false);
  assert.equal(existsSync(path + '-wal'), false);
  const stable = files(root);
  assert.deepEqual((await summarizeTaskContribution(root, request)).counts, { available: 3, pending: 1, adopted: 2 });
  assert.deepEqual(files(root), stable);

  const active = new DatabaseSync(path);
  try {
    active.exec("UPDATE recovery SET state = 'pending' WHERE id = 1");
    assert.ok(statSync(path + '-wal').size > 0);
    const before = files(root);
    const result = await summarizeTaskContribution(root, request);
    assert.deepEqual(result.counts, { available: 0, pending: 4, adopted: 0 });
    assert.ok(result.items.every(item => item.code === 'RECONCILE_REQUIRED' && item.citations.length === 0));
    assert.deepEqual(files(root), before);
  } finally { active.close(); }
  const awaiting = files(root);
  assert.equal((await summarizeTaskContribution(root, request)).counts.available, 0);
  assert.deepEqual(files(root), awaiting);
  assert.equal(locate().source_check?.compensation, 'complete');
  assert.notDeepEqual(files(root), awaiting);
  assert.equal((await summarizeTaskContribution(root, request)).counts.available, 3);
});

test('正式开发收尾回执只计已明确采纳的两道源码题', async t => {
  const { root, scope, authorization, cli, input, questions, domain, baseline, trust } = await project(t);
  const risk = { id: 'risk-putaway', severity: 'critical', name: '上架业务规则' };
  const independent = { version: '1', digest: digest('独立验收样例') };
  const defined = [1, 3].map(number => {
    const [{ rule, evidence: [evidence] }] = cite(number).rules;
    const phase = { id: 'phase-' + number, scope: 'scope-' + number, domain: domain.namespace, name: '核对源码' };
    const action = id('action', number);
    const check = { id: 'check-' + number, name: '核对上架条件', phase: phase.id, action,
      risk: risk.id, template_version: '1', conditions: {}, evidence_types: ['implemented'], leads: [{ id: evidence, revision: 1 }] };
    const decisionScope = { id: phase.scope, domain: domain.namespace, domain_model: { version: domain.version, digest: digest(domain) },
      risk: risk.id, purpose: 'development', template_version: '1', judge_version: '1', retrieval_version: '1' };
    const reportId = 'report-' + number;
    const evaluation = seal({ version: 1, id: 'evaluation-' + number, revision: 1, project_id: baseline.project_id,
      scope: decisionScope, inputs: independent, policy: independent, benchmark: independent, adjudicator: '隔离样例验收员',
      status: 'validated', published_at: now, expires_at: '2027-01-01T00:00:00Z',
      statistics: { samples: 1, adjudicated: 1, critical_false_accepts: 0, false_rejects: 0 }, limits: ['仅验证回执链路'] });
    const path = number === 1 ? 'remaining.md' : 'unit-target.md';
    const report = seal({ version: 1, id: reportId, revision: 1, baseline, scope: decisionScope,
      inventory: { independence: 'independent', candidates: independent, expected: independent, questions: independent },
      reviewed_at: now, sources: [{ id: evidence, revision: 1, digest: sha256(readFileSync(join(root, 'warehouse', path))) }],
      items: [{ check: check.id, status: 'verified', rules: [rule], evidence: [evidence] }],
      evaluation: { id: evaluation.id, revision: evaluation.revision, digest: evaluation.digest } });
    const relation = { id: 'link-' + number, type: 'checks_rule', from: check.id, to: rule, revision: 1, conditions: {}, evidence: [evidence] };
    return { number, check, phase, relation, report, evaluation, review: { ...questions[number - 1], domain: domain.namespace,
      checks: { report: reportId, action, phase: phase.id, conditions: {} }, verify_answer: true } };
  });
  const bundle = seal({ version: 1, baseline, risks: [risk], phases: defined.map(item => item.phase),
    checks: defined.map(item => item.check), relations: defined.map(item => item.relation),
    scope_reports: defined.map(item => item.report), evaluations: defined.map(item => item.evaluation) });
  const authority = { version: 1 as const, entries: defined.map(({ evaluation }) => ({
    baseline, scope_digest: digest([evaluation.scope, risk]), report: evaluation,
  })) };
  mkdirSync(join(root, 'docs/knowledge/reliability'), { recursive: true });
  writeFileSync(join(root, 'docs/knowledge/reliability/0000000000000001.json'), JSON.stringify(bundle));
  writeFileSync(trust, JSON.stringify(authority));
  writeFileSync(join(root, '.gitignore'), '/.product-docs/\n/result.txt\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'KU-07 Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', 'warehouse', 'docs', 'product-docs.config.json', '.gitignore');
  git('commit', '-qm', '固定隔离仓储样例');
  const taskInputSha256 = input('task-' + scope.taskId, {
    mode: 'change', paths: ['result.txt'],
    questions: questions.map((question, index) => defined.find(item => item.number === index + 1)?.review ?? question),
  });
  const current = { ...scope, taskInputSha256 };
  const context = cli('context', goal, '--task-id', scope.taskId);
  assert.equal(context.task_id, scope.taskId, JSON.stringify(context));
  const output = '已核对两道源码题';
  writeFileSync(join(root, 'result.txt'), output);
  input('task-' + scope.taskId + '.first', { checkpoint: 0, status: 'completed', summary: output,
    files: { 'result.txt': sha256(output) }, checks: [{ path: 'result.txt', expected: output, actual: output }],
    answer_evidence: [cite(1), cite(3)] });
  const finish = cli('finish', scope.taskId, '--attempt', 'first');
  assert.deepEqual(finish.adoption?.map((item: any) => [item.question, item.status]),
    [['Q1', 'adoptable'], ['Q3', 'adoptable']], JSON.stringify(finish.pending ?? finish));
  const request = { scope: current, goal, queries: [{ id: 'context', scope: current, result: context }],
    authorization: { ...authorization, taskContexts: [{ id: scope.taskId, sha256: taskInputSha256 }],
      checkReports: defined.map(({ report }) => ({ id: report.id, bundleDigest: bundle.digest })),
      evaluationAuthority: authority as any },
  };
  const before = files(root);
  const result = await summarizeTaskContribution(root, { ...request,
    delivery: { id: 'finish-1', scope: current, kind: 'development', result: finish },
  });
  assert.deepEqual(result.counts, { available: 3, pending: 1, adopted: 2 });
  assert.deepEqual(result.items.flatMap(item => item.adoption ? [item.adoption.receiptId] : []), ['finish-1', 'finish-1']);
  const revoked = await summarizeTaskContribution(root, { ...request, authorization: {
    ...request.authorization, permissionVersion: '2', checkReports: request.authorization.checkReports.slice(0, 1),
  } });
  assert.deepEqual(revoked.counts, { available: 2, pending: 1 });
  assert.ok(!revoked.items.some(item => item.questionId === 'Q3'));
  assert.deepEqual(files(root), before);
});
