import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const entry = process.env.KU06_ENTRY ? resolve(process.env.KU06_ENTRY) : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const model = 'demo/economy';
const file = 'receiving.ts';
const task = 'receiving-change';

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'KU06 隔离验收-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.product-docs/\n');
  writeFileSync(join(root, file), 'export const limit = 1;\n');
  return root;
}

function input(root: string, name: string, body: unknown) {
  writeFileSync(join(root, '.product-docs', 'inputs', name + '.json'), JSON.stringify(body));
}

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.ok(result.stdout, result.stderr);
  return JSON.parse(result.stdout);
}

function hook(root: string, event: 'SessionStart' | 'Stop' | 'SessionEnd', session: string, extras: object = {}) {
  return spawnSync(process.execPath, [entry, 'hook', '--owner', 'product-docs'], {
    cwd: root, input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: root, ...extras }),
    encoding: 'utf8', timeout: 10000,
  });
}

function start(root: string, session: string, extras?: object) {
  const result = hook(root, 'SessionStart', session, extras);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout, result.stderr);
  return JSON.parse(result.stdout).hookSpecificOutput?.additionalContext;
}

function authorize(root: string, path: string) {
  input(root, 'maintenance-authorization', { base_revision: 0, scopes: [{ scope_id: '收货', materials: [path] }],
    models: [model], actions: ['read', 'dispatch', 'claim'], budget_limit: 1 });
  assert.equal(cli(root, 'maintenance', 'authorization', 'grant', '--yes').status, 'active');
}

function prepare(root: string, path = file) {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.invalid', ...args], { stdio: 'pipe' });
  git('init');
  git('add', '.');
  git('commit', '-m', '样例基线');
  authorize(root, path);
  const run = cli(root, 'run', 'create');
  input(root, 'task-' + task, { mode: 'change', paths: [path] });
  assert.equal(cli(root, 'context', '核对收货限制', '--task-id', task).checkpoint, 0);
  input(root, 'maintenance-closeout', { project_id: 'fixture', run_id: run.run_id, model,
    items: [{ scope_id: '收货', paths: [path], units: 1 }] });
  assert.equal(cli(root, 'maintenance', 'closeout', 'prepare', task).status, 'prepared');
}

function finishDevelopment(root: string, path = file) {
  const text = 'export const limit = 2;\n';
  writeFileSync(join(root, path), text);
  input(root, 'task-' + task + '.delivery', { checkpoint: 0, status: 'completed', summary: '完成隔离验证',
    files: { [path]: createHash('sha256').update(text).digest('hex') },
    checks: [{ path, expected: '规则样例通过', actual: '规则样例通过' }] });
  const result = cli(root, 'finish', task, '--attempt', 'delivery');
  assert.equal(result.status, 'completed', JSON.stringify(result));
}

test('会话启动只提醒当前工作树一次，正式派工及扣留额度留给显式收尾', t => {
  const root = workspace(t);
  const other = join(workspace(t), '关联工作树');
  prepare(root);
  assert.doesNotMatch(start(root, 'before-finish') ?? '', /maintenance closeout/);
  finishDevelopment(root);
  assert.match(start(root, 'restart'), /首查.*maintenance closeout status --json/);
  assert.doesNotMatch(start(root, 'restart', { source: 'compact' }) ?? '', /maintenance closeout/);
  execFileSync('git', ['-C', root, 'worktree', 'add', '--detach', other, 'HEAD'], { stdio: 'pipe' });
  mkdirSync(join(other, '.product-docs', 'inputs'), { recursive: true });
  authorize(other, file);
  cpSync(join(root, '.product-docs', 'maintenance', 'closeout'), join(other, '.product-docs', 'maintenance', 'closeout'), { recursive: true });
  assert.equal(start(other, 'restart'), undefined);
  assert.deepEqual(cli(other, 'maintenance', 'closeout', 'status').recovery_pending, []);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 0);
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'status').batches, []);
});

test('未安装 Hook 或缺少关闭回调时，可按显式查询给出的原编号恢复同一批', t => {
  const root = workspace(t);
  prepare(root);
  finishDevelopment(root);
  const { batches, recovery_pending } = cli(root, 'maintenance', 'closeout', 'status');
  assert.deepEqual(batches, []);
  assert.equal(recovery_pending.length, 1);
  const [pending] = recovery_pending;
  assert.equal(pending.task_id, task);
  assert.equal(pending.receipt.attempt, 'delivery');
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'status', pending.id).pending, pending);
  const first = cli(root, 'maintenance', 'closeout', 'finish', pending.task_id);
  assert.equal(first.batch.id, pending.id);
  assert.deepEqual(first.batch.receipt, pending.receipt);
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'finish', task).batch, first.batch);
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'status').recovery_pending, []);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 1);
});

test('已登记派工的未完批次在新会话仍可见，撤权后保持静默', t => {
  const root = workspace(t);
  prepare(root);
  finishDevelopment(root);
  const first = cli(root, 'maintenance', 'closeout', 'finish', task);
  assert.equal(first.batch.items[0].status, 'processing');
  assert.match(start(root, 'worker-resume') ?? '', /maintenance closeout status --json/);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 1);
  assert.equal(cli(root, 'maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
  assert.doesNotMatch(start(root, 'after-revoke') ?? '', /maintenance closeout/);
  assert.equal(cli(root, 'maintenance', 'closeout', 'status', first.batch.id).batch.id, first.batch.id);
});

test('KU-09 同批并发收尾只给一次摘要，宿主确认后不再接续', async t => {
  const root = workspace(t);
  prepare(root);
  finishDevelopment(root);
  const finish = () => cli(root, 'maintenance', 'closeout', 'finish', task);
  const complete = async () => JSON.parse((await promisify(execFile)(process.execPath,
    [entry, 'maintenance', 'closeout', 'finish', task, '--json'], { cwd: root })).stdout);
  const results = await Promise.all([complete(), complete()]);
  assert.equal(results.filter(result => result.presentation.summary.length).length, 1);
  const first = results.find(result => result.presentation.summary.length);
  assert.equal(first.presentation.status, 'generated');
  assert.deepEqual(first.presentation.summary, ['知识维护：1 项处理中。']);
  assert.deepEqual(finish().presentation, { ...first.presentation, summary: [] });
  assert.equal(JSON.parse(hook(root, 'Stop', 'finished').stdout).systemMessage, undefined);
  const status = () => cli(root, 'maintenance', 'closeout', 'status', first.batch.id).presentation;
  assert.deepEqual(status(), { ...first.presentation, summary: [] });
  const acknowledge = () => cli(root, 'maintenance', 'closeout', 'acknowledge', first.batch.id, first.presentation.id, '--yes');
  assert.equal(acknowledge().presentation.status, 'displayed');
  assert.equal(acknowledge().presentation.status, 'displayed');
  assert.equal(status().status, 'displayed');
  assert.doesNotMatch(start(root, 'after-display') ?? '', /maintenance closeout/);
});

test('KU-09 未确认的摘要仅在重启后接续一次，关闭总结或只读时保持静默', t => {
  const root = workspace(t);
  prepare(root);
  finishDevelopment(root);
  const first = cli(root, 'maintenance', 'closeout', 'finish', task);
  assert.equal(first.presentation.status, 'generated');
  const config = join(root, 'product-docs.config.json');
  writeFileSync(config, JSON.stringify({ schema_version: '1.0', docs_dir: 'docs/product', delivery_summary: 'off' }));
  assert.doesNotMatch(start(root, 'summary-off') ?? '', /maintenance closeout/);
  assert.equal(cli(root, 'maintenance', 'closeout', 'finish', task).presentation, undefined);
  rmSync(config);
  assert.match(start(root, 'after-interruption') ?? '', /maintenance closeout/);
  assert.doesNotMatch(start(root, 'second-restart') ?? '', /maintenance closeout/);
  assert.equal(cli(root, 'maintenance', 'closeout', 'status', first.batch.id).presentation.status, 'generated');
  input(root, 'maintenance-authorization', { base_revision: 1, scopes: [{ scope_id: '收货', materials: [file] }],
    models: [model], actions: ['read'], budget_limit: 1 });
  assert.equal(cli(root, 'maintenance', 'authorization', 'grant', '--yes').status, 'active');
  assert.equal(cli(root, 'maintenance', 'closeout', 'acknowledge', first.batch.id, first.presentation.id, '--yes').status, 'blocked');
  assert.doesNotMatch(start(root, 'read-only') ?? '', /maintenance closeout/);
});

test('收尾提示跳过普通回复、重入和自身写入，正常关闭只保存既有断点', t => {
  const root = workspace(t);
  prepare(root);
  const stop = (extras?: object) => {
    const result = hook(root, 'Stop', 'same-session', extras);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).systemMessage;
  };
  assert.equal(stop(), undefined);
  finishDevelopment(root);
  assert.equal(stop({ stop_hook_active: true }), undefined);
  const checkpoint = join(root, 'docs/product/provenance/hooks/checkpoint.json');
  const previous = readFileSync(checkpoint, 'utf8');
  writeFileSync(checkpoint, JSON.stringify({ ...JSON.parse(previous), origin: 'product-docs' }));
  assert.equal(stop(), undefined);
  writeFileSync(checkpoint, previous);
  assert.match(stop() ?? '', /maintenance closeout status --json/);
  assert.equal(stop(), undefined);
  const before = cli(root, 'maintenance', 'closeout', 'status');
  const ended = hook(root, 'SessionEnd', 'same-session');
  assert.equal(ended.status, 0, ended.stderr);
  assert.equal(ended.stdout, '');
  assert.match(readFileSync(join(root, 'docs/product/provenance/hooks/native-events.jsonl'), 'utf8'), /"event":"SessionEnd"/);
  assert.deepEqual(cli(root, 'maintenance', 'closeout', 'status'), before);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 0);
});

test('检查点损坏时三个原生回调均保留诊断并允许宿主继续或退出', t => {
  const root = workspace(t);
  const directory = join(root, 'docs/product/provenance/hooks');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'checkpoint.json'), '{损坏');
  for (const event of ['SessionStart', 'Stop', 'SessionEnd'] as const) {
    const result = hook(root, event, 'broken-state');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /PDOCS_HOOK_FAILED/);
  }
});
