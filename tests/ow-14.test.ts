import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startExportFixture, targetFor, webPlan, httpPlan } from '../fixtures/ow-14/export-server.mjs';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

async function project(t: TestContext, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ow-14 '));
  const fixture = await startExportFixture(root, options);
  t.after(async () => { await fixture.close(); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, '.product-docs', 'inputs'), { recursive: true });
  return {
    root, ...fixture,
    async verify(input: { target: { runner: string }; plan?: unknown; observation_id?: string }) {
      await writeFile(join(root, '.product-docs', 'inputs', 'verify.json'), JSON.stringify(input));
      try {
        const { stdout } = await exec(process.execPath, [entry, 'verify', '--runner', input.target.runner, '--json'], { cwd: root });
        return { exit: 0, ...JSON.parse(stdout) };
      } catch (error) {
        const failure = error as { code: number; stdout: string; stderr: string };
        return { exit: failure.code, ...JSON.parse(failure.stdout || failure.stderr) };
      }
    },
  };
}

test('页面实际导出后登记项目结论，重放留在原项目范围', async t => {
  const fixture = await project(t);
  const target = await targetFor('web');
  const result = await fixture.verify({ target, plan: webPlan(fixture.base, target) });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.observation.target.scope, 'single-project');
  assert.equal(result.observation.observed_build, 'export-fixture-v1');
  assert.equal(result.observation.materials[0].kind, 'screenshot');
  assert.match(result.observation.materials[0].sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(await fixture.exported(), { scope: 'single-project', rows: [{ project: 'demo-project', units: 110 }] });
  const saved = await readFile(join(fixture.root, result.file));
  const replay = await fixture.verify({ target, observation_id: result.observation.id });
  assert.equal(replay.status, 'passed');
  const next = await fixture.verify({ target: { ...target, scope: 'group' }, observation_id: result.observation.id });
  assert.equal(next.code, 'OBSERVATION_SCOPE_MISMATCH');
  const stale = await fixture.verify({ target: { ...target, build: 'export-fixture-v2' }, observation_id: result.observation.id });
  assert.equal(stale.code, 'STALE_EVIDENCE');
  const staleSources = await fixture.verify({
    target: { ...target, sources: { ...target.sources, policy: 'new-policy' } }, observation_id: result.observation.id,
  });
  assert.equal(staleSources.code, 'STALE_EVIDENCE');
  assert.deepEqual(await readFile(join(fixture.root, result.file)), saved);
});

test('HTTP 执行导出并读回结果，登记的摘要可移交且不含原始请求', async t => {
  const fixture = await project(t);
  const target = await targetFor('http');
  const result = await fixture.verify({ target, plan: httpPlan(fixture.base, target) });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.observation.target.input.id, 'project-export-http');
  assert.deepEqual(result.observation.assertions, [{ step_id: 'read-export', assertion_id: 'project-rows', passed: true, observed_scope: 'single-project' }]);
  assert.ok(result.observation.materials.some((material: { kind: string }) => material.kind === 'http-response'));
  assert.equal(await fixture.count(), 1);
  const saved = await readFile(join(fixture.root, result.file), 'utf8');
  for (const privateValue of [fixture.base, 'private-demo-token', 'demo-project']) assert.ok(!saved.includes(privateValue));
  await fixture.reset();
  assert.equal(await fixture.count(), 0);
  const repeated = await fixture.verify({ target, plan: httpPlan(fixture.base, target) });
  assert.equal(repeated.status, 'passed');
  assert.notEqual(repeated.observation.id, result.observation.id);
});

test('实际角色、配置、来源组合和构建必须匹配，缺少执行条件时保留待办', async t => {
  const target = await targetFor('http');
  for (const [options, code] of [
    [{ role: 'viewer' }, 'ROLE_MISMATCH'],
    [{ configuration: 'other-config' }, 'CONFIGURATION_MISMATCH'],
    [{ omitPolicy: true }, 'SOURCE_MISMATCH'],
    [{ build: 'export-fixture-v0' }, 'STALE_EVIDENCE'],
  ] as const) {
    const fixture = await project(t, options);
    const result = await fixture.verify({ target, plan: httpPlan(fixture.base, target) });
    assert.equal(result.code, code, JSON.stringify(result));
    assert.equal(result.status, 'blocked');
    assert.equal(await fixture.count(), 0);
  }
  const fixture = await project(t);
  const unavailable = await fixture.verify({ target: { ...target, scope: 'group' }, plan: null });
  assert.equal(unavailable.code, 'EXECUTION_NOT_CONFIGURED');
  assert.equal(unavailable.observation.status, 'blocked');
});

test('页面只看到点击或只看到既有结果，都不能登记通过', async t => {
  const fixture = await project(t);
  const target = await targetFor('web');
  const plan = webPlan(fixture.base, target);
  plan.steps[0].checks[0].selector = 'button';
  plan.steps[0].checks[0].expected_text = '导出项目';
  const clickOnly = await fixture.verify({ target, plan });
  assert.equal(clickOnly.status, 'failed', JSON.stringify(clickOnly));
  assert.equal(clickOnly.observation.assertions[0].passed, false);
  const invalid = webPlan(fixture.base, target);
  invalid.steps[0].checks = [];
  const missing = await fixture.verify({ target, plan: invalid });
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.code, 'ASSERTION_BINDING_MISSING');
});

test('HTTP 动作返回成功但业务结果失败时保留失败证据', async t => {
  const fixture = await project(t, { units: 15 });
  const target = await targetFor('http');
  const result = await fixture.verify({ target, plan: httpPlan(fixture.base, target) });
  assert.equal(result.status, 'failed');
  assert.equal(result.observation.assertions[0].passed, false);
  assert.equal(await fixture.count(), 1);
});

test('改写新计划的结论范围也不能把实际项目导出登记为分组导出', async t => {
  const fixture = await project(t);
  for (const runner of ['web', 'http']) {
    const target = { ...await targetFor(runner), scope: 'group' };
    const plan = (runner === 'web' ? webPlan : httpPlan)(fixture.base, target);
    plan.observation_for.scope = 'group';
    const result = await fixture.verify({ target, plan });
    assert.equal(result.status, 'failed', JSON.stringify(result));
    assert.equal(result.observation.assertions[0].passed, false);
    assert.equal(result.observation.assertions[0].observed_scope, 'single-project');
    assert.equal((await fixture.exported()).scope, 'single-project');
    await fixture.reset();
  }
});
