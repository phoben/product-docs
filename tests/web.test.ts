import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runWebJourney, type WebJourneyPlan } from '../src/adapters/runners/web.ts';
const { createApplication } = await import('../fixtures/node-web/server.mjs');

async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'pdocs browser '));
  const stateFile = join(root, 'state.json');
  await writeFile(stateFile, JSON.stringify({ nextId: 1, requests: [] }));
  const server = createApplication(stateFile);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const plan: WebJourneyPlan = {
    id: 'journey_submit', role: 'employee', target_sources: { app: 'fixture-base' },
    environment: { id: 'local-test', base_url: base, expected_build_version: 'fixture-base', source_versions: { app: 'fixture-base' }, version_path: '/api/version', version_field: 'version' },
    steps: [{ id: 'step_submit', action_id: 'submit', text_ref: { file: 'README.md', block_id: 'submit_step' }, actions: [
      { type: 'goto', path: '/?role=employee' }, { type: 'fill', selector: '[name=title]', value: '采购办公用品' }, { type: 'click', selector: 'form button' },
    ], checks: [{ id: 'pending', text_ref: { file: 'README.md', block_id: 'submit_result' }, selector: '#list', expected_text: '采购办公用品 — 待审批' }] }],
  };
  return { root, stateFile, plan };
}

test('浏览器真实提交申请，保存与步骤结果关联的截图和来源版本', async t => {
  const { root, plan, stateFile } = await fixture(t);
  const result = await runWebJourney(plan, join(root, 'evidence'));
  assert.equal(result.status, 'passed', result.reason);
  assert.equal(result.observed_build_version, 'fixture-base');
  assert.equal(result.steps[0].assertions[0].passed, true);
  const asset = result.assets[0];
  const bytes = await readFile(join(root, 'evidence', asset.file));
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(asset.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(asset.step_ids, ['step_submit']);
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).requests[0].status, 'pending');
});

test('有截图但业务断言失败时不会被报告为通过，后续步骤未运行', async t => {
  const { root, plan } = await fixture(t);
  plan.steps[0].checks[0].expected_text = '已通过';
  plan.steps.push({ ...plan.steps[0], id: 'step_later' });
  const result = await runWebJourney(plan, join(root, 'evidence'));
  assert.equal(result.status, 'failed');
  assert.equal(result.steps[0].assertions[0].passed, false);
  assert.equal(result.assets[0].verification, 'failed');
  assert.equal(result.steps[1].status, 'not_run');
});

test('运行版本和目标不一致时不执行改变业务数据的动作', async t => {
  const { root, plan, stateFile } = await fixture(t);
  plan.environment.expected_build_version = 'fixture-new';
  const result = await runWebJourney(plan, join(root, 'evidence'));
  assert.equal(result.status, 'blocked');
  assert.equal(result.observed_build_version, 'fixture-base');
  assert.equal(result.steps[0].status, 'not_run');
  assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).requests, []);
  plan.environment.source_versions = { app: 'other-source' };
  const mismatch = await runWebJourney(plan, join(root, 'evidence'));
  assert.equal(mismatch.status, 'blocked');
  assert.equal(mismatch.observed_build_version, null);
});
