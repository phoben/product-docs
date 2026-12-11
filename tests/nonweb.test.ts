import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { runCliJourney, type CliJourneyPlan, type NonWebCheck } from '../src/adapters/runners/cli.ts';
import { runHttpJourney, type HttpJourneyPlan } from '../src/adapters/runners/http.ts';
const { createApplication } = await import('../fixtures/node-web/server.mjs');

const ref = { file: 'guide.md', block_id: 'expected_result' };
const check = (id: string, path: string[], expected: unknown, stream: 'stdout' | 'stderr' = 'stdout'): NonWebCheck => ({ id, text_ref: ref, type: 'json', path, expected, stream });
async function cli(t: any): Promise<CliJourneyPlan> {
  const root = await mkdtemp(join(tmpdir(), 'pdocs cli '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'state.json'), JSON.stringify({ nextId: 1, requests: [] }));
  return { id: 'journey_cli', role: 'employee', target_sources: { app: 'fixture-base', rules: 'rules-1' },
    environment: { id: 'test-cli', command: 'python', cwd: resolve('fixtures/python-cli'),
      variables: { FIXTURE_STATE: join(root, 'state.json'), FIXTURE_VARIANT: 'base', PYTHONIOENCODING: 'utf-8' },
      source_versions: { app: 'fixture-base', rules: 'rules-1' }, expected_build_version: 'fixture-base', version_args: ['app.py', 'version'], version_field: 'version' },
    steps: [{ id: 'submit', text_ref: ref, args: ['app.py', 'submit', '--title', '采购办公用品'], expected_exit: 0, checks: [check('pending', ['status'], 'pending')] }],
  };
}

test('CLI真实运行Python申请流程，并能核验预期业务拒绝', async t => {
  const plan = await cli(t);
  plan.steps.push({ id: 'deny_approval', text_ref: ref, args: ['app.py', 'approve', '--id', '1'], expected_exit: 1, checks: [check('denied', ['error'], '仅主管可以审批', 'stderr')] });
  const result = await runCliJourney(plan);
  assert.equal(result.status, 'passed', result.reason);
  assert.equal(result.observed_build_version, 'fixture-base');
  assert.deepEqual(result.steps.map(step => step.exit_code), [0, 1]);
  assert.ok(result.steps[0].stdout_sha256?.match(/^[a-f0-9]{64}$/));
});

test('CLI把参数按字面值传递，证据不泄露参数或原始输出', async t => {
  const plan = await cli(t);
  const literal = 'secret $(Write-Output dangerous) & echo injected';
  plan.steps[0].args = ['app.py', 'submit', '--title', literal];
  plan.steps[0].checks = [check('literal-title', ['title'], literal)];
  const result = await runCliJourney(plan);
  assert.equal(result.status, 'passed');
  assert.equal(JSON.stringify(result).includes(literal), false);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('CLI断言失败后停止后续操作，版本不同则完全不执行', async t => {
  const plan = await cli(t);
  plan.steps[0].checks = [check('wrong', ['status'], 'approved')];
  plan.steps.push({ ...plan.steps[0], id: 'later' });
  const failed = await runCliJourney(plan);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.steps[1].status, 'not_run');
  plan.environment.expected_build_version = 'new-version';
  const blocked = await runCliJourney(plan);
  assert.equal(blocked.status, 'blocked');
  assert.ok(blocked.steps.every(step => step.status === 'not_run'));
  plan.environment.expected_build_version = 'fixture-base';
  plan.environment.source_versions.rules = 'other-rules';
  assert.equal((await runCliJourney(plan)).observed_build_version, null);
});

test('CLI命令超时被终止且不因空输出误判通过', async t => {
  const plan = await cli(t);
  plan.environment.command = process.execPath;
  plan.environment.version_args = ['-e', 'console.log(JSON.stringify({version:"fixture-base"}))'];
  plan.steps[0].args = ['-e', 'setTimeout(()=>console.log("done"),30000)'];
  plan.steps[0].timeout_ms = 50;
  plan.steps[0].checks = [{ id: 'done', text_ref: ref, type: 'contains', expected: 'done' }];
  const result = await runCliJourney(plan);
  assert.equal(result.status, 'failed');
  assert.equal(result.steps[0].timed_out, true);
});

async function http(t: any): Promise<HttpJourneyPlan> {
  const root = await mkdtemp(join(tmpdir(), 'pdocs http '));
  const state = join(root, 'state.json');
  await writeFile(state, JSON.stringify({ nextId: 1, requests: [] }));
  const server = createApplication(state);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  return { id: 'journey_http', role: 'employee', target_sources: { app: 'fixture-base' },
    environment: { id: 'test-http', base_url: `http://127.0.0.1:${server.address().port}`, headers: { 'x-role': 'employee', authorization: 'secret-token' }, source_versions: { app: 'fixture-base' }, expected_build_version: 'fixture-base', version_path: '/api/version', version_field: 'version' },
    steps: [{ id: 'submit', text_ref: ref, path: '/api/requests', method: 'POST', body: { title: '采购办公用品' }, expected_status: 201, checks: [check('pending', ['status'], 'pending')] }],
  };
}

test('HTTP实际提交申请并核验业务拒绝，证据不包含凭据和正文', async t => {
  const plan = await http(t);
  plan.steps.push({ id: 'deny', text_ref: ref, path: '/api/requests/1/approve', method: 'POST', body: {}, expected_status: 403, checks: [check('denied', ['error'], '仅主管可以审批')] });
  const result = await runHttpJourney(plan);
  assert.equal(result.status, 'passed', result.reason);
  assert.deepEqual(result.steps.map(step => step.http_status), [201, 403]);
  assert.equal(JSON.stringify(result).includes('secret-token'), false);
  assert.equal(JSON.stringify(result).includes('采购办公用品'), false);
});

test('HTTP业务断言失败和来源不一致均不冒充成功', async t => {
  const plan = await http(t);
  plan.steps[0].checks = [check('wrong', ['status'], 'approved')];
  const failed = await runHttpJourney(plan);
  assert.equal(failed.status, 'failed');
  plan.environment.expected_build_version = 'new-version';
  const blocked = await runHttpJourney(plan);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.steps[0].status, 'not_run');
});

test('HTTP执行器拒绝跨环境地址及重定向，超时返回失败', async t => {
  const plan = await http(t);
  plan.steps[0].path = 'http://different.invalid/private';
  assert.equal((await runHttpJourney(plan)).status, 'failed');
  const server = createServer((request, response) => {
    if (request.url === '/api/version') { response.end('{"version":"fixture-base"}'); return; }
    if (request.url === '/redirect') { response.writeHead(302, { location: 'http://different.invalid' }); response.end(); return; }
    setTimeout(() => response.end('{}'), 500);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  plan.environment.base_url = `http://127.0.0.1:${(server.address() as any).port}`;
  plan.steps[0].path = '/redirect';
  assert.equal((await runHttpJourney(plan)).status, 'failed');
  plan.steps[0].path = '/slow';
  plan.steps[0].timeout_ms = 50;
  assert.equal((await runHttpJourney(plan)).status, 'failed');
});
