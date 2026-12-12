import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const entry = process.env.OW15_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));

test('检查集升级使范围收据失效，检查器故障时不能发布，恢复后可以复跑', t => {
  const p = project(t);
  mkdirSync(join(p.root, '.product-docs/quality'), { recursive: true });
  const settings = '.product-docs/quality/check-set.json';
  p.input(settings, { version: '1.0' });
  p.knowledge('create');
  const approvalTask = p.knowledge('claim', 'codex');
  p.submit(approvalTask, approval, [{ kind: 'rule', title: '审核', detail: '待确认', state: 'supported', sources: [p.required] }],
    [p.answer('CQ-01', 'disputed', ['approval'])]);
  const stockTask = p.knowledge('claim', 'codex');
  p.submit(stockTask, stock, [{ kind: 'rule', title: '库存', detail: '可独立查询', state: 'supported', sources: [p.stockRef] }],
    [p.answer('CQ-02', 'allowed', ['stock']), p.answer('CQ-02', 'unknown', ['stock'], 'without-basis'),
      p.answer('CQ-03', 'allowed', ['stock'])]);
  const candidate = p.knowledge('check', 'stock');
  assert.equal(candidate.status, 'ready');
  assert.equal(candidate.quality.check_set.stage, 'candidate');
  const first = p.knowledge('publish-scope', 'stock');
  assert.equal(first.status, 'published');
  assert.equal(first.quality.check_set.stage, 'delivery');
  assert.equal(first.quality.check_set.version, '1.0');
  assert.equal(p.knowledge('released', 'stock').status, 'published');
  p.input(settings, { version: '2.0' });
  assert.equal(p.knowledge('released', 'stock').code, 'QUALITY_RECEIPT_STALE');
  p.input(settings, { version: 'missing' });
  assert.equal(p.knowledge('publish-scope', 'stock').code, 'CHECKER_UNAVAILABLE');
  p.input(settings, { version: '2.0' });
  const second = p.knowledge('publish-scope', 'stock');
  assert.equal(second.quality.check_set.version, '2.0');
  assert.notEqual(first.quality.receipt, second.quality.receipt);
  assert.deepEqual(second.records, first.records);
  assert.equal(p.knowledge('released', 'stock').status, 'published');
});
const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];
const action = (id: string, name: string) => ({ schema_version: '2.0', id, name, kind: 'action', revision: 1, lifecycle: 'active' });
const approval = action('action_03dd3207-61ea-4af9-b21d-73f31538435d', '审核入库');
const stock = action('action_12dd3207-61ea-4af9-b21d-73f31538435d', '查询库存');
const flow = action('action_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '端到端入库');
const warehouseFixture = new URL('../fixtures/ow-01/', import.meta.url);
type FixedCase = { prompt: string; files: string[]; expected: { citations: string[]; forbidden: string[]; answer: string } };
type FixedQuestion = FixedCase & { variants: Record<string, FixedCase> };
const fixedQuestions = JSON.parse(readFileSync(new URL('questions.json', warehouseFixture), 'utf8')) as Record<string, FixedQuestion>;

const machineRubric: Record<string, Record<string, object>> = {
  'CQ-01': {
    base: { requirement: 'reject', implementation: 'allow', relation: 'deviation', observation: 'fixture_only' },
    'without-observation': { requirement: 'reject', implementation: 'allow', relation: 'deviation', observation: 'unverified' },
  },
  'CQ-02': {
    base: { decision: 'allow', cumulative: 110, ceiling: 110 },
    'above-limit': { decision: 'reject', cumulative: 111, ceiling: 110 },
    'without-basis': { decision: 'unknown', missing: 'aggregation' },
  },
  'CQ-03': {
    base: { decision: 'unknown', missing: 'warehouse-authorization-scope' },
    'complete-scope': { decision: 'deny', basis: 'complete-default-deny' },
    'a-in-time': { decision: 'allow', basis: 'applicable-temporary-grant' },
    'a-expired': { decision: 'deny', basis: 'expired-exclusive-end-and-default-deny' },
  },
  'CQ-04': {
    base: { path: ['limit', 'receiving-submit', 'overage-text', 'training-and-pdf'], test: 'cumulative-boundary' },
    'new-exception': { path: ['limit', 'receiving-submit', 'overage-text', 'training-and-pdf'], test: 'cumulative-boundary',
      exception: ['supplier-identity', 'missing-proof-denial', 'review-record', 'manual-and-course-review'] },
  },
};

function project(t: { after(fn: () => void): void }, { fixed = false, operation = false, disputed = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ow-15 固定调查 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = (name: string, data: unknown) => writeFileSync(join(root, name), JSON.stringify(data));
  mkdirSync(join(root, '.product-docs/inputs/investigation-results'), { recursive: true });
  writeFileSync(join(root, 'requirements.md'), '审批后才可入库。库存可独立查询。');
  writeFileSync(join(root, 'implementation.md'), '自动通过审批。');
  const materials = new Map<string, { id: string; file: string; locator: string }>();
  if (fixed) for (const question of Object.values(fixedQuestions)) {
    for (const item of [question, ...Object.values(question.variants)]) {
      for (const file of item.files) {
        const folder = ['上限摘录.md', '完整授权.json', '普通仓上限变更.md', '直送例外.md'].includes(file) ? 'variants' : 'warehouse';
        writeFileSync(join(root, file), readFileSync(new URL(folder + '/' + file, warehouseFixture)));
      }
      for (const citation of item.expected.citations) {
        if (materials.has(citation)) continue;
        const [file, marker] = citation.split('#');
        const locator = marker ?? readFileSync(join(root, file), 'utf8').split(/\r?\n/)[0];
        materials.set(citation, { id: 'source-' + (materials.size + 1), file, locator });
      }
    }
  }
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
    const reply = JSON.parse(result.stdout || result.stderr);
    assert.equal(result.status, reply.status === 'blocked' && reply.scope ? 1 : 0, result.stderr || result.stdout);
    return reply;
  };
  const task = run('run', 'create');
  const target = { conclusion: { id: stock.id, revision: 1 }, input: { id: 'stock-query', revision: 1 },
    runner: 'http', scope: 'warehouse-stock', journey: 'refresh-stock', environment: 'stock-fixture', role: 'operator',
    build: 'stock-v1', configuration: 'warehouse-A-v1', sources: task.task.source_versions,
    assertions: [{ step_id: 'read-result', assertion_id: 'stock-total' }],
  };
  const ref = (path: string, locator: string) => ({ source_id: task.source.source_id, path, locator });
  const required = ref('requirements.md', '审批后才可入库');
  const implemented = ref('implementation.md', '自动通过审批');
  const stockRef = ref('requirements.md', '库存可独立查询');
  const book = (kind: string, value: object) => {
    input('.product-docs/inputs/inventory.json', { scope: 'warehouse', base_digest: null, ...value });
    return run('inventory', 'save', kind);
  };
  const clue = (id: string, reference: object) => ({ id, ...reference, view: 'requirement',
    note: '固定调查线索', disposition: 'included', reason: '验收范围' });
  const candidates = book('candidates', { run_id: task.run_id, unavailable_sources: [],
    views: views.map(view => ({ view, status: 'inspected', reason: '固定样例' })),
    clues: [clue('approval', required), clue('stock', stockRef), clue('flow', required),
      ...[...materials.values()].map(({ id, file, locator }) => ({ ...clue(id, ref(file, locator)), disposition: 'excluded', reason: '只作能力题依据' })),
      ...(disputed ? [{ ...clue('approval-dispute', implemented), disposition: 'pending', owner_question: '审批是否允许自动通过？' }] : [])],
  });
  const expected = book('expected', { candidates_revision: candidates.revision, targets:
    [[approval, 'approval'], [stock, 'stock'], [flow, 'flow']].map(([record, key]) =>
      ({ id: (record as typeof approval).id, key, kind: 'action', clue_id: key })),
  });
  const question = (id: string, key: string, judgment: object, variant = false) => ({
    id, revision: 1, domain: 'wms', target_keys: [key], role: '仓管员', prompt: '当前依据支持什么？',
    prerequisites: [], model_versions: { core: '1.0' }, expected: '见结构化判断',
    required_clues: [key], forbidden_inferences: ['不能声称现场通过'], variants: variant ? ['without-basis'] : [],
    checks: { base: { judgment, required_clues: [key] },
      ...(variant ? { 'without-basis': { judgment: { decision: 'unknown' }, required_clues: [key] } } : {}) },
  });
  const citationIds = (citations: string[]) => citations.map(citation => materials.get(citation)!.id);
  const questions = book('questions', { expected_revision: expected.revision, questions: fixed ?
    Object.entries(fixedQuestions).map(([id, item]) => ({
      id, revision: 1, domain: 'wms', target_keys: ['flow'], role: '仓储调查员', prompt: item.prompt,
      prerequisites: [], model_versions: { core: '1.0' }, expected: item.expected.answer,
      required_clues: citationIds(item.expected.citations), forbidden_inferences: item.expected.forbidden,
      variants: Object.keys(item.variants), checks: Object.fromEntries(
        [['base', item] as const, ...Object.entries(item.variants)].map(([variant, testCase]) =>
          [variant, { judgment: machineRubric[id][variant], required_clues: citationIds(testCase.expected.citations) }]),
      ),
    })) : [
    question('CQ-01', 'approval', { decision: disputed ? 'disputed' : 'accepted' }),
    question('CQ-02', 'stock', { decision: 'allowed' }, true),
    question('CQ-03', 'stock', { decision: 'allowed' }),
    question('CQ-04', 'flow', { decision: disputed ? 'blocked' : 'ready' }),
  ] });
  input('.product-docs/inputs/investigation.json', {
    run_id: task.run_id, inventory_scope: 'warehouse', questions_revision: questions.revision, max_items: 4, lease_seconds: 600,
    scopes: [
      { id: 'approval', title: '审核', target_keys: ['approval'], pending_clues: disputed ? ['approval-dispute'] : [] },
      { id: 'flow', title: '完整入库', target_keys: ['flow'], requires: fixed ? [] : ['approval'] },
      { id: 'stock', title: '库存查询', target_keys: ['stock'],
        ...(operation ? { operations: [{ id: 'stock-total', target, required: true }] } : {}) },
    ],
  });
  const knowledge = (...args: string[]) => run('knowledge', ...args);
  const answer = (question_id: string, decision: string, citations: string[], variant = 'base') =>
    ({ question_id, variant, judgment: { decision }, citations });
  const submit = (claim: { scope: { id: string }, result_input: string, token: string }, record: object,
    findings: object[], answers: object[], observations?: object, dependencies: object[] = []) => {
    input(claim.result_input, { findings, answers, observations, knowledge: {
      schema_version: '2.0', project_id: 'project_7b5f5845-e258-4937-9bee-da9d4aaa0bb9', domains: [], inventory: [], records: [record, ...dependencies],
    } });
    return knowledge('submit', claim.scope.id, claim.token);
  };
  return { root, input, knowledge, required, implemented, stockRef, answer, submit, citationIds, target };
}

test('审核争议阻止完整入库，独立库存可以通过并发布', t => {
  const p = project(t);
  p.knowledge('create');
  const first = p.knowledge('claim', 'codex');
  p.submit(first, approval, [
    { kind: 'rule', title: '审核约定', detail: '需要审批', state: 'supported', sources: [p.required] },
    { kind: 'rule', title: '当前实现', detail: '自动通过', state: 'supported', sources: [p.implemented] },
  ], [p.answer('CQ-01', 'disputed', ['approval'])]);
  const checked = p.knowledge('check', 'approval');
  assert.equal(checked.status, 'blocked');
  assert.equal(checked.questions.passed, 1);
  assert.deepEqual(checked.pending_clues, ['approval-dispute']);
  const developer = p.knowledge('investigation', 'approval');
  assert.equal(developer.candidate.findings[0].sources[0].path, 'requirements.md');
  assert.equal(developer.candidate.findings[1].sources[0].path, 'implementation.md');
  assert.equal(p.knowledge('publish-scope', 'approval').status, 'blocked');
  assert.equal(p.knowledge('released', 'approval').status, 'blocked');
  assert.equal(p.knowledge('publish-scope', 'flow').status, 'blocked');
  const second = p.knowledge('claim', 'codex');
  assert.equal(second.scope.id, 'stock');
  p.submit(second, stock, [{ kind: 'workflow', title: '库存查询', detail: '可独立查询', state: 'supported', sources: [p.stockRef] }],
    [p.answer('CQ-02', 'allowed', ['stock']), p.answer('CQ-02', 'unknown', ['stock'], 'without-basis'), p.answer('CQ-03', 'allowed', ['stock'])]);
  const receipt = p.knowledge('publish-scope', 'stock');
  assert.equal(receipt.status, 'published');
  assert.deepEqual(p.knowledge('publish-scope', 'stock'), receipt);
  assert.deepEqual(receipt.records.map((item: { id: string }) => item.id), [stock.id]);
  assert.deepEqual(p.knowledge('released', 'stock').records, [stock]);
  assert.equal(p.knowledge('investigation').publication.published, 1);
  assert.equal(p.knowledge('investigation').publication.total, 3);
});

test('错误答案、缺引用和遗漏变体按题保留，重试只更正指定题的失败变体', t => {
  const p = project(t);
  p.knowledge('create');
  p.knowledge('claim', 'codex');
  const claim = p.knowledge('claim', 'codex');
  const submitted = p.submit(claim, stock, [
    { kind: 'workflow', title: '库存查询', detail: '可独立查询', state: 'supported', sources: [p.stockRef] },
  ], [p.answer('CQ-02', 'allowed', ['stock']), p.answer('CQ-03', 'allowed', []),
    { ...p.answer('CQ-02', 'unknown', ['stock'], 'without-basis'), judgment: { decision: 'unknown', verified_in_production: true } }]);
  const before = p.knowledge('check', 'stock');
  assert.equal(before.status, 'blocked');
  assert.deepEqual(before.questions, { passed: 0, total: 2, checks_passed: 1, checks_total: 3 });
  assert.deepEqual(before.modeled, { passed: 1, total: 1 });
  assert.deepEqual(before.verified, { passed: 0, total: 0 });
  assert.deepEqual(before.todos, [
    { id: 'CQ-02', passed: false, checks: [{ variant: 'base', code: null }, { variant: 'without-basis', code: 'JUDGMENT_MISMATCH' }] },
    { id: 'CQ-03', passed: false, checks: [{ variant: 'base', code: 'CITATION_MISMATCH' }] },
  ]);
  p.knowledge('pause');
  p.knowledge('resume');
  assert.deepEqual(p.knowledge('investigation', 'stock').question_todos, before.todos);
  const retry = (question: string, base_digest: string, answers: object[]) => {
    p.input('.product-docs/inputs/investigation.json', { base_digest, answers });
    return p.knowledge('retry', 'stock', question);
  };
  const fixed = retry('CQ-02', submitted.candidate_digest, [p.answer('CQ-02', 'unknown', ['stock'], 'without-basis')]);
  assert.equal(fixed.status, 'retried');
  assert.equal(fixed.questions.passed, 1);
  assert.deepEqual(fixed.todos.map((todo: { id: string }) => todo.id), ['CQ-03']);
  assert.deepEqual(p.knowledge('investigation', 'stock').question_todos, fixed.todos);
  assert.deepEqual(fixed.questions.total, before.questions.total);
  assert.equal(p.knowledge('publish-scope', 'stock').status, 'blocked');
  const wrongTarget = retry('CQ-03', fixed.answer_digest, [p.answer('CQ-02', 'allowed', ['stock'])]);
  assert.equal(wrongTarget.status, 'blocked');
  assert.equal(wrongTarget.code, 'RETRY_OUTSIDE_QUESTION');
  const corrected = retry('CQ-03', fixed.answer_digest, [p.answer('CQ-03', 'allowed', ['stock'])]);
  assert.equal(corrected.questions.passed, 2);
  assert.equal(p.knowledge('publish-scope', 'stock').status, 'published');
});

test('运行 OW-01 的四道固定题和七个变体，额外禁推判断与候选缩分母均无法通过', t => {
  const p = project(t, { fixed: true });
  p.knowledge('create');
  p.knowledge('claim', 'codex');
  const claim = p.knowledge('claim', 'codex');
  assert.equal(claim.scope.id, 'flow');
  const answers: [string, string, object, string[]][] = [
    ['CQ-01', 'base', { requirement: 'reject', implementation: 'allow', relation: 'deviation', observation: 'fixture_only' },
      ['收货需求.md#普通仓超收', '收货实现.mjs#ordinaryWarehouseOveragePercent', '样例回执.json#observed_in_fixture']],
    ['CQ-01', 'without-observation', { requirement: 'reject', implementation: 'allow', relation: 'deviation', observation: 'unverified' },
      ['收货需求.md#普通仓超收', '收货实现.mjs#canReceiveOrdinaryWarehouse']],
    ['CQ-02', 'base', { decision: 'allow', cumulative: 110, ceiling: 110 }, ['收货需求.md#累计口径']],
    ['CQ-02', 'above-limit', { decision: 'reject', cumulative: 111, ceiling: 110 }, ['收货需求.md#累计口径']],
    ['CQ-02', 'without-basis', { decision: 'unknown', missing: 'aggregation' }, ['上限摘录.md']],
    ['CQ-03', 'base', { decision: 'unknown', missing: 'warehouse-authorization-scope' },
      ['授权摘录.json#complete', '授权摘录.json#records']],
    ['CQ-03', 'complete-scope', { decision: 'deny', basis: 'complete-default-deny' },
      ['完整授权.json#complete', '完整授权.json#default_permission', '完整授权.json#records']],
    ['CQ-03', 'a-in-time', { decision: 'allow', basis: 'applicable-temporary-grant' }, ['完整授权.json#records']],
    ['CQ-03', 'a-expired', { decision: 'deny', basis: 'expired-exclusive-end-and-default-deny' },
      ['完整授权.json#records', '完整授权.json#default_permission']],
    ['CQ-04', 'base', { path: ['limit', 'receiving-submit', 'overage-text', 'training-and-pdf'], test: 'cumulative-boundary' },
      ['普通仓上限变更.md', '收货实现.mjs#ordinaryWarehouseOveragePercent', '依赖清单.md']],
    ['CQ-04', 'new-exception', {
      path: ['limit', 'receiving-submit', 'overage-text', 'training-and-pdf'], test: 'cumulative-boundary',
      exception: ['supplier-identity', 'missing-proof-denial', 'review-record', 'manual-and-course-review'],
    }, ['普通仓上限变更.md', '收货实现.mjs#ordinaryWarehouseOveragePercent', '依赖清单.md', '直送例外.md#新增入口']],
  ];
  const response = ([question_id, variant, judgment, citations]: typeof answers[number]) =>
    ({ question_id, variant, judgment, citations: p.citationIds(citations) });
  const submitted = p.submit(claim, stock, [
    { kind: 'workflow', title: '提交入库', detail: '提交后进入审批', state: 'supported', sources: [p.required] },
  ], answers.filter(([id]) => id !== 'CQ-03').map(row => {
    const answer = response(row);
    return answer.variant === 'without-observation' ? { ...answer, judgment: { ...answer.judgment, observed_at_site: true } } : answer;
  }));
  const first = p.knowledge('check', 'flow');
  assert.deepEqual(first.questions, { passed: 2, total: 4, checks_passed: 6, checks_total: 11 });
  assert.deepEqual(first.modeled, { passed: 0, total: 1 });
  assert.deepEqual(first.outside, ['stock']);
  assert.deepEqual(first.todos.map((question: { id: string }) => question.id), ['CQ-01', 'CQ-03']);
  p.input('.product-docs/inputs/investigation.json', { base_digest: submitted.candidate_digest,
    answers: answers.filter(([id]) => id === 'CQ-03').map(response) });
  const second = p.knowledge('retry', 'flow', 'CQ-03');
  assert.equal(second.questions.passed, 3);
  p.input('.product-docs/inputs/investigation.json', { base_digest: second.answer_digest,
    answers: answers.filter(([id, variant]) => id === 'CQ-01' && variant === 'without-observation').map(response) });
  const last = p.knowledge('retry', 'flow', 'CQ-01');
  assert.deepEqual(last.questions, { passed: 4, total: 4, checks_passed: 11, checks_total: 11 });
  assert.deepEqual(last.modeled, { passed: 0, total: 1 });
  assert.equal(p.knowledge('publish-scope', 'flow').status, 'blocked');
});

test('只计入与目标输入、角色、构建和结果吻合的实际操作观察', async t => {
  for (const matching of [false, true]) {
    const p = project(t, { operation: true });
    const target = matching ? p.target : { ...p.target, input: { ...p.target.input, revision: 2 } };
    let applied = false;
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/version') {
        return response.end(JSON.stringify({ version: target.build, observation_context: {
          role: target.role, configuration: target.configuration, sources: target.sources,
        } }));
      }
      if (request.method === 'POST') {
        applied = true;
        response.statusCode = 201;
        return response.end(JSON.stringify({ scope: target.scope }));
      }
      response.end(JSON.stringify({ scope: target.scope, quantity: applied ? 42 : 0 }));
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const text_ref = { file: 'requirements.md', block_id: 'stock' };
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    p.input('.product-docs/inputs/verify.json', { target, plan: {
      id: target.journey, role: target.role, target_sources: target.sources,
      observation_for: { scope: target.scope, conclusion: target.conclusion, input: target.input },
      environment: { id: target.environment, base_url: 'http://127.0.0.1:' + address.port,
        expected_build_version: target.build, source_versions: target.sources, version_path: '/version', version_field: 'version' },
      steps: [
        { id: 'refresh', path: '/stock', method: 'POST', expected_status: 201, text_ref,
          checks: [{ id: 'refreshed', type: 'json', path: ['scope'], expected: target.scope, text_ref }] },
        { id: 'read-result', path: '/stock', method: 'GET', expected_status: 200, text_ref,
          checks: [{ id: 'stock-total', type: 'json', path: ['quantity'], expected: 42, text_ref }] },
      ],
    } });
    const { stdout } = await promisify(execFile)(process.execPath, [entry, 'verify', '--runner', 'http', '--json'], { cwd: p.root });
    const result = JSON.parse(stdout);
    assert.equal(result.status, 'passed');
    assert.equal(applied, true);
    p.knowledge('create');
    p.knowledge('claim', 'codex');
    const claim = p.knowledge('claim', 'codex');
    p.submit(claim, stock, [
      { kind: 'workflow', title: '库存刷新', detail: '刷新后读取库存', state: 'supported', sources: [p.stockRef] },
    ], [p.answer('CQ-02', 'allowed', ['stock']), p.answer('CQ-02', 'unknown', ['stock'], 'without-basis'),
      p.answer('CQ-03', 'allowed', ['stock'])], { 'stock-total': result.observation.id });
    const report = p.knowledge('check', 'stock');
    assert.deepEqual(report.questions, { passed: 2, total: 2, checks_passed: 3, checks_total: 3 });
    assert.deepEqual(report.modeled, { passed: 1, total: 1 });
    assert.deepEqual(report.verified, { passed: matching ? 1 : 0, total: 1 });
    assert.equal(report.observations[0].code, matching ? null : 'OBSERVATION_SCOPE_MISMATCH');
    assert.equal(p.knowledge('publish-scope', 'stock').status, matching ? 'published' : 'blocked');
  }
});

test('答对并已建模的范围还须引用应有对象的独立原文', t => {
  const p = project(t);
  p.knowledge('create');
  p.knowledge('claim', 'codex');
  const claim = p.knowledge('claim', 'codex');
  p.submit(claim, stock, [
    { kind: 'workflow', title: '库存查询', detail: '引用了另一功能', state: 'supported', sources: [p.required] },
  ], [p.answer('CQ-02', 'allowed', ['stock']), p.answer('CQ-02', 'unknown', ['stock'], 'without-basis'),
    p.answer('CQ-03', 'allowed', ['stock'])]);
  const report = p.knowledge('publish-scope', 'stock');
  assert.equal(report.status, 'blocked');
  assert.deepEqual(report.missing_evidence, [{ key: 'stock', clue_id: 'stock' }]);
  assert.deepEqual(report.modeled, { passed: 1, total: 1 });
  assert.equal(report.questions.passed, 2);
});

test('前置审核发布后可接续完整流程，并按原摘要复用审核对象', t => {
  const p = project(t, { disputed: false });
  p.knowledge('create');
  const claim = p.knowledge('claim', 'codex');
  p.submit(claim, approval, [{ kind: 'rule', title: '固定批准依据', detail: '审批完成后才可入库',
    state: 'supported', sources: [p.required] }], [p.answer('CQ-01', 'accepted', ['approval'])]);
  assert.equal(p.knowledge('publish-scope', 'approval').status, 'published');
  const next = p.knowledge('claim', 'codex');
  assert.equal(next.scope.id, 'flow');
  const upstream = p.knowledge('released', 'approval').records;
  p.submit(next, flow, [{ kind: 'workflow', title: '入库流程', detail: '审批完成后办理入库',
    state: 'supported', sources: [p.required] }], [p.answer('CQ-04', 'ready', ['flow'])], undefined, upstream);
  assert.equal(p.knowledge('publish-scope', 'flow').status, 'published');
  assert.deepEqual(p.knowledge('released', 'flow').records, [flow]);
});
