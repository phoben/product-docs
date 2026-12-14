import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const entry = process.env.KU03_ENTRY ? resolve(process.env.KU03_ENTRY)
  : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const model = 'demo/economy';
const file = 'receiving.ts';
const execute = promisify(execFile);
const clueModule = process.env.KU03_ENTRY ? pathToFileURL(resolve(process.env.KU03_ENTRY, '..', 'core/knowledge/change-clues.js'))
  : new URL('../src/core/knowledge/change-clues.ts', import.meta.url);

function input(root: string, name: string, body: unknown) {
  writeFileSync(join(root, '.product-docs', 'inputs', name + '.json'), JSON.stringify(body));
}

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.ok(result.stdout, result.stderr);
  return JSON.parse(result.stdout);
}

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '正式 收尾-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.product-docs/\n');
  writeFileSync(join(root, file), 'export const limit = 1;\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.invalid', ...args], { stdio: 'pipe' });
  git('init');
  git('add', '.');
  git('commit', '-m', '样例基线');
  return root;
}

function authorize(root: string, scopes = [{ scope_id: '收货', materials: [file] }], budget = 10) {
  input(root, 'maintenance-authorization', { base_revision: 0, scopes, models: [model],
    actions: ['read', 'dispatch', 'claim', 'submit'], budget_limit: budget });
  assert.equal(cli(root, 'maintenance', 'authorization', 'grant', '--yes').status, 'active');
}

function prepare(root: string, id: string, items: { scope_id: string; paths: string[]; units: number; decision_prompt?: string }[] =
  [{ scope_id: '收货', paths: [file], units: 1 }], rule_verification?: unknown) {
  const run = cli(root, 'run', 'create');
  input(root, 'task-' + id, { mode: 'change', paths: items.flatMap(item => item.paths), rule_verification });
  assert.equal(cli(root, 'context', '核对收货限制', '--task-id', id).checkpoint, 0);
  input(root, 'maintenance-closeout', { project_id: 'fixture', run_id: run.run_id, model, items });
  const result = cli(root, 'maintenance', 'closeout', 'prepare', id);
  assert.equal(result.status, 'prepared', JSON.stringify(result));
  return run;
}

function finishDevelopment(root: string, id: string, files: Record<string, string>, checked = Object.keys(files)) {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  input(root, 'task-' + id + '.delivery', { checkpoint: 0, status: 'completed', summary: '完成隔离验证',
    files: Object.fromEntries(Object.entries(files).map(([path, text]) => [path, hash(text)])),
    checks: checked.map(path => ({ path, expected: '规则样例通过', actual: '规则样例通过' })) });
  const result = cli(root, 'finish', id, '--attempt', 'delivery');
  assert.equal(result.status, 'completed', JSON.stringify(result));
  return result;
}

test('未完成开发、普通回复和反复保存保持零派工，两轮正式收尾分别入批且可重放', t => {
  const root = workspace(t);
  assert.equal(cli(root, 'maintenance', 'closeout', 'finish', 'missing').code, 'CLOSEOUT_NOT_PREPARED');
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'status').batches, []);
  authorize(root);
  const firstRun = prepare(root, 'first');
  for (let save = 0; save < 3; save++) writeFileSync(join(root, file), 'export const limit = 2;\n');
  assert.equal(cli(root, 'maintenance', 'closeout', 'finish', 'first').code, 'CLOSEOUT_DEVELOPMENT_INCOMPLETE');
  input(root, 'flow-chat', { budget: 1, items: [{ id: 'reply', goal: '普通回复', paths: [] }] });
  assert.equal(cli(root, 'flow', 'start', 'chat').status, 'completed');
  assert.equal(cli(root, 'flow', 'close', 'chat').status, 'completed');
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'status').batches, []);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 0);

  const firstReceipt = finishDevelopment(root, 'first', { [file]: 'export const limit = 2;\n' });
  const first = cli(root, 'maintenance', 'closeout', 'finish', 'first');
  assert.equal(first.batch.run_id, firstRun.run_id);
  assert.equal(first.batch.receipt.checkpoint, firstReceipt.checkpoint);
  assert.equal(first.batch.receipt.attempt, 'delivery');
  assert.equal(first.batch.items[0].status, 'processing');
  assert.deepEqual(first.batch.items[0].request.materials, [file]);
  assert.match(first.batch.items[0].changes[0].source_version, /^snapshot_[0-9a-f]{64}$/);
  assert.equal(first.batch.items[0].changes[0].after, hash('export const limit = 2;\n'));
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'finish', 'first').batch, first.batch);

  prepare(root, 'second');
  finishDevelopment(root, 'second', { [file]: 'export const limit = 3;\n' });
  const second = cli(root, 'maintenance', 'closeout', 'finish', 'second');
  assert.notEqual(second.batch.id, first.batch.id);
  assert.notEqual(second.batch.items[0].request.id, first.batch.items[0].request.id);
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'finish', 'first').batch, first.batch);
  assert.equal(cli(root, 'maintenance', 'closeout', 'status').batches.length, 2);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 2);
});

test('缺证、对账缺口、超预算和越权各自保留断点，独立项在两个收尾进程中只登记一次', async t => {
  const root = workspace(t);
  const entries = [
    { scope_id: '超预算', paths: ['too-expensive.ts'], units: 3 },
    { scope_id: '缺少测试', paths: ['untested.ts'], units: 1 },
    { scope_id: '来源缺口', paths: ['moved.ts'], units: 1 },
    { scope_id: '未授权', paths: ['restricted.ts'], units: 1 },
    { scope_id: '收货', paths: [file], units: 1 },
  ];
  authorize(root, entries.filter(item => item.scope_id !== '未授权').map(item =>
    ({ scope_id: item.scope_id, materials: item.paths })), 2);
  prepare(root, 'delivery', entries);
  const files = Object.fromEntries(entries.map(item => [item.paths[0], 'export const limit = 2;\n']));
  finishDevelopment(root, 'delivery', files, Object.keys(files).filter(path => path !== 'untested.ts'));
  const blob = execFileSync('git', ['hash-object', '-w', 'moved.ts'], { cwd: root, encoding: 'utf8' }).trim();
  const conflict = spawnSync('git', ['update-index', '--index-info'], { cwd: root, encoding: 'utf8',
    input: [1, 2, 3].map(stage => `100644 ${blob} ${stage}\tmoved.ts\n`).join('') });
  assert.equal(conflict.status, 0, conflict.stderr);

  const call = async () => JSON.parse((await execute(process.execPath,
    [entry, 'maintenance', 'closeout', 'finish', 'delivery', '--json'], { cwd: root })).stdout);
  const [left, right] = await Promise.all([call(), call()]);
  assert.deepEqual(left.batch, right.batch);
  const byScope = Object.fromEntries(left.batch.items.map((item: { scope_id: string }) => [item.scope_id, item]));
  assert.equal(byScope.超预算.reason, 'budget_exceeded');
  assert.equal(byScope.缺少测试.reason, 'test_evidence_required');
  assert.equal(byScope.来源缺口.reason, 'source_reconciliation_incomplete');
  assert.equal(byScope.未授权.reason, 'scope_not_allowed');
  assert.equal(byScope.未授权.request, undefined);
  assert.equal(byScope.收货.status, 'processing');
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 1);
  execFileSync('git', ['reset', '--', 'moved.ts'], { cwd: root, stdio: 'pipe' });
  const resumed = cli(root, 'maintenance', 'closeout', 'finish', 'delivery');
  assert.equal(resumed.batch.id, left.batch.id);
  assert.equal(resumed.batch.items.find((item: { scope_id: string }) => item.scope_id === '来源缺口').status, 'processing');
  assert.equal(resumed.batch.items.find((item: { scope_id: string }) => item.scope_id === '收货').request.id, byScope.收货.request.id);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 2);
});

test('无授权先待复核，生成资料变化保持静默，固定来源不能被另一任务复用', t => {
  const root = workspace(t);
  const run = prepare(root, 'unapproved');
  input(root, 'task-other', { mode: 'change', paths: [file] });
  assert.equal(cli(root, 'context', '另一轮', '--task-id', 'other').checkpoint, 0);
  assert.equal(cli(root, 'maintenance', 'closeout', 'prepare', 'other').code, 'CLOSEOUT_RUN_ALREADY_BOUND');
  finishDevelopment(root, 'unapproved', { [file]: 'export const limit = 2;\n' });
  const skipped = cli(root, 'maintenance', 'closeout', 'finish', 'unapproved');
  assert.equal(skipped.status, 'needs_review');
  assert.equal(skipped.batch, null);
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'status').batches, []);
  assert.equal(run.status, 'needs_agent');

  const generated = 'docs/product/generated.md';
  mkdirSync(join(root, 'docs', 'product'), { recursive: true });
  authorize(root, [{ scope_id: '收货', materials: [file, generated] }]);
  prepare(root, 'generated', [{ scope_id: '收货', paths: [generated], units: 1 }]);
  finishDevelopment(root, 'generated', { [generated]: '合成的资料输出\n' });
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'finish', 'generated'), { status: 'quiet', batch: null });
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'status').batches, []);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 0);
});

test('同轮只集中询问一次，逐项保存允许、拒绝和暂缓', t => {
  const root = workspace(t);
  const entries = ['允许', '拒绝', '暂缓'].map((scope_id, index) => ({ scope_id, paths: [`rule-${index}.ts`], units: 1,
    decision_prompt: `是否开始核对${scope_id}范围的规则？` }));
  authorize(root, entries.map(item => ({ scope_id: item.scope_id, materials: item.paths })));
  prepare(root, 'decisions', entries);
  finishDevelopment(root, 'decisions', Object.fromEntries(entries.map(item => [item.paths[0], 'export const limit = 2;\n'])));
  const first = cli(root, 'maintenance', 'closeout', 'finish', 'decisions');
  assert.equal(first.questions.length, 3);
  assert.ok(first.batch.items.every((item: { status: string }) => item.status === 'awaiting_review'));
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'finish', 'decisions').questions, []);
  const answers = Object.fromEntries(first.batch.items.map((item: { id: string; scope_id: string }) => [item.id,
    ({ 允许: 'allow', 拒绝: 'deny', 暂缓: 'defer' } as Record<string, string>)[item.scope_id]]));
  input(root, 'maintenance-decisions', { answers });
  const decided = cli(root, 'maintenance', 'closeout', 'decide', first.batch.id, '--yes');
  assert.equal(decided.status, 'completed');
  assert.deepEqual(decided.batch.items.map((item: { decision: string; status: string }) => [item.decision, item.status]),
    [['allow', 'processing'], ['deny', 'declined'], ['defer', 'deferred']]);
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'decide', first.batch.id, '--yes').batch, decided.batch);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 1);
});

test('正式收尾合并当轮登记的规则线索，逐版本确认无业务影响的变化不入批', async t => {
  const root = workspace(t);
  const format = 'format.ts';
  authorize(root, [{ scope_id: '收货', materials: [file, format] }]);
  const run = prepare(root, 'indexed', [{ scope_id: '收货', paths: [file, format], units: 1 }]);
  finishDevelopment(root, 'indexed', { [file]: 'export const limit = 2;\n', [format]: '// 格式整理\n' });
  const { reconcileKnowledgeClues, recordKnowledgeClue } = await import(clueModule.href) as typeof import('../src/core/knowledge/change-clues.ts');
  const scope = { task_id: 'indexed', project_id: 'fixture', scopes: ['收货'], test_evidence: [] };
  const scanned = await reconcileKnowledgeClues(root, { ...scope, run_id: run.run_id }, 'deny');
  const source = scanned.clues.find(clue => clue.locations[0].path === file)!;
  const recorded = await recordKnowledgeClue(root, { ...scope, source_id: source.source_id, source_version: source.source_version,
    location: { path: file, line: 1 }, rule_id: 'receiving-limit' }, 'allow');
  input(root, 'maintenance-closeout-review', { no_business_impact: [{ source_id: source.source_id,
    source_version: source.source_version, path: format }] });
  const result = cli(root, 'maintenance', 'closeout', 'finish', 'indexed');
  const item = result.batch.items[0];
  assert.equal(item.status, 'processing');
  assert.deepEqual(item.request.materials, [file]);
  assert.deepEqual(item.rule_ids, ['receiving-limit']);
  assert.ok(item.clue_ids.includes(recorded.clue.id));
  const another = mkdtempSync(join(tmpdir(), '收尾关联工作树-'));
  t.after(() => rmSync(another, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['worktree', 'add', '--detach', another], { cwd: root, stdio: 'pipe' });
  assert.deepEqual(cli(another, 'maintenance', 'closeout', 'status').batches, []);
  assert.equal(cli(another, 'maintenance', 'closeout', 'status', result.batch.id).code, 'CLOSEOUT_BATCH_NOT_FOUND');
});

test('真实运行的规则测试以固定索引入批，读取测试材料另受项目授权约束', t => {
  const root = workspace(t);
  const testFile = 'receiving.test.mjs';
  const caseName = '限制改为二';
  writeFileSync(join(root, testFile), `import test from 'node:test';
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    test('${caseName}', () => assert.match(readFileSync(new URL('./${file}', import.meta.url), 'utf8'), /limit = 2/));`);
  authorize(root);
  prepare(root, 'rules', [{ scope_id: '收货', paths: [file, testFile], units: 1 }], {
    version: 1, authorization: '隔离验收', rules: [{ id: 'receiving-limit', required: true, paths: [file],
      intent: 'change', risk: 'normal', approval: { reference: 'fixture-decision', reason: '核对样例' },
      tests: [{ path: testFile, name: caseName, kind: 'positive' }] }],
  });
  const receipt = finishDevelopment(root, 'rules', { [file]: 'export const limit = 2;\n' }, []);
  assert.equal(receipt.rule_verification.rules[0].tests[0].actual, 'pass');
  const blocked = cli(root, 'maintenance', 'closeout', 'finish', 'rules');
  assert.equal(blocked.batch.items[0].reason, 'material_not_allowed');
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 0);

  input(root, 'maintenance-authorization', { base_revision: 1, scopes: [{ scope_id: '收货', materials: [file, testFile] }],
    models: [model], actions: ['read', 'dispatch', 'claim', 'submit'], budget_limit: 10 });
  assert.equal(cli(root, 'maintenance', 'authorization', 'grant', '--yes').status, 'active');
  const allowed = cli(root, 'maintenance', 'closeout', 'finish', 'rules');
  assert.equal(allowed.batch.id, blocked.batch.id);
  const [item] = allowed.batch.items;
  assert.equal(item.status, 'processing');
  assert.deepEqual(item.request.materials, [testFile, file].sort());
  assert.deepEqual(item.test_evidence, [`${testFile}#${caseName}`]);
  assert.equal(item.request.authorization.revision, 2);
});
