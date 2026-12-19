import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/schema/knowledge.ts';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const entry = process.env.RG01_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const seal = <T extends object>({ digest: _previous, ...body }: T & { digest?: string }) => ({ ...body, digest: digest(body) });
const reader = '普通 A 仓按订单累计数量验收，最多超收 5%，按件向下取整。\n';
const [action, evidence, claim] = warehouse.records;
const scopeId = 'receiving';
const owner = 'rg01-independent-reviewer';

function project(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'RG-01 范围正文 '));
  const root = join(parent, 'project');
  const trust = join(parent, 'evaluations.json');
  const ledger = join(parent, 'evaluation-ledger.json');
  mkdirSync(join(root, '.product-docs/inputs/investigation-results'), { recursive: true });
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const write = (path: string, value: unknown) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  write('agreement.md', readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url)));
  const env = { ...process.env, ONTOWICK_EVALUATION_TRUST: trust, ONTOWICK_EVALUATION_LEDGER: ledger };
  for (const name of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|IMPLICIT_WORK_TREE|PREFIX|QUARANTINE_PATH|CONFIG(?:_.*)?)$/i.test(name)) {
      delete env[name];
    }
  }
  const cli = (args: string[], input?: unknown, actor?: string) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 30000, input: input === undefined ? undefined : JSON.stringify(input),
      env: { ...env, ...(actor ? { ONTOWICK_EVALUATION_ACTOR: actor } : {}) },
    });
    assert.ok(result.stdout.trim() || result.stderr.trim(), String(result.error) + result.stderr);
    return JSON.parse(result.stdout || result.stderr);
  };
  const knowledge = (...args: string[]) => cli(['knowledge', ...args]);
  const task = cli(['run', 'create']);
  assert.ok(task.run_id, JSON.stringify(task));
  const source = { source_id: task.source.source_id as string, source_version: task.task.source_version as string };
  const records = [
    action,
    { ...evidence, source_id: source.source_id, source_version: source.source_version, sha256: sha(readFileSync(join(root, 'agreement.md'))) },
    claim,
  ];
  const locators: Record<string, string> = {
    action: '普通 A 仓收货约定', evidence: '最多超收 5%', claim: '按订单订购件数累计计算',
  };
  const clues = records.map(record => ({
    id: record.kind, view: 'requirement', source_id: source.source_id, path: 'agreement.md',
    locator: locators[record.kind], note: '固定收货约定', goal: '确认入库', object: '收货单', action: '确认入库',
    phase: '确认', dimension: 'requirement', operation_kind: 'read', check: 'visible_result', record,
  }));
  const excluded = [
    { id: 'permission', locator: '启用普通仓超收策略', check: 'permission' },
    { id: 'filter', locator: '等于上限时允许确认', check: 'filter' },
    { id: 'freshness', locator: '撤销的收货量不计入', check: 'freshness' },
  ].map(item => ({
    ...item, view: 'requirement', source_id: source.source_id, path: 'agreement.md',
    note: '本范围只核可见结果', goal: '确认入库', object: '收货单', action: '确认入库',
    phase: '确认', dimension: 'requirement', operation_kind: 'read', applicability: 'not_applicable',
  }));
  const routeClues = [...clues, ...excluded];
  const heads = new Map<string, string>();
  const inventory = (kind: string, value: object) => {
    write('.product-docs/inputs/inventory.json', { scope: 'warehouse', base_digest: heads.get(kind) ?? null, ...value });
    const result = cli(['inventory', 'save', kind]);
    assert.ok(result.digest, JSON.stringify(result));
    heads.set(kind, result.digest);
    return result;
  };
  const pin = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
  const route = { run_id: task.run_id, views: views.map(view => ({ view, status: 'inspected', reason: '固定样例' })), unavailable_sources: [] };
  const entryRoute = inventory('entry', { ...route, clues: routeClues.map(({ record: _record, ...clue }) => clue) });
  const writeRoute = inventory('write', { ...route, clues: [] });
  const candidates = inventory('candidates', {
    reviewer: 'fixture-reviewer', routes: { entry: pin(entryRoute), write: pin(writeRoute) },
    decisions: [
      ...clues.map(({ id }) => ({ id, disposition: 'included', reason: '固定原件' })),
      ...excluded.map(({ id }) => ({ id, disposition: 'excluded', reason: '本范围只核可见结果', recheck: '范围扩大时再核对该阶段' })),
    ],
  });
  const targets = clues.map(clue => ({
    id: clue.record.id, key: clue.record.kind === 'claim' ? clue.record.key : clue.id, kind: clue.record.kind, clue_id: clue.id,
  }));
  const expected = inventory('expected', { candidates_revision: candidates.revision, targets });
  const questions = inventory('questions', {
    expected_revision: expected.revision,
    questions: [{
      id: 'CQ-01', revision: 1, domain: 'wms', target_keys: targets.map(target => target.key), role: '仓管员',
      prompt: '普通仓最多可以超收多少？', prerequisites: [], model_versions: { core: '1.0', wms: '1.2' },
      expected: '最多超收 5%', required_clues: ['claim'], forbidden_inferences: ['不能声称现场通过'], variants: [],
      checks: { base: { judgment: { decision: 'allow', amount: '5' }, required_clues: ['claim'] } },
    }],
  });
  write('.product-docs/inputs/investigation.json', {
    run_id: task.run_id, inventory_scope: 'warehouse', questions_revision: questions.revision,
    max_items: 2, lease_seconds: 600,
    scopes: [{ id: scopeId, title: '普通仓收货', target_keys: targets.map(target => target.key) }],
  });
  const created = knowledge('create');
  assert.equal(created.status, 'created', JSON.stringify(created));
  const findings = clues.map(({ path, locator }) => ({
    kind: 'rule', title: locator, detail: locator, state: 'supported',
    sources: [{ source_id: source.source_id, path, locator }],
  }));
  const knowledgeBody = {
    schema_version: '2.0', project_id: warehouse.project_id, base_digest: null,
    domains: warehouse.domains, inventory: warehouse.inventory, records,
  };
  const submit = (extra: Record<string, unknown> = {}) => {
    const claimed = knowledge('claim', 'codex');
    write(claimed.result_input, {
      findings, knowledge: { ...knowledgeBody, ...extra },
      answers: [{ question_id: 'CQ-01', variant: 'base', judgment: { decision: 'allow', amount: '5' }, citations: ['claim'] }],
    });
    return { claimed, submitted: knowledge('submit', claimed.scope.id, claimed.token) };
  };
  return { parent, root, trust, write, cli, knowledge, records, source, submit, knowledgeBody };
}

function readerBinding(sources: Record<string, string>) {
  return {
    scopes: [{ id: scopeId, inventory_revision: 'v1', sources, completeness: 'complete', pending: [] }],
    dependencies: [{
      kind: 'direct', owner: { id: claim.id, revision: 1 }, target: { id: evidence.id, revision: 1 },
      reason: '收货约定支持超收上限', valid_time: { from: '2026-12-12T11:00:00Z', to: null },
    }],
    documents: [{ id: 'training', draft_path: null, proposed: reader }],
  };
}

test('首次独立范围发布写入已审读者正文，旧版无正文候选仍可发布', t => {
  const withReader = project(t);
  withReader.submit(readerBinding({ [withReader.source.source_id]: withReader.source.source_version }));
  assert.equal(withReader.knowledge('check', scopeId).status, 'ready');
  const published = withReader.knowledge('publish-scope', scopeId);
  assert.equal(published.status, 'published', JSON.stringify(published));
  const current = withReader.knowledge('read');
  assert.equal(current.documents?.[0]?.markdown, reader);
  assert.equal(current.scopes?.[0]?.id, scopeId);
  withReader.write('.product-docs/inputs/knowledge.json', withReader.knowledgeBody);
  assert.equal(withReader.knowledge('save').diagnostics[0].code, 'SCOPE_REVIEW_REQUIRED');

  const legacy = project(t);
  legacy.submit();
  assert.equal(legacy.knowledge('publish-scope', scopeId).status, 'published');
  assert.equal(legacy.knowledge('read').documents, undefined);
});

test('未绑定当前审核范围的正文不能随首次发布写入', t => {
  const p = project(t);
  p.submit({
    scopes: [{ id: 'other-scope', inventory_revision: 'v1', sources: { [p.source.source_id]: p.source.source_version },
      completeness: 'complete', pending: [] }],
    dependencies: [],
    documents: [{ id: 'training', draft_path: null, proposed: reader }],
  });
  const blocked = p.knowledge('publish-scope', scopeId);
  assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
  assert.equal(p.knowledge('read').status, 'blocked');
});

test('正式范围与独立评测授权后，RAG 导出所选读者正文', t => {
  const p = project(t);
  p.submit(readerBinding({ [p.source.source_id]: p.source.source_version }));
  const published = p.knowledge('publish-scope', scopeId);
  assert.equal(published.status, 'published', JSON.stringify(published));
  const current = p.knowledge('read');
  const binding = {
    scope: scopeId, role: '仓管员', purpose: 'rag', language: 'zh-CN', product_version: '2026.12',
    revision: current.revision, valid_at: '2026-12-12T11:00:00Z', known_at: '2026-12-12T12:00:00Z',
  };
  p.write('.product-docs/inputs/select.json', { ...binding, targets: [claim.id] });
  p.write('.product-docs/rag-distribution.json', {
    version: 1, project: 'warehouse-demo', knowledge_digest: current.digest, endpoint: 'http://127.0.0.1:19380',
    dataset: 'demo-dataset', items: [{ target: claim.id, title: '普通仓收货', questions: ['最多能多收多少货？'] }],
  });
  const denied = p.cli(['rag', 'export']);
  assert.equal(denied.status, 'blocked', JSON.stringify(denied));

  const domain = current.models.domains.find((item: { namespace: string }) => item.namespace === 'wms');
  const baseline = { project_id: warehouse.project_id, revision: current.revision, digest: current.digest };
  const deliveryScope = {
    ...reliability.scope_reports[0].scope, id: scopeId, purpose: 'delivery',
    domain_model: { version: domain.version, digest: domain.digest },
  };
  const review = seal({
    ...reliability.scope_reports[0], baseline, scope: deliveryScope, reviewed_at: '2026-12-12T11:00:00Z',
    inventory: { independence: 'independent', candidates: reliability.scope_reports[0].inventory.questions,
      expected: reliability.scope_reports[0].inventory.questions, questions: reliability.scope_reports[0].inventory.questions },
    sources: [{ id: evidence.id, revision: 1, digest: p.records[1].sha256 }],
  });
  const { evaluation: _evaluation, ...managed } = review;
  const managedReview = seal(managed);
  const risk = reliability.risks[0];
  const open = {
    id: 'rg01-delivery', revision: 1, baseline, scope: deliveryScope, risk, review_digest: managedReview.digest,
    benchmark: managedReview.inventory.questions, policy: { version: 'pilot-1', digest: digest('pilot-1') },
    expires_at: '2027-01-01T00:00:00Z', adjudicator: owner,
    cases: [
      { id: 'positive', unit: { scenario: 'positive', phase: '确认入库', conditions: '普通仓', expected: '核对本例全部约束' },
        question: '核对样例约束', origin: 'benchmark', critical: true, evidence: [digest('独立源码和测试:positive')] },
      { id: 'fault', unit: { scenario: 'fault', phase: '确认入库', conditions: '普通仓', expected: '核对本例全部约束' },
        question: '核对样例约束', origin: 'injection', critical: true, evidence: [digest('独立源码和测试:fault')] },
    ],
  };
  const ev = (verb: string, input: unknown, actor = owner) => p.cli(['evaluation', verb, ...(verb === 'publish' ? ['--yes'] : [])], input, actor);
  assert.equal(ev('open', open).status, 'completed');
  const predict = (sample: string, level: string, rely: boolean) => ({
    sample, level, may_rely_on_scope: rely, answer: '样例结论', gaps: ['gap'], citations: ['citation'],
    next_action: '核对', receipt_digest: digest(sample + level),
  });
  const judge = (sample: string, verdict: object = {}) => {
    const blind = ev('blind', { sample });
    assert.equal(blind.status, 'completed', JSON.stringify(blind));
    return ev('judge', { sample, blind_digest: blind.blind_digest, factual_error: false, omissions: 0,
      usable: true, defect_detected: false, ...verdict });
  };
  assert.equal(ev('freeze', predict('positive', 'A', true), 'predictor').status, 'completed');
  assert.equal(judge('positive').status, 'completed');
  assert.equal(ev('freeze', predict('fault', 'C', false), 'predictor').status, 'completed');
  assert.equal(judge('fault', { usable: false, defect_detected: true }).status, 'completed');
  const authorized = ev('publish', {});
  assert.equal(authorized.status, 'completed', JSON.stringify(authorized));
  const report = authorized.report;
  const bundle = seal({
    ...reliability, baseline, evaluations: [report],
    phases: reliability.phases.map(phase => ({ ...phase, scope: scopeId })),
    checks: reliability.checks.map(check => ({ ...check, evidence_types: ['required'] })),
    relations: reliability.relations,
    scope_reports: [seal({ ...managedReview, evaluation: { id: report.id, revision: report.revision, digest: report.digest } })],
  });
  p.write('docs/knowledge/reliability/' + String(current.revision).padStart(16, '0') + '.json', bundle);
  p.write('.product-docs/inputs/rag-selection.json', {
    ...binding, targets: [claim.id], records: p.records.map(({ id, revision }) => ({ id, revision })),
    items: [{
      target: claim.id, document: 'training', sha256: sha(reader), images: [],
      decision: { report: managedReview.id, bundleDigest: bundle.digest, domain: 'wms',
        action: reliability.checks[0].action, phase: 'confirm',
        conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' } },
    }],
    distribution: {
      project: 'warehouse-demo', endpoint: 'http://127.0.0.1:19380', dataset: 'demo-dataset',
      items: [{ target: claim.id, title: '普通仓收货', questions: ['最多能多收多少货？'] }],
    },
  });
  const helper = spawnSync(process.execPath, [fileURLToPath(new URL('../fixtures/rg-01/authorize-rag-selection.mjs', import.meta.url)), entry], {
    cwd: p.root, encoding: 'utf8', env: { ...process.env, ONTOWICK_EVALUATION_TRUST: p.trust },
  });
  assert.equal(helper.status, 0, helper.stdout + helper.stderr);
  const exported = p.cli(['rag', 'export']);
  assert.equal(exported.status, 'completed', JSON.stringify(exported));
  const handbook = readFileSync(join(p.root, exported.directory, 'manual.md'), 'utf8');
  assert.match(handbook, /最多超收 5%/);
});
