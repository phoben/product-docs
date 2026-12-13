import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import exampleKnowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import exampleReliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const entry = process.env.KR07_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const projectId = 'project_7b5f5845-e258-4937-9bee-da9d4aaa0bb9';
const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];
const checks = ['permission', 'filter', 'freshness', 'visible_result'];
const manual = '人工编辑的正文\n';

function project(t: TestContext, { omitConfirmation = false, relation = false, gitHistory = false, managedDraft = false } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'KR-07 发布 '));
  const root = gitHistory ? join(workspace, 'project') : workspace;
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs/inputs/investigation-results'), { recursive: true });
  const input = (path: string, value: unknown) => writeFileSync(join(root, path), JSON.stringify(value));
  const cli = (args: string[], code = 0) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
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
      id: id + '-' + check, view: 'menu', path: 'rules.txt', locator: id + ' 核对 ' + check,
      note: '固定原文', goal: id, object: '仓储单', action: id, phase: '页面', dimension: 'entry',
      operation_kind: omitConfirmation && id === 'stock' ? 'write' : 'read', ...(omitConfirmation && id === 'stock' ? {} : { check }),
      record: { schema_version: '2.0', id: 'action_03dd3207-61ea-4af9-b21d-' + String(scope * 10 + index + 1).padStart(12, '0'),
        kind: 'action', name: id + '-' + check, revision: 1, lifecycle: 'active' },
    })),
  }));
  const graph = { risks: exampleReliability.risks, phases: exampleReliability.phases,
    checks: exampleReliability.checks, relations: exampleReliability.relations.slice(0, 1) };
  const example = structuredClone(exampleKnowledge);
  if (relation) {
    const seed = scopes[0].clues[0];
    for (const record of example.records) scopes[0].clues.push({ ...seed,
      id: record.key ?? record.kind + '-check', locator: record.name, check: 'visible_result', record });
  }
  writeFileSync(join(root, 'rules.txt'), scopes.flatMap(scope => scope.clues.map(clue => clue.locator)).join('\n'));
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
  const run = cli(['run', 'create']);
  if (relation) {
    const evidence = example.records.find(record => record.kind === 'evidence')!;
    evidence.source_id = run.source.source_id;
    evidence.source_version = run.task.source_version;
    evidence.path = 'rules.txt';
    evidence.locator = evidence.name;
    evidence.sha256 = createHash('sha256').update(readFileSync(join(root, 'rules.txt'))).digest('hex');
  }
  const inventory = (kind: string, value: object) => {
    input('.product-docs/inputs/inventory.json', { scope: 'warehouse', base_digest: null, ...value });
    return cli(['inventory', 'save', kind]);
  };
  const all = scopes.flatMap(scope => scope.clues);
  const route = { run_id: run.run_id, views: views.map(view => ({ view, status: 'inspected', reason: '固定样例' })), unavailable_sources: [] };
  const original = ({ record: _record, ...clue }: (typeof all)[number]) => ({ ...clue, source_id: run.source.source_id });
  const entryRoute = inventory('entry', { ...route, clues: all.map(original) });
  const writeRoute = inventory('write', { ...route, clues: [] });
  const pin = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
  const candidates = inventory('candidates', { reviewer: 'fixture-reviewer', routes: { entry: pin(entryRoute), write: pin(writeRoute) },
    decisions: all.map(({ id }) => ({ id, disposition: 'included', reason: '固定原件' })) });
  const expected = inventory('expected', { candidates_revision: candidates.revision,
    targets: all.map(clue => ({ id: clue.record.id, key: clue.id, kind: clue.record.kind, clue_id: clue.id })) });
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
  const questions = inventory('questions', { expected_revision: expected.revision, questions: scopes.map(question) });
  input('.product-docs/inputs/investigation.json', { run_id: run.run_id, inventory_scope: 'warehouse', questions_revision: questions.revision,
    max_items: 3, lease_seconds: 600, scopes: scopes.map(scope => ({ id: scope.id, title: scope.id, target_keys: question(scope).target_keys })) });
  knowledge(['create']);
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
  const books = { candidates: pin(candidates), expected: pin(expected), questions: pin(questions) };
  return { root, input, cli, knowledge, scopes, candidate, submit, books, git, sources: run.task.source_versions };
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
  await Promise.all([a.stopped, b.stopped]);
  a.continue();
  b.continue();
  const results = await Promise.all([a.exited, b.exited]);
  assert.deepEqual(results.map(result => result.code).sort(), [0, 1], JSON.stringify(results));
  const current = p.knowledge(['read']);
  assert.equal(current.revision, 1);
  assert.equal(current.coverage_reports.length, 1);
  assert.equal(current.records.length, 4);
});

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
  assert.deepEqual(p.knowledge(['read']).coverage_reports, baseline.coverage_reports);
  const firstCommit = p.git('rev-parse', 'HEAD');
  p.git('switch', '-c', 'parallel');
  assert.equal(p.git('rev-parse', 'HEAD'), firstCommit);
  assert.deepEqual(p.knowledge(['read']).coverage_reports, []);
  assert.match(p.knowledge(['released', 'stock'], 1).message, /当前分支或提交已变化/);
  p.git('switch', 'main');
  assert.deepEqual(p.knowledge(['read']).coverage_reports, baseline.coverage_reports);
  const copied = mkdtempSync(join(tmpdir(), 'KR-07 另一工作树 '));
  t.after(() => rmSync(copied, { recursive: true, force: true }));
  cpSync(p.root, copied, { recursive: true });
  const read = spawnSync(process.execPath, [entry, 'knowledge', 'read', '--json'], { cwd: copied, encoding: 'utf8' });
  assert.equal(read.status, 0, read.stderr);
  assert.deepEqual(JSON.parse(read.stdout).coverage_reports, []);
  assert.equal(readFileSync(join(p.root, 'manual.md'), 'utf8'), manual);
});
