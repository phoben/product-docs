import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/schema/knowledge.ts';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const compiled = process.env.KR17_COMPILED === '1';
const entry = fileURLToPath(new URL(compiled ? '../dist/index.js' : '../src/index.ts', import.meta.url));
const sdk: typeof import('../src/sdk.ts') = await import(new URL(compiled ? '../dist/sdk.js' : '../src/sdk.ts', import.meta.url).href);
const at = '2026-12-13T12:00:00Z';
const clock = 'data:text/javascript,' + encodeURIComponent(
  `globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : [${JSON.stringify(at)}])); } };`);
const [development, runtime] = reliability.scope_reports;
const goal = '核对确认入库规则';
const question = { id: 'SOURCE', purpose: 'development', text: goal, lookup: knowledge.inventory[0].key, domain: 'wms',
  checks: { report: development.id, action: reliability.checks[0].action, phase: 'confirm',
    conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' } } };

function seal<T extends object>({ digest: _previous, ...body }: T & { digest?: string }) {
  return { ...body, digest: digest(body) };
}
const taskPin = (value: object) => ({ id: 'review', sha256: createHash('sha256').update(JSON.stringify(value)).digest('hex') });

function project(t: TestContext, conclusion?: string) {
  const parent = mkdtempSync(join(tmpdir(), 'KR-17 授权 '));
  const root = join(parent, 'project');
  const trust = join(parent, 'evaluations.json');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const write = (path: string, data: unknown) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  };
  const env = { ...process.env, ONTOWICK_EVALUATION_TRUST: trust };
  const call = (args: string[], input?: unknown, actor?: string) => {
    const result = spawnSync(process.execPath, ['--import', clock, entry, ...args, '--json'], { cwd: root,
      input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8', timeout: 30000,
      env: { ...env, ONTOWICK_EVALUATION_ACTOR: actor } });
    assert.ifError(result.error);
    return JSON.parse(result.stdout || result.stderr);
  };
  const cli = (...args: string[]) => call(args);
  write('.product-docs/inputs/knowledge.json', conclusion ? { ...knowledge, records: knowledge.records.map(record =>
    record.kind === 'claim' ? { ...record, conclusion } : record.kind === 'evidence'
      ? { ...record, source_commit: '1eaf30774d84ff316450305196858c2017546648' } : record) } : knowledge);
  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(root, 'receipt-rule.ts'));
  const saved = cli('knowledge', 'save');
  assert.equal(saved.status, 'completed');
  const baseline = conclusion ? { ...reliability.baseline, digest: saved.digest } : reliability.baseline;
  assert.equal(saved.digest, baseline.digest);
  const report = seal({ ...reliability.evaluations[0], status: 'validated', limits: ['内部评测明细'] });
  const review = seal({ ...development, baseline, evaluation: { id: report.id, revision: report.revision, digest: report.digest },
    inventory: { ...development.inventory, independence: 'independent', candidates: development.inventory.questions,
      expected: development.inventory.questions } });
  const bundle = seal({ ...reliability, baseline, scope_reports: [review, conclusion ? seal({ ...runtime, baseline }) : runtime], evaluations: [report] });
  write('docs/knowledge/reliability/0000000000000001.json', bundle);
  const evaluationAuthority = { version: 1 as const, entries: [{ baseline,
    scope_digest: digest([review.scope, reliability.risks[0]]), report }] };
  writeFileSync(trust, JSON.stringify(evaluationAuthority));
  const task = { questions: [question, { ...question, id: 'ONLINE', purpose: 'runtime',
    checks: { ...question.checks, report: runtime.id } }] };
  write('.product-docs/inputs/task-review.json', task);
  const records = knowledge.records.map(({ id, revision }) => ({ id, revision }));
  const policy = { subject: 'reader', permissionVersion: '1', records, checkReports: [review, runtime]
    .map(({ id }) => ({ id, bundleDigest: bundle.digest })), evaluationAuthority, taskContexts: [taskPin(task)] };
  const policyFile = join(parent, 'policy.json');
  const authorize = (value: object) => writeFileSync(policyFile, JSON.stringify({ ...value, cursor_secret: '2a'.repeat(32) }));
  authorize(policy);
  const restricted = (...args: string[]) => {
    const local = { ...env, ONTOWICK_QUERY_POLICY_FILE: policyFile };
    const result = spawnSync(process.execPath, ['--import', clock, entry, 'context', goal, '--task-id', 'review', ...args, '--json'],
      { cwd: root, encoding: 'utf8', timeout: 30000, env: local });
    assert.ifError(result.error);
    return JSON.parse(result.stdout || result.stderr);
  };
  return { root, write, cli, call, env, policy, authorize, restricted, policyFile };
}

async function connect(t: TestContext, root: string, env: NodeJS.ProcessEnv, policy?: object) {
  const child = spawn(process.execPath, ['--import', clock, entry, 'mcp', '--project', root], {
    env: { ...env, ...(policy && { ONTOWICK_MCP_POLICY: JSON.stringify(policy) }) }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const send = (method: string, params: object, requestId?: number) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
  const request = async (method: string, params: object) => {
    send(method, params, ++id);
    const line = await lines.next();
    assert.ok(!line.done, 'MCP 连接提前退出');
    const reply = JSON.parse(line.value);
    return reply.result ?? { structuredContent: reply.error };
  };
  const initialized = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: '验收', version: '1' } });
  assert.equal(initialized.protocolVersion, '2025-11-25');
  send('notifications/initialized', {});
  const call = (args: object) => request('tools/call', { name: 'ontowick_context', arguments: args });
  return Object.assign(async (args: object) => (await call(args)).structuredContent, { envelope: call });
}

const input = { taskId: 'review', goal, maxTokens: 20000 };
const compare = ({ questions, results, total }: ReturnType<typeof JSON.parse>) => ({ questions, results, total });

test('分题简要回执直接交付业务结论、条件和引用，且保留采用范围', async t => {
  const conclusion = '启用超收策略时，普通 A 仓允许按订单行计划量累计超收 5%。';
  const { root, restricted, env, policyFile, authorize, policy } = project(t, conclusion);
  const mcp = await connect(t, root, { ...env, ONTOWICK_QUERY_POLICY_FILE: policyFile });
  const full = await mcp(input);
  const envelope = await mcp.envelope({ ...input, format: 'conclusions' });
  const compact = envelope.structuredContent;
  const cli = restricted('--format', 'conclusions', '--max-tokens', '20000');
  assert.deepEqual(compare(compact), compare(cli));
  const source = compact.results.find((item: { question_id: string }) => item.question_id === 'SOURCE');
  const detailed = full.results.find((item: { question_id: string }) => item.question_id === 'SOURCE');
  assert.equal(source.record.conclusion, conclusion);
  assert.deepEqual(source.record.conditions, detailed.record.conditions);
  assert.deepEqual(source.record.valid_time, detailed.record.valid_time);
  assert.equal(source.basis[0].path, 'receipt-rule.ts');
  assert.equal(source.basis[0].locator, detailed.basis[0].locator);
  assert.equal(source.basis[0].source_commit, '1eaf30774d84ff316450305196858c2017546648');
  assert.equal(source.basis[0].evidence_version, detailed.basis[0].source_version);
  assert.equal(source.basis[0].sha256, undefined);
  assert.deepEqual(envelope.content, []);
  assert.deepEqual(compact.questions.map((item: { confidence: { may_rely_on_scope: boolean } }) => item.confidence.may_rely_on_scope),
    [true, false]);
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
  assert.equal(compact.questions[0].confidence.dimensions, undefined);
  const tiny = await mcp({ ...input, format: 'conclusions', maxTokens: 1 });
  assert.equal(tiny.code, 'QUERY_BUDGET_TOO_SMALL');
  assert.equal((await mcp({ ...input, cursor: tiny.next_cursor })).code, 'CURSOR_INVALID');
  const resumed = await mcp({ ...input, format: 'conclusions', cursor: tiny.next_cursor });
  assert.equal(resumed.results[0].record.conclusion, conclusion);
  authorize({ ...policy, permissionVersion: 'revoked', records: policy.records.filter(item => !item.id.startsWith('evidence_')) });
  const denied = await mcp({ ...input, format: 'conclusions' });
  assert.doesNotMatch(JSON.stringify(denied), /允许按订单行计划量累计超收|receipt-rule\.ts/);
});

test('KR-18 三个入口协商严格模式，缺少能力的范围被扣留且其余范围仍可查询', async t => {
  const { root, restricted, env, policy, authorize, policyFile, write } = project(t);
  let current = { ...policy, cursorKey: Buffer.alloc(32), now: () => new Date(at) };
  const client = await sdk.openQuery({ root, authorization: { ...policy, cursorKey: Buffer.alloc(32), now: () => new Date(at) },
    refreshAuthorization: async () => current });
  t.after(() => client.close());
  const strict = { ...input, requireEvidenceMode: 'strict' as const };
  assert.equal((await client.context(strict)).code, 'EVIDENCE_CAPABILITY_REQUIRED');
  const previous = process.env.ONTOWICK_EVIDENCE_MODE;
  process.env.ONTOWICK_EVIDENCE_MODE = env.ONTOWICK_EVIDENCE_MODE = 'strict';
  t.after(() => {
    if (previous === undefined) delete process.env.ONTOWICK_EVIDENCE_MODE;
    else process.env.ONTOWICK_EVIDENCE_MODE = previous;
  });
  const mcp = await connect(t, root, { ...env, ONTOWICK_QUERY_POLICY_FILE: policyFile });
  const viaCli = () => restricted('--require-evidence-mode', 'strict', '--max-tokens', String(input.maxTokens));
  const partial = viaCli();
  assert.equal(partial.status, 'needs_agent');
  assert.equal(partial.questions[0].confidence.may_rely_on_scope, true);
  assert.deepEqual(partial.questions[1], { id: 'ONLINE', purpose: 'runtime', status: 'gap', code: 'EVIDENCE_CAPABILITY_REQUIRED' });
  assert.deepEqual(compare(await client.context(strict)), compare(partial));
  assert.deepEqual(compare(await mcp(strict)), compare(partial));
  const denied = { ...policy, permissionVersion: '2', checkReports: [] };
  current = { ...current, ...denied };
  authorize(denied);
  const unavailable = await client.context(strict);
  assert.equal(unavailable.code, 'EVIDENCE_CAPABILITY_REQUIRED');
  assert.deepEqual(await mcp(strict), unavailable);
  assert.deepEqual(viaCli(), unavailable);
  assert.deepEqual(Object.keys(unavailable).sort(), ['code', 'message', 'status']);
  const missing = { questions: [{ ...question, checks: { ...question.checks, report: 'missing' } }] };
  write('.product-docs/inputs/task-review.json', missing);
  const allowsMissing = { ...policy, permissionVersion: '3', taskContexts: [taskPin(missing)] };
  current = { ...current, ...allowsMissing };
  authorize(allowsMissing);
  assert.deepEqual(await client.context(strict), unavailable);
  assert.deepEqual(await mcp(strict), unavailable);
  assert.deepEqual(viaCli(), unavailable);
});

test('同一时点 CLI、SDK、MCP 的应检项、等级、引用及缺口一致', { timeout: 90000 }, async t => {
  const { root, restricted, env, policy } = project(t);
  const expected = restricted('--max-tokens', String(input.maxTokens));
  assert.equal(expected.questions[0].confidence.level, 'A');
  assert.equal(expected.questions[0].confidence.may_rely_on_scope, true);
  assert.equal(expected.questions[1].confidence.level, 'C');
  assert.ok(expected.results.some((item: { basis?: unknown[] }) => item.basis?.length));
  const client = await sdk.openQuery({ root, authorization: { ...policy, cursorKey: Buffer.alloc(32, 42), now: () => new Date(at) } });
  t.after(() => client.close());
  assert.equal(typeof client.context, 'function', 'SDK 应提供分题只读查询');
  assert.deepEqual(compare(await client.context(input)), compare(expected));
  const mcp = await connect(t, root, env, policy);
  assert.deepEqual(compare(await mcp(input)), compare(expected));
});

test('低预算可续查，换身份或撤权后旧游标失效且三个入口均不返回隐藏依据', { timeout: 90000 }, async t => {
  const { root, env, policy, policyFile, authorize, restricted, cli } = project(t);
  const key = Buffer.alloc(32, 42);
  let current = { ...policy, cursorKey: key, now: () => new Date(at) };
  const client = await sdk.openQuery({ root, authorization: current, refreshAuthorization: () => current });
  t.after(() => client.close());
  const mcp = await connect(t, root, { ...env, ONTOWICK_QUERY_POLICY_FILE: policyFile });
  const denied = { ...policy, permissionVersion: 'no-task', taskContexts: [] };
  current = { ...current, ...denied };
  authorize(denied);
  const hidden = await client.context(input);
  assert.equal(hidden.code, 'TASK_CONTEXT_UNAVAILABLE');
  assert.deepEqual(hidden, await client.context({ ...input, taskId: 'missing' }));
  assert.deepEqual(hidden, await mcp(input));
  assert.deepEqual(hidden, restricted('--max-tokens', String(input.maxTokens)));
  current = { ...current, ...policy };
  authorize(policy);
  const low = { ...input, maxTokens: 1 };
  const first = await client.context(low);
  assert.equal(first.code, 'QUERY_BUDGET_TOO_SMALL');
  assert.ok(first.next_cursor);
  const mcpFirst = await mcp(low);
  const localFirst = restricted('--max-tokens', '1');
  const next = { ...input, cursor: first.next_cursor };
  assert.deepEqual(compare(await client.context(next)), compare(await mcp({ ...input, cursor: mcpFirst.next_cursor })));
  assert.equal(restricted('--max-tokens', String(input.maxTokens), '--cursor', localFirst.next_cursor).total, 2);
  const other = await sdk.openQuery({ root, authorization: { ...current, subject: 'another-reader' } });
  t.after(() => other.close());
  assert.equal((await other.context(next)).code, 'CURSOR_INVALID');
  const revoked = { ...policy, permissionVersion: '2', records: policy.records.slice(0, 1) };
  current = { ...current, ...revoked };
  authorize(revoked);
  assert.equal((await client.context(next)).code, 'CURSOR_INVALID');
  assert.equal((await mcp({ ...input, cursor: mcpFirst.next_cursor })).code, 'CURSOR_INVALID');
  assert.equal(restricted('--max-tokens', String(input.maxTokens), '--cursor', localFirst.next_cursor).code, 'CURSOR_INVALID');
  const after = await client.context(input);
  assert.deepEqual(compare(after), compare(await mcp(input)));
  assert.deepEqual(compare(after), compare(restricted('--max-tokens', String(input.maxTokens))));
  assert.equal(after.total, 0);
  assert.deepEqual(after.questions[0].coverage, { expected: null, not_built: null, not_fetched: null,
    code: 'UNKNOWN_DENOMINATOR', not_delivered: 0 });
  assert.doesNotMatch(JSON.stringify(after), /receipt-rule\.ts|内部评测明细/);
  const beforeRebuild = compare(after);
  assert.equal(cli('knowledge', 'rebuild-index').status, 'completed');
  assert.deepEqual(compare(await client.context(input)), beforeRebuild);
  const restored = { ...policy, permissionVersion: '3' };
  current = { ...current, ...restored };
  authorize(restored);
  const indexed = await client.context(input);
  assert.equal(indexed.questions[0].confidence.may_rely_on_scope, true);
  rmSync(join(root, '.product-docs/cache/knowledge.sqlite'));
  assert.deepEqual(compare(await client.context(input)), compare(indexed));
  assert.equal(cli('knowledge', 'rebuild-index').status, 'completed');
  assert.deepEqual(compare(await mcp(input)), compare(indexed));
  authorize({ ...restored, subject: 'another-reader' });
  assert.equal((await mcp(input)).code, -32603, '既有 MCP 连接不能切换到另一个身份');
  const reconnected = await connect(t, root, { ...env, ONTOWICK_QUERY_POLICY_FILE: policyFile });
  assert.deepEqual(compare(await reconnected(input)), compare(indexed));
});

test('受控选集必须依当前交付用途判断，暂停后扣留成品，恢复后允许外部技能继续使用正文', { timeout: 90000 }, async t => {
  const { root, cli, call, write, env } = project(t);
  const [action, evidence, rule] = knowledge.records;
  const text = '# 收货操作\n\n按订单累计数量核对超收上限。\n';
  const binding = { scope: 'ordinary-receipt', role: '仓管员', purpose: 'training', language: 'zh-CN', product_version: 'v1',
    revision: 2, valid_at: at, known_at: at };
  write('.product-docs/inputs/knowledge.json', { ...knowledge, base_digest: reliability.baseline.digest, submission_id: 'delivery',
    records: [action, { ...evidence, revision: 2, perspective: 'required', method: 'business_confirmation' },
      { ...rule, revision: 2, perspective: 'required' }],
    scopes: [{ id: binding.scope, inventory_revision: 'v1', completeness: 'complete', pending: [],
      sources: { [evidence.source_id]: evidence.source_version } }], dependencies: [],
    documents: [{ id: 'training', draft_path: null, proposed: text }] });
  const submitted = cli('knowledge', 'submit');
  assert.equal(submitted.status, 'prepared', JSON.stringify(submitted));
  const accepted = cli('knowledge', 'publish', 'delivery');
  assert.equal(accepted.status, 'completed', JSON.stringify(accepted));
  const baseline = { ...reliability.baseline, revision: 2, digest: accepted.digest };
  const scope = { ...development.scope, purpose: 'delivery' };
  const report = seal({ ...reliability.evaluations[0], scope, status: 'validated', limits: ['内部评测明细'] });
  const review = seal({ ...development, scope, baseline,
    inventory: { ...development.inventory, independence: 'independent', candidates: development.inventory.questions,
      expected: development.inventory.questions },
    sources: development.sources.map(source => ({ ...source, revision: 2 })),
    evaluation: { id: report.id, revision: report.revision, digest: report.digest } });
  const bundle = seal({ ...reliability, baseline, scope_reports: [review], evaluations: [report],
    checks: reliability.checks.map(check => ({ ...check, evidence_types: ['required'],
      leads: check.leads.map(source => ({ ...source, revision: 2 })) })) });
  write('docs/knowledge/reliability/0000000000000002.json', bundle);
  const allow = (value: object) => writeFileSync(env.ONTOWICK_EVALUATION_TRUST!, JSON.stringify({ version: 1,
    entries: [{ baseline, scope_digest: digest([scope, reliability.risks[0]]), report: value }] }));
  const records = [{ id: action.id, revision: 1 }, { id: evidence.id, revision: 2 }, { id: rule.id, revision: 2 }];
  const grant = { ...binding, digest: accepted.digest, records,
    items: [{ target: rule.id, document: 'training', sha256: createHash('sha256').update(text).digest('hex'), images: [],
      decision: { ...question.checks, bundleDigest: bundle.digest, domain: 'wms' } }] };
  write('.product-docs/selection-grants-v2.json', { version: 2, grants: [grant] });
  write('.product-docs/inputs/select.json', { ...binding, targets: [rule.id] });
  const legacyEntry = process.env.KR17_LEGACY_ENTRY;
  if (legacyEntry) {
    const downgraded = spawnSync(process.execPath, ['--import', clock, legacyEntry, 'select', '--json'],
      { cwd: root, env, encoding: 'utf8', timeout: 30000 });
    assert.ifError(downgraded.error);
    const result = JSON.parse(downgraded.stdout);
    assert.equal(result.code, 'SELECTION_NOT_AUTHORIZED');
    assert.equal(result.reader, undefined);
  }
  assert.equal(cli('select').code, 'SELECTION_EMPTY', '评测未授权时须扣留材料');
  allow(report);
  const { decision: _decision, ...legacyItem } = grant.items[0];
  write('.product-docs/selection-grants.json', { grants: [{ ...grant, items: [legacyItem] }] });
  assert.equal(cli('select').code, 'SELECTION_NOT_AUTHORIZED', '迁移须先撤除旧授权');
  write('.product-docs/selection-grants.json', { grants: [] });
  const selected = cli('select');
  assert.equal(selected.status, 'completed', JSON.stringify(selected));
  assert.match(selected.reader.text, /按订单累计数量/);
  write('.product-docs/inputs/production/manual.json', { format: 'markdown', title: '收货操作', source: { type: 'selection' } });
  cli('produce', 'install');
  assert.equal(cli('produce', 'preview', 'manual').status, 'completed');
  env.ONTOWICK_EVIDENCE_MODE = 'rollback';
  assert.equal(cli('select').code, 'SELECTION_EMPTY');
  assert.equal(cli('produce', 'publish', 'manual').code, 'INPUT_CHANGED');
  delete env.ONTOWICK_EVIDENCE_MODE;
  allow(seal({ ...report, status: 'suspended' }));
  const blocked = cli('produce', 'publish', 'manual');
  assert.equal(blocked.code, 'INPUT_CHANGED');
  assert.equal(blocked.preview, undefined);
  assert.equal(existsSync(join(root, 'build/product-docs/works/manual')), false);
  assert.equal(cli('select').code, 'SELECTION_EMPTY');
  const external = join(dirname(root), 'external');
  mkdirSync(external);
  cpSync(new URL('../renderers/ontowick-markdown/', import.meta.url), join(external, 'skill'), { recursive: true });
  writeFileSync(join(external, 'handbook.md'), '# 通用操作\n\n交班前核对交接单。\n');
  writeFileSync(join(external, 'input.json'), JSON.stringify({ version: 'v1', text: 'handbook.md', output: 'delivery', images: [] }));
  const standalone = spawnSync(process.execPath, ['skill/build.mjs', 'input.json'], { cwd: external, encoding: 'utf8', timeout: 30000 });
  assert.equal(JSON.parse(standalone.stdout).status, 'completed', standalone.stderr);
  assert.match(readFileSync(join(external, 'delivery/README.md'), 'utf8'), /交班前核对交接单/);
  allow(report);
  const published = cli('produce', 'publish', 'manual');
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const reader = readFileSync(join(root, published.entry), 'utf8');
  assert.match(reader, /按订单累计数量/);
  assert.doesNotMatch(reader, /内部评测明细|receipt-rule\.ts|claim_|decision_contract/);
  const task = { questions: [{ ...question, purpose: 'delivery' }] };
  write('.product-docs/inputs/task-review.json', task);
  const client = await sdk.openQuery({ root, authorization: { subject: 'reader', permissionVersion: '1', records, delivery: records,
    cursorKey: Buffer.alloc(32, 42), now: () => new Date(at), checkReports: [{ id: review.id, bundleDigest: bundle.digest }],
    taskContexts: [taskPin(task)],
    evaluationAuthority: { version: 1, entries: [{ baseline, scope_digest: digest([scope, reliability.risks[0]]), report }] } } });
  t.after(() => client.close());
  const expected = compare(await client.context(input));
  assert.equal(expected.questions[0].confidence.level, 'A');
  assert.equal(expected.questions[0].confidence.may_rely_on_scope, true);
  // 正文未授予查询身份。它的损坏和恢复均不得改变其可见规则的查询结果。
  const document = join(root, 'docs/knowledge/content', grant.items[0].sha256 + '.md');
  writeFileSync(document, '受限制作材料');
  assert.deepEqual(compare(await client.context(input)), expected);
  assert.equal(cli('select').code, 'SELECTION_EMPTY');
  writeFileSync(document, text);
  assert.deepEqual(compare(await client.context(input)), expected);
  write('.product-docs/inputs/select.json', { ...binding, targets: [rule.id, '受限请求甲', '受限请求乙'] });
  const partial = cli('select');
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.internal.diagnostics, [{ code: 'CONTENT_UNAVAILABLE' }]);
  assert.match(partial.reader.text, /按订单累计数量/);
  assert.doesNotMatch(JSON.stringify(partial), /受限请求甲|受限请求乙/);

  write('.product-docs/inputs/select.json', { ...binding, targets: [rule.id] });
  write('.product-docs/inputs/production/repreview.json', { format: 'markdown', title: '收货操作', source: { type: 'selection' } });
  assert.equal(cli('produce', 'preview', 'repreview').status, 'completed');
  env.ONTOWICK_EVALUATION_LEDGER = join(dirname(root), 'private-evaluations.json');
  const reviewer = 'sample-reviewer', sample = 'reservation-flag';
  const evalCommand = (command: string[], input: object, actor = reviewer) => call(['evaluation', ...command], input, actor);
  const check = (result: any) => assert.equal(result.status, 'completed', JSON.stringify(result));
  check(evalCommand(['open'], { id: report.id, revision: report.revision + 1, baseline, scope, risk: reliability.risks[0],
    review_digest: review.digest, benchmark: report.benchmark, policy: report.policy, expires_at: report.expires_at,
    adjudicator: reviewer, cases: [{ id: sample, unit: { scenario: '整单确认', phase: '确认', conditions: '提交前已被预占',
      expected: '拒绝提交' }, question: '还可以确认吗', origin: 'feedback', critical: true, evidence: [digest('合成的独立测试')] }] }));
  check(evalCommand(['freeze'], { sample, answer: '可以确认', citations: [], gaps: [], next_action: '制作收货资料',
    level: 'A', may_rely_on_scope: true, receipt_digest: digest('暂停前首次交付回执') }, 'sample-predictor'));
  check(evalCommand(['flag', '--yes'], { sample }));
  assert.equal(cli('produce', 'publish', 'repreview').code, 'INPUT_CHANGED');
  assert.equal(cli('select').code, 'SELECTION_EMPTY');
  const previousTrust = process.env.ONTOWICK_EVALUATION_TRUST;
  process.env.ONTOWICK_EVALUATION_TRUST = env.ONTOWICK_EVALUATION_TRUST;
  t.after(() => {
    if (previousTrust === undefined) delete process.env.ONTOWICK_EVALUATION_TRUST;
    else process.env.ONTOWICK_EVALUATION_TRUST = previousTrust;
  });
  assert.equal((await client.context(input)).questions[0].confidence?.assessment.status, 'suspended');
});
