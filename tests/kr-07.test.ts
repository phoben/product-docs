import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { queryKnowledge, queryLocalKnowledge, queryTaskEvidence } from '../src/core/query/index.ts';
import { worktreePin } from '../src/core/knowledge/transaction.ts';
import { readTaskContext } from '../src/core/orchestration/task-context.ts';
import { summarizeTaskContribution } from '../src/core/orchestration/task-contribution.ts';
import exampleKnowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import exampleReliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const entry = process.env.KR07_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const projectId = 'project_7b5f5845-e258-4937-9bee-da9d4aaa0bb9';
const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];
const checks = ['permission', 'filter', 'freshness', 'visible_result'];
const manual = '人工编辑的正文\n';

function project(t: TestContext, { omitConfirmation = false, relation = false, gitHistory = false, managedDraft = false,
  separateSources = false, emptyCollection = false, clock = false, offlineGuard = false } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'KR-07 发布 '));
  const root = gitHistory ? join(workspace, 'project') : workspace;
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs/inputs/investigation-results'), { recursive: true });
  const input = (path: string, value: unknown) => writeFileSync(join(root, path), JSON.stringify(value));
  let now = '2026-12-13T12:00:00Z';
  const guard = `import { Socket } from 'node:net';
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    const stop = () => { process.stderr.write('后台查询尝试外部调用'); process.exit(97); };
    Socket.prototype.connect = globalThis.fetch = stop;
    for (const name of ['execFile', 'execFileSync', 'spawn', 'spawnSync']) {
      const original = child[name];
      child[name] = (command, ...args) => command === 'git' ? original(command, ...args) : stop();
      if (original[promisify.custom]) child[name][promisify.custom] = (command, ...args) =>
        command === 'git' ? original[promisify.custom](command, ...args) : stop();
    }
    child.exec = child.execSync = child.fork = stop;
    syncBuiltinESMExports();`;
  const cli = (args: string[], code = 0) => {
    const fixed = "globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : [" +
      JSON.stringify(now) + "])); } static now() { return new Date().getTime(); } };";
    const preloads = [...(clock ? [fixed] : []), ...(offlineGuard ? [guard] : [])]
      .flatMap(script => ['--import', 'data:text/javascript,' + encodeURIComponent(script)]);
    const result = spawnSync(process.execPath, [...preloads,
      entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr || result.stdout);
    return JSON.parse(result.stdout || result.stderr);
  };
  const knowledge = (args: string[], code = 0) => cli(['knowledge', ...args], code);
  const candidate = (records: object[], base_digest: string | null = null) =>
    ({ schema_version: '2.0', project_id: projectId, base_digest, domains: [], inventory: [], records });
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const scopes = ['stock', 'sales'].map((id, scope) => ({
    id, clues: checks.map((check, index) => ({
      id: id + '-' + check, view: 'menu', path: separateSources ? id + '.txt' : 'rules.txt', locator: id + ' 核对 ' + check,
      note: '固定原文', goal: id, object: '仓储单', action: id, phase: '页面', dimension: 'entry',
      operation_kind: omitConfirmation && id === 'stock' ? 'write' : 'read', ...(omitConfirmation && id === 'stock' ? {} : { check }),
      record: { schema_version: '2.0', id: 'action_03dd3207-61ea-4af9-b21d-' + String(scope * 10 + index + 1).padStart(12, '0'),
        kind: 'action', name: id + '-' + check, revision: 1, lifecycle: 'active' },
    })),
  }));
  const graph = { risks: exampleReliability.risks, phases: exampleReliability.phases,
    checks: exampleReliability.checks, relations: clock ? exampleReliability.relations : exampleReliability.relations.slice(0, 1) };
  const example = structuredClone(exampleKnowledge);
  if (relation) {
    const seed = scopes[0].clues[0];
    for (const record of example.records) scopes[0].clues.push({ ...seed,
      id: record.key ?? record.kind + '-check', locator: record.name, check: 'visible_result', record });
  }
  const paths = new Set(scopes.flatMap(scope => scope.clues.map(clue => clue.path)));
  for (const path of paths) writeFileSync(join(root, path), scopes.flatMap(scope => scope.clues.filter(clue => clue.path === path)
    .map(clue => clue.locator)).join('\n'));
  writeFileSync(join(root, 'manual.md'), manual);
  if (managedDraft) {
    const request = { ...candidate([]), submission_id: 'prior-manual', dependencies: [],
      scopes: [{ id: 'legacy', inventory_revision: '1', sources: { legacy: '1' }, completeness: 'partial', pending: ['复核'] }],
      documents: [{ id: 'warehouse-manual', draft_path: null, proposed: manual }],
    };
    input('.product-docs/inputs/knowledge.json', request);
    assert.equal(knowledge(['submit']).status, 'prepared');
    const seeded = knowledge(['publish', 'prior-manual']);
    input('.product-docs/inputs/knowledge.json', { ...request, submission_id: 'prior-draft', base_digest: seeded.digest,
      documents: [{ id: 'warehouse-manual', draft_path: 'manual.md', proposed: manual }],
    });
    assert.equal(knowledge(['submit']).status, 'prepared');
    assert.equal(knowledge(['publish', 'prior-draft']).status, 'completed');
  }
  if (gitHistory) {
    git('init', '-b', 'main');
    git('add', 'project/rules.txt', 'project/manual.md');
    git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-m', '固定材料');
  }
  let run = cli(['run', 'create']);
  if (emptyCollection) {
    const source = run.task.source_versions;
    const { id, revision } = scopes[0].clues[0].record;
    input('.product-docs/inputs/knowledge.json', { ...candidate([scopes[0].clues[0].record]), submission_id: 'empty-collection',
      scopes: [{ id: 'legacy-stock', inventory_revision: '1', sources: source, completeness: 'complete', pending: [] }],
      dependencies: [{ kind: 'collection', owner: { id, revision }, scope_id: 'legacy-stock', object_kind: 'claim',
        sources: source, conditions: {}, results: [], valid_time: { from: '2026-12-01T00:00:00Z', to: null }, reason: '盘点例外' }],
    });
    assert.equal(knowledge(['submit']).status, 'prepared');
    assert.equal(knowledge(['publish', 'empty-collection']).status, 'completed');
  }
  if (relation) {
    const evidence = example.records.find(record => record.kind === 'evidence')!;
    evidence.source_id = run.source.source_id;
    evidence.source_version = run.task.source_version;
    evidence.path = 'rules.txt';
    evidence.locator = evidence.name;
    evidence.sha256 = createHash('sha256').update(readFileSync(join(root, 'rules.txt'))).digest('hex');
  }
  const heads = new Map<string, string>();
  const inventory = (kind: string, value: object) => {
    input('.product-docs/inputs/inventory.json', { scope: 'warehouse', base_digest: heads.get(kind) ?? null, ...value });
    const result = cli(['inventory', 'save', kind]);
    heads.set(kind, result.digest);
    return result;
  };
  const all = scopes.flatMap(scope => scope.clues);
  const original = ({ record: _record, ...clue }: (typeof all)[number]) => ({ ...clue, source_id: run.source.source_id });
  const pin = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
  const questionId = (id: string) => 'q-' + id;
  const question = (scope: (typeof scopes)[number]) => ({
    id: questionId(scope.id), revision: 1, domain: 'warehouse', target_keys: scope.clues.map(clue => clue.id),
    role: '仓管员', prompt: '可否查询当前范围？', prerequisites: [], model_versions: { core: '1.0' },
    expected: '可查询', required_clues: [scope.clues[0].id], forbidden_inferences: ['禁止推断运行结果'], variants: [],
    checks: { base: { judgment: { decision: 'allow' }, required_clues: [scope.clues[0].id] } },
    ...(scope.id === 'stock' && relation ? { relation_check: {
      action: graph.checks[0].action, phase: 'confirm',
      conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: 'regular' },
      expected: [{ id: 'confirm-limit', conditions: graph.checks[0].conditions }],
    } } : {}),
  });
  function startReview() {
    const route = { run_id: run.run_id, views: views.map(view => ({ view, status: 'inspected', reason: '固定样例' })), unavailable_sources: [] };
    const entryRoute = inventory('entry', { ...route, clues: all.map(original) });
    const writeRoute = inventory('write', { ...route, clues: [] });
    const candidates = inventory('candidates', { reviewer: 'fixture-reviewer', routes: { entry: pin(entryRoute), write: pin(writeRoute) },
      decisions: all.map(({ id }) => ({ id, disposition: 'included', reason: '固定原件' })) });
    const expected = inventory('expected', { candidates_revision: candidates.revision,
      targets: all.map(clue => ({ id: clue.record.id, key: clue.id, kind: clue.record.kind, clue_id: clue.id })) });
    const questions = inventory('questions', { expected_revision: expected.revision, questions: scopes.map(question) });
    input('.product-docs/inputs/investigation.json', { run_id: run.run_id, inventory_scope: 'warehouse', questions_revision: questions.revision,
      max_items: 3, lease_seconds: 600, scopes: scopes.map(scope => ({ id: scope.id, title: scope.id, target_keys: question(scope).target_keys })) });
    assert.equal(knowledge(['create']).status, 'created');
    return { candidates: pin(candidates), expected: pin(expected), questions: pin(questions) };
  }
  const books = startReview();
  function submit(omit?: string) {
    const claim = knowledge(['claim', 'codex']);
    const scope = scopes.find(item => item.id === claim.scope.id)!;
    const payload = {
      findings: scope.clues.map(({ path, locator }) => ({
        kind: 'rule', title: locator, detail: locator, state: 'supported', sources: [{ source_id: run.source.source_id, path, locator }],
      })),
      knowledge: {
        ...candidate(scope.clues.filter(clue => clue.id !== omit).map(clue => clue.record)),
        ...(scope.id === 'stock' && relation ? { domains: example.domains, inventory: example.inventory } : {}),
      },
      ...(scope.id === 'stock' && relation ? { graph } : {}),
      answers: [{ question_id: questionId(scope.id), variant: 'base', judgment: { decision: 'allow' }, citations: [scope.clues[0].id] }],
    };
    input(claim.result_input, payload);
    const result = knowledge(['submit', scope.id, claim.token]);
    return { result, claim, payload };
  }
  const rebuildReview = () => { run = cli(['run', 'create']); return startReview(); };
  return { root, input, cli, knowledge, scopes, candidate, submit, books, git, sources: run.task.source_versions, rebuildReview,
    setTime: (value: string) => { now = value; } };
}

test('KR-07 审核通过的范围与知识修订同时生效，旧入口无法直接保存', t => {
  const p = project(t);
  const first = p.submit();
  p.input('.product-docs/inputs/knowledge.json', first.payload.knowledge);
  assert.equal(p.knowledge(['save'], 1).diagnostics[0].code, 'SCOPE_REVIEW_REQUIRED');
  const release = p.knowledge(['publish-scope', 'stock']);
  assert.equal(release.status, 'published');
  const current = p.knowledge(['read']);
  assert.deepEqual(current.records, p.scopes[0].clues.map(clue => clue.record));
  assert.deepEqual(current.coverage_reports.map((report: { scope: string }) => report.scope), ['stock']);
  const [report] = current.coverage_reports;
  assert.equal(report.knowledge_digest, current.digest);
  assert.equal(report.knowledge_revision, current.revision);
  assert.deepEqual(report.inventory, p.books);
  assert.deepEqual(report.sources, p.sources);
  assert.equal(report.models.core.version, '1.0');
  assert.equal(report.quality.check_set.version, '2.0');
  assert.deepEqual(report.applicable, p.scopes[0].clues.map(clue => clue.id));
  assert.deepEqual(report.verified, report.applicable);
  assert.deepEqual(report.unresolved, []);
  const packet = join(p.root, 'docs/knowledge/scope-reports', current.digest + '.json');
  const bytes = readFileSync(packet);
  rmSync(packet);
  assert.equal(p.knowledge(['read'], 1).diagnostics[0].code, 'COVERAGE_REPORT_MISMATCH');
  writeFileSync(packet, bytes);
  assert.deepEqual(p.knowledge(['read']).coverage_reports, current.coverage_reports);
  p.input('.product-docs/inputs/knowledge.json', p.candidate(current.records, current.digest));
  assert.equal(p.knowledge(['save'], 1).diagnostics[0].code, 'SCOPE_REVIEW_REQUIRED');
  p.input('.product-docs/inputs/knowledge.json', { ...p.candidate(current.records, current.digest), submission_id: 'bypass' });
  assert.equal(p.knowledge(['submit'], 1).diagnostics[0].code, 'SCOPE_REVIEW_REQUIRED');
  assert.equal(readFileSync(join(p.root, 'manual.md'), 'utf8'), manual);
});

test('同一已审核范围的并行查询保留可用结论，来源变化后仍须复核', async t => {
  const p = project(t, { separateSources: true });
  p.submit();
  p.knowledge(['publish-scope', 'stock']);
  const rule = p.scopes[0].clues[1].record.id;
  const query = () => queryLocalKnowledge(p.root, { text: rule, locate: true });
  for (let round = 0; round < 3; round++) {
    for (const answer of await Promise.all(Array.from({ length: 4 }, query))) {
      assert.ok('results' in answer && answer.results?.some(hit => hit.record.id === rule && !hit.review_required));
      assert.ok(!('reconciliation' in answer && answer.reconciliation));
    }
  }
  writeFileSync(join(p.root, 'stock.txt'), '已修改原规则\n', { flag: 'a' });
  const changed = await query();
  assert.ok('reconciliation' in changed && changed.reconciliation?.code === 'RECONCILE_REQUIRED');
});

test('KR-12 已映射的拒绝分支只暂停相关范围，未映射的新增写入扩大重盘', async t => {
  const p = project(t, { separateSources: true });
  p.submit();
  p.submit();
  p.knowledge(['publish-scope', 'stock']);
  p.knowledge(['publish-scope', 'sales']);
  const read = () => p.knowledge(['read']).coverage_reports.map((report: { scope: string }) => report.scope);
  const locate = (term: string) => p.cli(['locate', term]);
  const digest = p.knowledge(['read']).digest;
  const salesRule = p.scopes[1].clues[1].record.id;
  const salesTask = async () => {
    const answer = await queryTaskEvidence(p.root, { text: salesRule },
      { at: Date.now(), digest, rules: new Set([salesRule]) });
    assert.ok('task_health' in answer);
    return answer.task_health?.stale;
  };
  assert.deepEqual(read(), ['stock', 'sales']);
  writeFileSync(join(p.root, 'stock.txt'), '拒绝未完成预占的请求\n', { flag: 'a' });
  assert.equal(locate('stock-permission').reconciliation?.status, 'review_required');
  assert.equal(locate('sales-permission').source_check.status, 'checked');
  assert.equal(await salesTask(), false);
  assert.deepEqual(read(), ['sales']);
  const salesOnly = () => queryKnowledge(p.root, { text: 'sales-permission' }, {
    subject: '销售读者', permissionVersion: '1', cursorKey: Buffer.alloc(32, 1), records: [p.scopes[1].clues[0].record],
  });
  const visible = await salesOnly();
  assert.ok('results' in visible && visible.results[0]?.record.id === p.scopes[1].clues[0].record.id);
  assert.equal('reconciliation' in visible, false);
  writeFileSync(join(p.root, 'new-write.ts'), 'export const submit = () => false;\n');
  assert.equal(locate('sales-permission').reconciliation?.status, 'review_required');
  assert.equal(await salesTask(), true);
  const broadened = await salesOnly();
  assert.ok('reconciliation' in broadened && broadened.reconciliation?.code === 'RECONCILE_REQUIRED');
  assert.equal('source_check' in broadened, false);
  assert.deepEqual(read(), []);
  p.knowledge(['rebuild-index']);
  assert.equal(locate('stock-permission').reconciliation?.status, 'review_required');
});

test('KR-12 已登记的空例外集合遇到来源新增时仍须重新盘点', t => {
  const p = project(t, { separateSources: true, emptyCollection: true });
  p.submit();
  p.submit();
  p.knowledge(['publish-scope', 'stock']);
  p.knowledge(['publish-scope', 'sales']);
  assert.deepEqual(p.knowledge(['read']).dependencies[0].results, []);
  assert.equal(p.cli(['locate', 'stock-permission']).source_check.status, 'checked');
  writeFileSync(join(p.root, 'sales.txt'), '\n新增仓库例外', { flag: 'a' });
  assert.equal(p.cli(['locate', 'stock-permission']).reconciliation?.status, 'review_required');
  assert.deepEqual(p.knowledge(['read']).coverage_reports, []);
});

test('KR-12 离线删除后恢复原件仍待复核，重新盘点和发布后恢复', t => {
  const p = project(t, { separateSources: true, offlineGuard: true });
  p.submit();
  p.submit();
  const first = p.knowledge(['publish-scope', 'stock']);
  p.knowledge(['publish-scope', 'sales']);
  const path = join(p.root, 'stock.txt');
  const original = readFileSync(path);
  rmSync(path);
  const current = () => p.cli(['locate', 'stock-permission']);
  const removed = current();
  assert.equal(removed.source_check.status, 'review_required');
  assert.equal(removed.source_check.compensation, 'complete');
  assert.equal(current().source_check.sequence, removed.source_check.sequence);
  writeFileSync(path, original);
  assert.equal(current().source_check.status, 'review_required');
  assert.deepEqual(p.knowledge(['read']).coverage_pending, [{ scope: 'stock', code: 'COVERAGE_SOURCE_CHANGED' }]);
  assert.equal(p.knowledge(['released', 'stock'], 1).code, 'COVERAGE_SOURCE_CHANGED');
  p.rebuildReview();
  p.submit();
  const next = p.knowledge(['publish-scope', 'stock']);
  assert.notEqual(next.knowledge_digest, first.knowledge_digest);
  assert.ok(next.source_checkpoint.sequence > first.source_checkpoint.sequence);
  assert.equal(current().source_check.status, 'checked');
});

test('KR-12 已发布覆盖的只读贡献汇总不对账落盘，时间跨过有效期后旧依据待复核', async t => {
  const p = project(t, { relation: true, clock: true });
  p.submit();
  p.knowledge(['publish-scope', 'stock']);
  const rule = exampleKnowledge.records.find(record => record.kind === 'claim')!.id;
  const baseline = p.cli(['locate', rule]);
  assert.equal(baseline.source_check.status, 'checked');
  const taskId = 'covered-read';
  const taskPath = '.product-docs/inputs/task-' + taskId + '.json';
  const goal = '核对已发布的仓储源码依据';
  p.input(taskPath, { questions: [{ id: 'confirm', text: goal, lookup: rule, purpose: 'development' }] });
  const taskInputSha256 = createHash('sha256').update(readFileSync(join(p.root, taskPath))).digest('hex');
  const scope = { projectId, worktreeId: await worktreePin(p.root), subject: 'fixture-reviewer',
    sessionId: 'covered-session', taskId, taskInputSha256 };
  const version = p.knowledge(['read']);
  assert.equal(version.coverage_reports.length, 1);
  const authorization = { subject: scope.subject, permissionVersion: '1', cursorKey: Buffer.alloc(32, 1),
    records: version.records.map(({ id, revision }: { id: string; revision: number }) => ({ id, revision })),
    taskContexts: [{ id: taskId, sha256: taskInputSha256 }], now: () => new Date('2026-12-13T12:00:00Z') };
  const response = await readTaskContext(p.root, { taskId, goal }, authorization);
  assert.ok('results' in response && Array.isArray(response.results) && response.results.length > 0);
  const journal = join(p.root, '.product-docs/source-watch/events.sqlite');
  const database = new DatabaseSync(journal);
  database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  database.close();
  assert.equal(existsSync(journal + '-shm'), false);
  assert.equal(existsSync(journal + '-wal'), false);
  const files = () => new Map(readdirSync(p.root, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null];
  }));
  const before = files();
  const contribution = await summarizeTaskContribution(p.root, { scope, goal, authorization,
    queries: [{ id: 'published-context', scope, result: response }] });
  assert.deepEqual(contribution.counts, { available: 1, pending: 0 });
  assert.deepEqual(files(), before);
  p.setTime('2026-12-31T16:00:00Z');
  const expired = p.cli(['locate', rule]);
  assert.equal(expired.source_check.sequence, baseline.source_check.sequence);
  assert.equal(expired.source_check.status, 'review_required');
  assert.deepEqual(p.knowledge(['read']).coverage_reports, []);
  assert.equal(p.knowledge(['read', rule], 1).diagnostics[0].code, 'RECONCILE_REQUIRED');
  assert.equal(p.knowledge(['released', 'stock'], 1).code, 'COVERAGE_VALIDITY_CHANGED');
  const historical = p.cli(['locate', rule, '--valid-at', '2026-12-15T00:00:00Z', '--known-at', '2026-12-15T00:00:00Z']);
  assert.equal(historical.results[0].record.id, rule);
  assert.equal(historical.results[0].review_required, undefined);
});

test('KR-07 发布到已有项目时保留人工稿及已采纳正文', t => {
  const p = project(t, { managedDraft: true });
  const prior = p.knowledge(['read']);
  const revision = join(p.root, 'docs/knowledge/revisions/0000000000000002.json');
  const bytes = readFileSync(revision);
  assert.equal(prior.documents[0].markdown, manual);
  assert.equal(prior.reliability.level, 'C');
  p.submit();
  p.knowledge(['publish-scope', 'stock']);
  const read = p.knowledge(['read']);
  assert.equal(read.revision, 3);
  assert.deepEqual(read.documents, prior.documents);
  assert.deepEqual(readFileSync(revision), bytes);
  assert.equal(readFileSync(join(p.root, 'manual.md'), 'utf8'), manual);
});

test('KR-07 缺库存检查时独立范围先发布，定点补查保留候选原件和旧修订', t => {
  const p = project(t);
  const original = p.submit('stock-filter');
  p.submit();
  const blocked = p.knowledge(['publish-scope', 'stock'], 1);
  assert.deepEqual(blocked.missing.map((item: { key: string }) => item.key), ['stock-filter']);
  assert.deepEqual(blocked.modeled, { passed: 3, total: 4 });
  assert.equal(p.knowledge(['publish-scope', 'sales']).status, 'published');
  const first = p.knowledge(['read']);
  const revision = join(p.root, 'docs/knowledge/revisions/0000000000000001.json');
  const revisionBytes = readFileSync(revision);
  const originalBytes = readFileSync(join(p.root, original.claim.result_input));
  assert.deepEqual(first.records, p.scopes[1].clues.map(clue => clue.record));
  const missing = p.scopes[0].clues[1];
  const retry = (record: object, key: string, code = 0) => {
    p.input('.product-docs/inputs/investigation.json', { base_digest: blocked.answer_digest, record });
    return p.knowledge(['retry', 'stock', key], code);
  };
  const outside = retry(p.scopes[1].clues[1].record, missing.id, 1);
  assert.equal(outside.code, 'RETRY_OUTSIDE_TARGET', JSON.stringify(outside));
  assert.equal(retry(missing.record, missing.id).status, 'retried');
  assert.equal(p.knowledge(['publish-scope', 'stock']).status, 'published');
  const second = p.knowledge(['read']);
  assert.equal(second.revision, 2);
  assert.notEqual(second.digest, first.digest);
  assert.deepEqual(second.coverage_reports.map((report: { scope: string }) => report.scope), ['sales', 'stock']);
  assert.deepEqual(readFileSync(revision), revisionBytes);
  assert.deepEqual(readFileSync(join(p.root, original.claim.result_input)), originalBytes);
  assert.equal(p.knowledge(['investigation', 'stock']).candidate.digest, original.result.candidate_digest);
});

test('KR-07 知识和清单同时漏掉确认时写操作模板仍阻断，其他范围可发布', t => {
  const p = project(t, { omitConfirmation: true });
  p.submit();
  p.submit();
  const blocked = p.knowledge(['publish-scope', 'stock'], 1);
  assert.equal(blocked.modeled.passed, blocked.modeled.total);
  assert.equal(blocked.discovery.template.coverage.denominator, 10);
  assert.equal(blocked.relations.code, 'RELATION_CHECK_UNPINNED');
  assert.equal(blocked.relations.missing_operations.length, 1);
  assert.equal(blocked.discovery.template.checks.find((item: { stage: string }) => item.stage === 'submit').status, 'needs_followup');
  assert.equal(p.knowledge(['publish-scope', 'sales']).status, 'published');
  assert.deepEqual(p.knowledge(['read']).coverage_reports.map((report: { scope: string }) => report.scope), ['sales']);
});

test('KR-07 缺少最后一条连接拒绝规则的必要关系时不能发布，可单独补回', t => {
  const p = project(t, { relation: true });
  p.submit();
  p.submit();
  const blocked = p.knowledge(['publish-scope', 'stock'], 1);
  assert.equal(blocked.modeled.passed, blocked.modeled.total);
  assert.equal(blocked.relations.checks[0]?.expected_count, 1, JSON.stringify(blocked.relations));
  assert.deepEqual(blocked.relations.checks[0].unresolved.map(({ id, reason }: { id: string; reason: string }) => ({ id, reason })),
    [{ id: 'confirm-limit', reason: 'MISSING_RULE_PATH' }]);
  assert.equal(p.knowledge(['publish-scope', 'sales']).status, 'published');
  p.input('.product-docs/inputs/investigation.json', { base_digest: blocked.answer_digest, relation: exampleReliability.relations[1] });
  assert.equal(p.knowledge(['retry', 'stock', 'confirm-limit']).status, 'retried');
  assert.equal(p.knowledge(['publish-scope', 'stock']).status, 'published');
  const current = p.knowledge(['read']);
  assert.deepEqual(current.coverage_reports.find((report: { scope: string }) => report.scope === 'stock').graph.relations,
    exampleReliability.relations);
});

function stopAtPublication(t: TestContext, root: string, scope: string, edge: 'before' | 'after' | 'race') {
  const preload = join(root, '.product-docs', 'kr07-publish-boundary.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { once } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    const original = fs.link;
    const mode = process.env.KR07_PUBLICATION_BOUNDARY;
    const wait = async () => {
      process.stderr.write('KR07_BOUNDARY\\n');
      process.stdin.resume();
      await once(process.stdin, 'data');
      process.stdin.pause();
    };
    fs.link = async (from, to) => {
      const path = to.replaceAll('\\\\', '/');
      const revision = /docs\\/knowledge\\/revisions\\/\\d{16}\\.json$/.test(path);
      if (mode === 'before' && revision || mode === 'race' && path.includes('/docs/knowledge/scope-reports/')) await wait();
      const result = await original(from, to);
      if (mode === 'after' && revision) await wait();
      return result;
    };
    syncBuiltinESMExports();
  `);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, entry, 'knowledge', 'publish-scope', scope, '--json'],
    { cwd: root, env: { ...process.env, KR07_PUBLICATION_BOUNDARY: edge }, stdio: 'pipe' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr }));
  const stopped = Promise.race([
    once(child.stderr, 'data').then(([chunk]) => assert.match(chunk.toString(), /KR07_BOUNDARY/)),
    exited.then(result => { throw new Error('发布在预期边界前已退出 ' + JSON.stringify(result)); }),
  ]);
  return { stopped, exited, continue: () => child.stdin.end('continue\n'), kill: () => child.kill() };
}

test('KR-07 原子切换前后进程强退，重跑接续同一修订且保留人工稿', { timeout: 90_000 }, async t => {
  const p = project(t);
  p.submit();
  p.submit();
  const before = stopAtPublication(t, p.root, 'stock', 'before');
  await before.stopped;
  assert.equal(p.knowledge(['read'], 1).diagnostics[0].code, 'KNOWLEDGE_NOT_FOUND');
  assert.equal(p.knowledge(['investigation', 'stock']).scopes[0].published, false);
  before.kill();
  assert.equal((await before.exited).signal, 'SIGTERM');
  const first = p.knowledge(['publish-scope', 'stock']);
  assert.equal(first.knowledge_revision, 1);
  const after = stopAtPublication(t, p.root, 'sales', 'after');
  await after.stopped;
  const visible = p.knowledge(['read']);
  assert.equal(visible.revision, 2);
  assert.deepEqual(visible.coverage_reports.map((report: { scope: string }) => report.scope), ['stock', 'sales']);
  assert.ok(visible.coverage_reports.every((report: { knowledge_digest: string }) => report.knowledge_digest === visible.digest));
  after.kill();
  assert.equal((await after.exited).signal, 'SIGTERM');
  const recovered = p.knowledge(['publish-scope', 'sales']);
  assert.equal(recovered.knowledge_revision, 2);
  assert.equal(recovered.knowledge_digest, visible.digest);
  assert.deepEqual(p.knowledge(['publish-scope', 'sales']), recovered);
  assert.equal(readFileSync(join(p.root, 'manual.md'), 'utf8'), manual);
});

test('KR-07 两个进程争用同一知识基线只有一个发布成功', { timeout: 90_000 }, async t => {
  const p = project(t);
  p.submit();
  p.submit();
  const a = stopAtPublication(t, p.root, 'stock', 'race');
  const b = stopAtPublication(t, p.root, 'sales', 'race');
  try {
    await Promise.all([a.stopped, b.stopped]);
    a.continue();
    b.continue();
    const results = await Promise.all([a.exited, b.exited]);
    assert.deepEqual(results.map(result => result.code).sort(), [0, 1], JSON.stringify(results));
  } finally { a.kill(); b.kill(); }
  const current = p.knowledge(['read']);
  assert.equal(current.revision, 1);
  assert.equal(current.coverage_reports.length, 1);
  assert.equal(current.records.length, 4);
});

function watchPublicationBoundary(t: TestContext, root: string, mode: 'prepare' | 'commit' | 'scan') {
  const preload = join(root, '.product-docs', `checkpoint-${mode}.mjs`);
  // 仅暂停实际 I/O，让真实的 SQLite 对账写入 pending，发布仍走 CLI。
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { once } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    const mode = ${JSON.stringify(mode)};
    const normalize = path => String(path).replaceAll('\\\\', '/');
    const wait = async () => {
      process.stdout.write('CHECKPOINT_BOUNDARY\\n');
      process.stdin.resume();
      await once(process.stdin, 'data');
      process.stdin.pause();
    };
    let scanned = false, pending = false, reading = false;
    const { rm, stat, link, lstat } = fs;
    const { exec, prepare, close } = DatabaseSync.prototype;
    DatabaseSync.prototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (mode === 'scan' && sql.includes("VALUES (1, 'pending')")) pending = true;
      return result;
    };
    fs.lstat = async (...args) => {
      if (pending) { pending = false; await wait(); }
      return lstat(...args);
    };
    fs.rm = async (path, ...args) => {
      const result = await rm(path, ...args);
      if (mode === 'prepare' && normalize(path).endsWith('/source-watch/gap.json')) scanned = true;
      return result;
    };
    fs.stat = async (path, ...args) => {
      if (scanned && normalize(path).endsWith('/source-watch/events.sqlite')) {
        scanned = false;
        await wait();
        reading = true;
      }
      return stat(path, ...args);
    };
    fs.link = async (from, to) => {
      const result = await link(from, to);
      if (mode === 'commit' && normalize(to).includes('/docs/knowledge/scope-reports/')) {
        await wait();
        reading = true;
      }
      return result;
    };
    const readers = new WeakSet();
    DatabaseSync.prototype.prepare = function (sql) {
      if (reading && sql.includes('NULL AS manifests FROM recovery')) readers.add(this);
      return prepare.call(this, sql);
    };
    DatabaseSync.prototype.close = function () {
      close.call(this);
      if (readers.has(this)) {
        reading = false;
        process.stdout.write('CHECKPOINT_READ\\n');
      }
    };
    syncBuiltinESMExports();
  `);
  const reconcile = new URL('../src/core/sync/reconcile.ts', import.meta.url).href;
  const args = mode === 'scan'
    ? ['--input-type=module', '-e', `import { reconcileStoppedWatch } from ${JSON.stringify(reconcile)};
      console.log(await reconcileStoppedWatch(process.cwd()));`]
    : [entry, 'knowledge', 'publish-scope', 'stock', '--json'];
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, ...args], { cwd: root, stdio: 'pipe' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  const wait = async (marker: string) => {
    while (!stdout.includes(marker)) {
      await Promise.race([once(child.stdout, 'data'), exited.then(result => {
        if (!result.stdout.includes(marker)) throw new Error('未到达检查点边界 ' + JSON.stringify(result));
      })]);
    }
  };
  return { wait, exited, resume: () => child.stdin.end('continue\n') };
}

for (const mode of ['prepare', 'commit'] as const) {
  test(`KR-07 发布${mode === 'prepare' ? '准备' : '提交'}等候仅刷新检查点的并发离线对账`, { timeout: 90_000 }, async t => {
    const p = project(t);
    p.submit();
    const publisher = watchPublicationBoundary(t, p.root, mode);
    await publisher.wait('CHECKPOINT_BOUNDARY');
    const scan = watchPublicationBoundary(t, p.root, 'scan');
    await scan.wait('CHECKPOINT_BOUNDARY');
    const pending = p.cli(['watch', 'status']);
    assert.equal(pending.status, 'stopped');
    assert.equal(pending.compensation, 'pending');
    const database = new DatabaseSync(join(p.root, '.product-docs/source-watch/events.sqlite'), { readOnly: true });
    const generation = database.prepare('SELECT generation FROM review_checkpoint WHERE id = 1').get()?.generation;
    database.close();
    assert.equal(typeof generation, 'string');
    publisher.resume();
    await publisher.wait('CHECKPOINT_READ');
    scan.resume();
    const reconciled = await scan.exited;
    assert.equal(reconciled.code, 0, JSON.stringify(reconciled));
    assert.equal(reconciled.stdout.trim().split('\n').at(-1), 'complete');
    const result = await publisher.exited;
    assert.equal(result.code, 0, JSON.stringify(result));
    const publication = JSON.parse(result.stdout.replace(/^CHECKPOINT_.*\n/gm, ''));
    assert.equal(publication.status, 'published');
    assert.deepEqual(publication.source_checkpoint, { generation, sequence: pending.sequence });
    const current = p.knowledge(['read']);
    assert.equal(current.revision, 1);
    assert.equal(current.coverage_reports[0].knowledge_digest, current.digest);
  });
}

test('KR-07 离线改源、同提交换分支、复制工作树时旧报告不再生效', t => {
  const p = project(t, { gitHistory: true });
  p.submit();
  p.knowledge(['publish-scope', 'stock']);
  const baseline = p.knowledge(['read']);
  assert.equal(baseline.coverage_reports.length, 1);
  const file = join(p.root, 'rules.txt');
  const original = readFileSync(file);
  writeFileSync(file, '离线更改了拒绝条件');
  assert.deepEqual(p.knowledge(['read']).coverage_reports, []);
  assert.match(p.knowledge(['released', 'stock'], 1).message, /固定调查来源已变化/);
  writeFileSync(file, original);
  assert.deepEqual(p.knowledge(['read']).coverage_reports, []);
  const firstCommit = p.git('rev-parse', 'HEAD');
  p.git('switch', '-c', 'parallel');
  assert.equal(p.git('rev-parse', 'HEAD'), firstCommit);
  assert.deepEqual(p.knowledge(['read']).coverage_reports, []);
  assert.match(p.knowledge(['released', 'stock'], 1).message, /当前分支或提交已变化/);
  p.git('switch', 'main');
  assert.deepEqual(p.knowledge(['read']).coverage_reports, []);
  const copied = mkdtempSync(join(tmpdir(), 'KR-07 另一工作树 '));
  t.after(() => rmSync(copied, { recursive: true, force: true }));
  cpSync(p.root, copied, { recursive: true });
  const read = spawnSync(process.execPath, [entry, 'knowledge', 'read', '--json'], { cwd: copied, encoding: 'utf8' });
  assert.equal(read.status, 0, read.stderr);
  assert.deepEqual(JSON.parse(read.stdout).coverage_reports, []);
  assert.equal(readFileSync(join(p.root, 'manual.md'), 'utf8'), manual);
});
