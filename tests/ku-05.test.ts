import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import seed from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import type { ReadVerificationMaterial } from '../src/core/maintenance/verification-contract.ts';

const entry = resolve(process.env.KU05_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url)));
const verification = process.env.KU05_ENTRY
  ? pathToFileURL(resolve(entry, '../core/maintenance/verification.js')).href
  : new URL('../src/core/maintenance/verification.ts', import.meta.url).href;
const queryModule = process.env.KU05_ENTRY
  ? pathToFileURL(resolve(entry, '../core/query/index.js')).href
  : new URL('../src/core/query/index.ts', import.meta.url).href;
const file = 'receipt-rule.ts';
const model = 'fixture-economy';
const claimId = seed.records.find(record => record.kind === 'claim')!.id;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const query = async (root: string, revision?: number) => {
  const { queryLocalKnowledge } = await import(queryModule);
  return queryLocalKnowledge(root, { text: claimId, revision });
};
const rule = (limit: number) => `export const limit = ${limit};
export const allowsReceipt = (ordered: number, actual: number) => actual <= ordered + Math.floor(ordered * limit / 100);
权限核对
筛选核对
时效核对
可见结果核对
`.replace(/^(.*核对)$/gm, '// $1');

async function setup(t: TestContext, { missingTest = false, publish = true, disputed = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'KU-05 审核发布 '));
  const maintenanceScope = disputed ? '普通仓收货' : 'stock';
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(join(root, '.product-docs/inputs/investigation-results'), { recursive: true });
  const input = (name: string, data: unknown) =>
    writeFileSync(join(root, '.product-docs/inputs', name + '.json'), JSON.stringify(data));
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 90000 });
    assert.ok(result.stdout || result.stderr, String(result.error));
    return JSON.parse(result.stdout || result.stderr);
  };
  const knowledge = (...args: string[]) => cli('knowledge', ...args);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.invalid', ...args], { stdio: 'pipe' }).toString().trim();
  writeFileSync(join(root, '.gitignore'), '.product-docs/\ndocs/knowledge/\n');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  const manual = Buffer.from('人工维护的收货说明\r\n');
  writeFileSync(join(root, 'manual.md'), manual);
  writeFileSync(join(root, file), rule(5));
  if (disputed) writeFileSync(join(root, 'supplier.md'), '合同要求供应商例外须审批。\n系统实现按供应商白名单免审批。\n');
  git('init', '-b', 'main');
  git('add', '.');
  git('commit', '-m', '普通仓 5% 基线');
  const oldRun = cli('run', 'create');
  const knowledgeAt = (run: { source: { source_id: string }; task: { source_version: string } },
    limit: number, revision: number, base: string | null) => {
    const data = structuredClone(seed);
    const evidence = data.records.find(record => record.kind === 'evidence')!;
    Object.assign(evidence, { revision, source_id: run.source.source_id, source_version: run.task.source_version,
      path: file, locator: `limit = ${limit}`, sha256: sha(rule(limit)), collected_at: '2020-01-01T00:00:00Z' });
    const claim = data.records.find(record => record.kind === 'claim')!;
    Object.assign(claim, { revision, value: { ...claim.value, amount: String(limit) },
      valid_time: { from: '2020-01-01T00:00:00Z', to: null }, record_time: { from: '2020-01-01T00:00:00Z', to: null } });
    return { ...data, base_digest: base };
  };
  input('knowledge', knowledgeAt(oldRun, 5, 1, null));
  const old = knowledge('save');
  assert.equal(old.status, 'completed', JSON.stringify(old));
  input('maintenance-authorization', { base_revision: 0, scopes: [{ scope_id: maintenanceScope, materials: [file] }],
    models: [model], actions: ['read', 'dispatch', 'claim', 'submit', ...(publish ? ['publish'] : [])], budget_limit: 2 });
  assert.equal(cli('maintenance', 'authorization', 'grant', '--yes').status, 'active');
  input('task-delivery', { mode: 'change', paths: [file] });
  assert.equal(cli('context', '普通仓上限改为 10%', '--task-id', 'delivery').checkpoint, 0);
  input('maintenance-closeout', { project_id: seed.project_id, run_id: oldRun.run_id, model,
    items: [{ scope_id: maintenanceScope, paths: [file], units: 2 }] });
  assert.equal(cli('maintenance', 'closeout', 'prepare', 'delivery').status, 'prepared');
  writeFileSync(join(root, file), rule(10));
  const { allowsReceipt } = await import(pathToFileURL(join(root, file)).href);
  assert.equal(allowsReceipt(100, 110), true);
  assert.equal(allowsReceipt(100, 111), false);
  input('task-delivery.finish', { checkpoint: 0, status: 'completed', summary: '脱敏普通仓边界检查',
    files: { [file]: sha(rule(10)) },
    checks: [{ path: file, expected: '110 放行，111 拒绝', actual: '110 放行，111 拒绝' }] });
  assert.equal(cli('finish', 'delivery', '--attempt', 'finish').status, 'completed');
  const closed = cli('maintenance', 'closeout', 'finish', 'delivery');
  const batch = closed.batch;
  assert.equal(batch?.items[0]?.status, 'processing', JSON.stringify(closed));
  const item = batch.items[0];
  const { runMaintenanceVerification } = await import(verification);
  const submitted = await runMaintenanceVerification(root, batch.id, item.request.id, async (_handoff: unknown, read: ReadVerificationMaterial) => {
    assert.equal(await read(file, 'after'), rule(10));
    assert.equal(await read(file, 'before'), rule(5));
    return { status: 'completed', call: { host: 'codex', model, session_id: 'disposable-verifier' },
      output: { summary: '普通仓上限 10%', conditions: ['普通仓，订单 100 件'], exceptions: [],
        citations: [{ path: file, version: 'before', line: 1 }, ...[1, 3, 4, 5, 6].map(line => ({ path: file, version: 'after', line }))],
        tests: missingTest ? [] : [{ evidence_id: item.test_evidence[0], result: 'passed' }], pending: ['线上部署和角色待查'] } };
  }, { timeoutMs: 10000 });
  assert.equal(submitted.status, 'submitted');
  const run = cli('run', 'create');
  const data = knowledgeAt(run, 10, 2, old.digest);
  const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];
  const records = data.records;
  const clues = records.map((record, index) => ({
    id: 'stock-' + index, view: 'menu', source_id: run.source.source_id, path: file,
    locator: index === 0 ? '权限核对' : index === 1 ? '筛选核对' : 'limit = 10',
    note: '固定收货规则', goal: 'stock', object: '仓储单', action: 'stock', phase: '页面', dimension: 'entry',
    operation_kind: 'read', check: ['permission', 'filter', 'freshness'][index],
    record,
  }));
  const visible = { ...records[0], id: 'action_03dd3207-61ea-4af9-b21d-000000000004', name: '查看确认结果', revision: 1 };
  records.push(visible);
  clues.push({ ...clues[0], id: 'stock-visible', locator: '可见结果核对', check: 'visible_result', record: visible });
  const supplier = { ...visible, id: 'action_03dd3207-61ea-4af9-b21d-000000000005', name: '供应商例外审批' };
  const supplierClues = [
    { id: 'supplier-contract', locator: '合同要求供应商例外须审批', view: 'requirement', dimension: 'requirement' },
    { id: 'supplier-implementation', locator: '系统实现按供应商白名单免审批', view: 'configuration', dimension: 'implementation' },
  ].map(clue => ({ ...clue, source_id: run.source.source_id, path: 'supplier.md', note: '待确认供应商例外',
    goal: '确认供应商例外', object: '供应商', action: '确认例外', phase: '审批' }));
  const inventory = (kind: string, body: object) => {
    input('inventory', { scope: 'warehouse', base_digest: null, ...body });
    const result = cli('inventory', 'save', kind);
    assert.ok(result.digest, JSON.stringify(result));
    return { revision: result.revision, digest: result.digest };
  };
  const route = { run_id: run.run_id, views: views.map(view => ({ view, status: 'inspected', reason: '已独立核对隔离原件' })),
    unavailable_sources: [] };
  const entryRoute = inventory('entry', { ...route, clues: [
    ...clues.map(({ record, ...clue }) => clue), ...(disputed ? [supplierClues[0]] : []),
  ] });
  const writeRoute = inventory('write', { ...route, clues: disputed ? [supplierClues[1]] : [] });
  const candidates = inventory('candidates', { reviewer: 'warehouse-reviewer', routes: { entry: entryRoute, write: writeRoute },
    decisions: [
      ...clues.map(({ id }) => ({ id, disposition: 'included', reason: '独立两路审核' })),
      ...(disputed ? supplierClues.map(({ id }) => ({ id, disposition: id === 'supplier-contract' ? 'included' : 'pending',
        reason: '合同与实现结论不一致', ...(id === 'supplier-implementation' ? { owner_question: '白名单供应商是否免审批？' } : {}) })) : []),
    ] });
  const targets = clues.map(({ id, record }) => ({
    id: record.id, key: record.key ?? id, kind: record.kind, clue_id: id,
  }));
  const expected = inventory('expected', { candidates_revision: candidates.revision, targets: [
    ...targets, ...(disputed ? [{ id: supplier.id, key: 'supplier', clue_id: 'supplier-contract', kind: 'action' }] : []),
  ] });
  const judgment = { decision: 'allow' };
  const question = {
    id: 'overage', revision: 1, domain: 'warehouse', target_keys: targets.map(target => target.key),
    role: '仓管员', prompt: '订单 100，已收 110，能否确认？', prerequisites: [], model_versions: { core: '1.0' },
    expected: '可确认', required_clues: ['stock-2'], forbidden_inferences: ['禁止推断线上部署状态'], variants: ['quantity-111'],
    checks: { base: { judgment, required_clues: ['stock-2'] },
      'quantity-111': { judgment: { decision: 'deny' }, required_clues: ['stock-2'] } },
  };
  const supplierJudgment = { decision: 'disputed' };
  const questions = inventory('questions', { expected_revision: expected.revision, questions: [
    question, ...(disputed ? [{ ...question, id: 'supplier', target_keys: ['supplier'], prompt: '白名单供应商可否免审批？',
      expected: '合同与实现不一致', required_clues: ['supplier-contract'], variants: [], checks: {
        base: { judgment: supplierJudgment, required_clues: ['supplier-contract'] },
      } }] : []),
  ] });
  input('investigation', { run_id: run.run_id, inventory_scope: 'warehouse', questions_revision: questions.revision,
    max_items: 2, lease_seconds: 600, scopes: [
      { id: 'stock', title: '普通仓', target_keys: targets.map(target => target.key),
        ...(disputed ? { maintenance_scope: maintenanceScope } : {}) },
      ...(disputed ? [{ id: 'supplier', title: '供应商例外', target_keys: ['supplier'], pending_clues: ['supplier-implementation'] }] : []),
    ] });
  assert.equal(knowledge('create').status, 'created');
  const payload = { knowledge: data, findings: clues.map(({ source_id, path, locator }) => ({
    kind: 'rule', title: locator, detail: locator, state: 'supported', sources: [{ source_id, path, locator }],
  })), answers: [
    { question_id: 'overage', variant: 'base', judgment, citations: ['stock-2'] },
    { question_id: 'overage', variant: 'quantity-111', judgment: { decision: 'deny' }, citations: ['stock-2'] },
  ] };
  const review = () => {
    input('maintenance-scope-review', payload);
    return knowledge('review-maintenance', 'stock', submitted.receipt_id, '--yes');
  };
  const submitDispute = () => {
    assert.ok(disputed);
    const claim = knowledge('claim', 'warehouse-reviewer');
    assert.equal(claim.scope.id, 'supplier');
    writeFileSync(join(root, claim.result_input), JSON.stringify({
      knowledge: { ...data, domains: [], inventory: [], records: [supplier] },
      findings: supplierClues.map(({ source_id, path, locator }) => ({
        kind: 'rule', title: locator, detail: locator, state: 'supported', sources: [{ source_id, path, locator }],
      })),
      answers: [{ question_id: 'supplier', variant: 'base', judgment: supplierJudgment, citations: ['supplier-contract'] }],
    }));
    return knowledge('submit', 'supplier', claim.token);
  };
  return { root, manual, input, cli, git, knowledge, submitted, old, payload, review, batch, item, submitDispute };
}

test('只读查询查证和发布状态无需取得授权写锁', async t => {
  const p = await setup(t);
  const maintenance = join(p.root, '.product-docs', 'maintenance');
  const lock = join(maintenance, 'authorization.json.write-lock');
  mkdirSync(lock);
  const owner = 'owner-' + process.pid + '-00000000-0000-4000-8000-000000000000';
  writeFileSync(join(lock, owner), '');
  const before = readdirSync(maintenance, { recursive: true }).sort();

  const results = [
    p.cli('maintenance', 'verification', 'status', p.batch.id, p.item.request.id),
    p.cli('maintenance', 'verification', 'candidate', p.submitted.receipt_id),
    p.knowledge('maintenance-status', p.submitted.receipt_id),
  ];
  assert.deepEqual(results.map(result => result.status), ['submitted', 'submitted', 'submitted']);
  assert.equal(p.cli('maintenance', 'verification', 'handoff', p.submitted.receipt_id).status, 'submitted');
  assert.deepEqual(readdirSync(maintenance, { recursive: true }).sort(), before);
  assert.deepEqual(readdirSync(lock), [owner]);
});

test('KU-09 收尾区分查证提交、待独立审核、正式发布及过期历史', async t => {
  const p = await setup(t);
  const delivery = () => p.cli('maintenance', 'closeout', 'status', p.batch.id).delivery;
  const handoff = () => p.cli('maintenance', 'verification', 'handoff', p.submitted.receipt_id).evidence;
  assert.deepEqual(handoff().publication, { status: 'unpublished', review: 'pending' });
  assert.deepEqual(delivery().submitted, [p.item.id]);
  assert.deepEqual(delivery().awaiting_review, []);
  assert.deepEqual(delivery().published, []);
  assert.equal(p.review().status, 'candidate_submitted');
  assert.equal(p.review().status, 'candidate_submitted');
  assert.deepEqual(delivery().submitted, []);
  assert.deepEqual(delivery().awaiting_review, [p.item.id]);
  assert.deepEqual(handoff().publication, { status: 'unpublished', review: 'awaiting_review' });
  assert.deepEqual(delivery().published, []);
  const release = p.knowledge('publish-scope', 'stock');
  assert.equal(release.status, 'published', JSON.stringify(release));
  assert.deepEqual(p.knowledge('publish-scope', 'stock'), release);
  const published = delivery();
  assert.deepEqual(published.awaiting_review, []);
  assert.equal(published.published.length, 1);
  assert.equal(published.published_count, 1);
  assert.equal(published.published[0].knowledge_revision, 2);
  assert.equal(published.published[0].publication_receipt, release.publication_receipt);
  assert.deepEqual(published.current, [release.knowledge_digest]);
  assert.deepEqual(handoff().publication, { status: 'published', current: true, revision: 2 });
  const restart = spawnSync(process.execPath, [entry, 'hook', '--owner', 'product-docs'], { cwd: p.root, encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'after-publication', cwd: p.root }) });
  assert.equal(restart.status, 0, restart.stderr);
  assert.ok(restart.stdout, restart.stderr);
  assert.doesNotMatch(restart.stdout, /maintenance closeout/);
  writeFileSync(join(p.root, file), rule(12));
  const history = delivery();
  assert.equal(history.published_count, 1);
  assert.deepEqual(history.current, []);
  assert.equal(history.published[0].knowledge_digest, release.knowledge_digest);
  assert.equal(history.published[0].current, false);
  assert.equal(handoff().applicability, 'needs_recheck');
  assert.deepEqual(handoff().publication, { status: 'published', current: false, revision: 2 });
});

test('KU-05 普通仓已提交候选仍需独立审核才能发布', async t => {
  const p = await setup(t, { disputed: true });
  const status = () => p.knowledge('maintenance-status', p.submitted.receipt_id);
  assert.equal(status().status, 'submitted');
  assert.equal(p.knowledge('review-maintenance', 'stock', p.submitted.receipt_id).status, 'blocked');
  assert.equal(p.knowledge('publish-scope', 'stock').code, 'MAINTENANCE_REVIEW_REQUIRED');
  const generic = p.knowledge('claim', 'codex');
  writeFileSync(join(p.root, generic.result_input), JSON.stringify(p.payload));
  assert.equal(p.knowledge('submit', 'stock', generic.token).code, 'MAINTENANCE_REVIEW_REQUIRED');
  p.input('maintenance-scope-review', { ...p.payload, answers: p.payload.answers.slice(0, 1) });
  assert.equal(p.knowledge('review-maintenance', 'stock', p.submitted.receipt_id, '--yes').status, 'candidate_submitted');
  assert.equal(p.knowledge('check', 'stock').status, 'blocked');
  assert.equal(status().code, 'MAINTENANCE_REVIEW_BLOCKED');
  assert.equal(p.review().status, 'candidate_submitted');
  assert.equal(p.submitDispute().status, 'candidate_submitted');
  const dispute = p.knowledge('publish-scope', 'supplier');
  assert.equal(dispute.status, 'blocked');
  assert.match(JSON.stringify(p.knowledge('investigation', 'supplier')), /合同要求供应商例外须审批.*系统实现按供应商白名单免审批/);
  assert.equal(status().status, 'awaiting_review');
  assert.equal(p.knowledge('check', 'stock').status, 'ready');
  const release = p.knowledge('publish-scope', 'stock');
  assert.equal(release.status, 'published', JSON.stringify(release));
  assert.equal(release.knowledge_revision, 2);
  assert.ok(release.unresolved.some((item: { code: string }) => item.code === 'MAINTENANCE_VERIFICATION_PENDING'));
  const receipt = status();
  assert.deepEqual(receipt, status());
  assert.equal(receipt.current, true, JSON.stringify(receipt));
  assert.equal(receipt.batch_id, p.batch.id);
  assert.equal(receipt.request_id, p.item.request.id);
  assert.equal(receipt.knowledge_digest, release.knowledge_digest);
  assert.equal(receipt.publication_receipt, release.publication_receipt);
  assert.deepEqual(receipt.pending_checks, ['线上部署和角色待查']);
  assert.deepEqual(p.knowledge('publish-scope', 'stock'), release);
  const now = p.cli('locate', claimId);
  const old = p.cli('locate', claimId, '--revision', '1');
  assert.equal(now.results?.[0]?.record.value.amount, '10', JSON.stringify(now));
  assert.equal(old.results?.[0]?.record.value.amount, '5', JSON.stringify(old));
  assert.match(JSON.stringify(now.results[0].sources), /limit = 10/);
  assert.match(JSON.stringify(old.results[0].sources), /limit = 5/);
  const original = now.results[0].sources.find((source: { path: string }) => source.path === file);
  assert.equal(sha(readFileSync(join(p.root, original.path), 'utf8')), original.sha256);
  assert.deepEqual(readFileSync(join(p.root, 'manual.md')), p.manual);
  writeFileSync(join(p.root, file), rule(11));
  assert.deepEqual(status(), { ...receipt, current: false });
  assert.equal(p.cli('maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
  assert.equal(status().receipt_id, undefined);
});

test('KU-05 后续来源变化、切换分支和撤权均保留旧知识', async t => {
  const p = await setup(t);
  assert.equal(p.review().status, 'candidate_submitted');
  writeFileSync(join(p.root, file), rule(11));
  assert.equal(p.knowledge('publish-scope', 'stock').code, 'MAINTENANCE_SOURCE_CHANGED');
  writeFileSync(join(p.root, file), rule(10));
  p.git('switch', '-c', 'another-branch');
  assert.equal(p.knowledge('publish-scope', 'stock').code, 'MAINTENANCE_SOURCE_CHANGED');
  p.git('switch', 'main');
  const other = mkdtempSync(join(tmpdir(), 'KU-05 第二工作树 '));
  t.after(() => rmSync(other, { recursive: true, force: true, maxRetries: 5 }));
  p.git('worktree', 'add', '--detach', other, 'HEAD');
  for (const dir of ['maintenance', 'investigation']) cpSync(join(p.root, '.product-docs', dir),
    join(other, '.product-docs', dir), { recursive: true });
  const compare = spawnSync(process.execPath, [entry, 'knowledge', 'maintenance-status', p.submitted.receipt_id, '--json'],
    { cwd: other, encoding: 'utf8', timeout: 90000 });
  assert.equal(JSON.parse(compare.stdout || compare.stderr).code, 'VERIFICATION_RECEIPT_NOT_FOUND');
  assert.equal(p.git('worktree', 'remove', '--force', other), '');
  assert.equal(p.cli('maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
  const settlement = p.cli('maintenance', 'verification', 'settle', p.batch.id, p.item.request.id, '--yes');
  assert.equal(settlement.status, 'settled');
  assert.equal(settlement.used_units, 1);
  assert.equal(settlement.candidate, undefined);
  assert.equal(p.cli('maintenance', 'verification', 'candidate', p.submitted.receipt_id).code, 'authorization_revoked');
  assert.equal(p.knowledge('publish-scope', 'stock').code, 'authorization_revoked');
  const hidden = p.knowledge('maintenance-status', p.submitted.receipt_id);
  assert.equal(hidden.code, 'authorization_revoked');
  assert.equal(hidden.receipt_id, undefined);
  assert.equal(hidden.batch_id, undefined);
  assert.equal((await query(p.root)).digest, p.old.digest);
});

test('KU-05 关键测试缺失时提出对应待办，直接发布也被拦截', async t => {
  const p = await setup(t, { missingTest: true });
  const blocked = p.review();
  assert.equal(blocked.code, 'MAINTENANCE_TEST_EVIDENCE_REQUIRED');
  assert.deepEqual(blocked.missing_tests, p.item.test_evidence);
  assert.deepEqual(p.cli('maintenance', 'verification', 'handoff', p.submitted.receipt_id).evidence.publication, {
    status: 'unpublished', review: 'blocked', code: 'MAINTENANCE_TEST_EVIDENCE_REQUIRED',
  });
  assert.equal(p.knowledge('publish-scope', 'stock').status, 'blocked');
  assert.equal((await query(p.root)).digest, p.old.digest);
});

test('KU-05 审核通过后仍须有当前发布授权', async t => {
  const p = await setup(t, { publish: false });
  assert.equal(p.review().status, 'candidate_submitted');
  assert.equal(p.knowledge('check', 'stock').status, 'ready');
  assert.equal(p.knowledge('publish-scope', 'stock').code, 'action_not_allowed');
  assert.equal((await query(p.root)).digest, p.old.digest);
});

function launchPublication(t: TestContext, root: string, edge?: 'before' | 'after' | 'drift') {
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs/promises';
    import { resolve } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { once } from 'node:events';
    const link = fs.link;
    fs.link = async (from, to) => {
      if (${JSON.stringify(edge)} === 'drift' && /docs[/\\\\]knowledge[/\\\\]scope-reports[/\\\\]/.test(to)) {
        await fs.writeFile(resolve(${JSON.stringify(file)}), ${JSON.stringify(rule(11))});
      }
      if (!/docs[/\\\\]knowledge[/\\\\]revisions[/\\\\]\\d{16}\\.json$/.test(to)) return link(from, to);
      if (${JSON.stringify(edge)} === 'drift') return link(from, to);
      const before = ${JSON.stringify(edge)} === 'before';
      const result = before ? undefined : await link(from, to);
      process.stderr.write('KU05_BOUNDARY\\n');
      process.stdin.resume();
      await once(process.stdin, 'data');
      return before ? link(from, to) : result;
    };
    syncBuiltinESMExports();
  `);
  const child = spawn(process.execPath, [...(edge ? ['--import', preload] : []),
    entry, 'knowledge', 'publish-scope', 'stock', '--json'], { cwd: root, stdio: 'pipe' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr }));
  const boundary = edge && edge !== 'drift' ? Promise.race([
    once(child.stderr, 'data').then(([chunk]) => assert.match(String(chunk), /KU05_BOUNDARY/)),
    exited.then(result => { throw new Error('发布在边界前退出 ' + JSON.stringify(result)); }),
  ]) : undefined;
  return { exited, boundary, kill: () => child.kill('SIGKILL') };
}

test('KU-05 两个进程竞争同一候选，仅生效一个修订', { timeout: 180_000 }, async t => {
  const p = await setup(t);
  assert.equal(p.review().status, 'candidate_submitted');
  const results = await Promise.all([launchPublication(t, p.root).exited, launchPublication(t, p.root).exited]);
  const published = results.filter(item => item.code === 0).map(item => JSON.parse(item.stdout));
  assert.ok(published.length, JSON.stringify(results));
  assert.ok(published.every(item => item.status === 'published' && item.knowledge_revision === 2 &&
    item.publication_receipt === published[0].publication_receipt));
  assert.equal(p.knowledge('read').revision, 2);
  assert.deepEqual(readFileSync(join(p.root, 'manual.md')), p.manual);
});

for (const edge of ['before', 'after'] as const) {
  test(`KU-05 在发布切换${edge === 'before' ? '前' : '后'}强退，重复恢复只读回同一生效修订`, { timeout: 180_000 }, async t => {
    const p = await setup(t);
    assert.equal(p.review().status, 'candidate_submitted');
    if (edge === 'before') {
      const drift = await launchPublication(t, p.root, 'drift').exited;
      assert.equal(JSON.parse(drift.stdout || drift.stderr).status, 'blocked', JSON.stringify(drift));
      assert.equal((await query(p.root)).revision, 1);
      writeFileSync(join(p.root, file), rule(10));
    }
    const child = launchPublication(t, p.root, edge);
    await child.boundary;
    const visible = edge === 'before' ? await query(p.root) : p.knowledge('read');
    assert.equal(visible.revision, edge === 'before' ? 1 : 2, JSON.stringify(visible));
    if (edge === 'after') assert.equal(visible.coverage_reports[0].knowledge_digest, visible.digest);
    child.kill();
    assert.equal((await child.exited).signal, 'SIGKILL');
    const recovered = p.knowledge('publish-scope', 'stock');
    assert.equal(recovered.knowledge_revision, 2, JSON.stringify(recovered));
    assert.deepEqual(p.knowledge('publish-scope', 'stock'), recovered);
    const latest = p.knowledge('read');
    assert.equal(latest.revision, 2);
    assert.equal(latest.coverage_reports[0].knowledge_digest, latest.digest);
    assert.deepEqual(readFileSync(join(p.root, 'manual.md')), p.manual);
  });
}
