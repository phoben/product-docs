import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const entry = process.env.OW32_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const execute = promisify(execFile);

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '工作分流 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{}');
  return root;
}

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.ok(result.stdout, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(result.status, body.status === 'blocked' ? 1 : 0, result.stderr);
  return body;
}

function flow(root: string, action: string, input?: object, id = 'warehouse') {
  if (input) writeFileSync(join(root, '.product-docs', 'inputs', `flow-${id}.json`), JSON.stringify(input));
  return cli(root, 'flow', action, id);
}

test('三种展示模式均能暂停、继续和查看原范围，切换模式不能扩大写入范围', t => {
  const root = project(t);
  const items = [{ id: 'inbound', goal: '查普通仓的超收约定', paths: [] }];
  let report = flow(root, 'start', { items, budget: 3 });
  assert.equal(report.mode, 'auto');
  assert.deepEqual(report.items.map(({ id, paths }: { id: string; paths: string[] }) => ({ id, paths })),
    [{ id: 'inbound', paths: [] }]);
  for (const mode of ['auto', 'collaborative', 'professional']) {
    report = flow(root, 'mode', { revision: report.revision, mode });
    assert.equal(report.mode, mode);
    report = flow(root, 'pause');
    assert.equal(flow(root, 'status').state, 'paused');
    assert.equal(flow(root, 'take').reason, 'paused');
    report = flow(root, 'continue');
    assert.equal(report.state, 'running');
    assert.deepEqual(report.items[0].paths, []);
  }
  assert.equal(flow(root, 'interrupt', { revision: report.revision, id: 'write', goal: '改入库逻辑', paths: ['policy.ts'] }).code,
    'FLOW_SCOPE_EXCEEDED');
  assert.equal(flow(root, 'status').items.length, 1);
});

test('急件先办，原清单和检查点跨进程接续，自动接续受本轮预算约束', t => {
  const root = project(t);
  const items = [
    { id: 'inbound', goal: '构建入库资料', paths: ['policy.ts'] },
    { id: 'shipping', goal: '构建出库资料', paths: [] },
  ];
  flow(root, 'start', { items, budget: 2 });
  let report = flow(root, 'take');
  assert.equal(report.step.id, 'inbound');
  assert.equal(flow(root, 'take').reason, 'active');
  report = flow(root, 'record', { revision: report.revision, id: 'inbound', checkpoint: '已核对普通仓规则' });
  report = flow(root, 'interrupt', { revision: report.revision, id: 'urgent', goal: '先修复普通仓超收', paths: ['policy.ts'] });
  report = flow(root, 'take');
  assert.equal(report.step.id, 'urgent');
  assert.deepEqual(report.step.paths, ['policy.ts']);
  assert.equal(flow(root, 'record', { revision: report.revision, id: 'inbound', checkpoint: '过期的中途结果' }).code,
    'FLOW_ITEM_NOT_ACTIVE');
  report = flow(root, 'record', { revision: report.revision, id: 'urgent', checkpoint: '已复核并验证', done: true });
  assert.equal(flow(root, 'take').reason, 'budget');
  assert.deepEqual(report.items, items);
  assert.equal(flow(root, 'status').progress.inbound.checkpoint, '已核对普通仓规则');
  assert.equal(flow(root, 'status').progress.urgent.done, true);
  flow(root, 'continue');
  report = flow(root, 'take');
  assert.equal(report.step.id, 'inbound');
  assert.equal(report.progress.inbound.checkpoint, '已核对普通仓规则');
});

test('100 件订单到货 108 件只集中询问一次，独立工作继续，保存与收尾提醒合并', t => {
  const root = project(t);
  const plan = { items: [{ id: 'training', goal: '更新超收教学', paths: [] },
    { id: 'shipping', goal: '核对出库流程', paths: [] }], budget: 3 };
  let report = flow(root, 'start', plan);
  const question = {
    id: 'receiving-limit', version: 'requirements-5-code-10', scope: 'ordinary-warehouse', items: ['training'],
    prompt: '普通仓订单 100 件，仓管收到 108 件。应沿用需求上限还是当前系统上限？',
    options: [
      { id: 'requirements', consequence: '按 5% 上限，仓管员会被拦截，须按例外流程交业务负责人处理。' },
      { id: 'implementation', consequence: '按 10% 上限，仓管员可直接登记 108 件入库。' },
    ],
    recommendation: '先请业务负责人核实生效政策，再更新超收教学。',
  };
  report = flow(root, 'question', { revision: report.revision, ...question });
  const key = report.questions[0].key;
  assert.deepEqual(flow(root, 'ask').questions[0].options, question.options);
  assert.deepEqual(flow(root, 'ask').questions, []);
  report = flow(root, 'take');
  assert.equal(report.step.id, 'shipping');
  report = flow(root, 'record', { revision: report.revision, id: 'shipping', checkpoint: '出库复核完成', done: true });
  assert.equal(flow(root, 'take').reason, 'decision');
  report = flow(root, 'answer', { revision: report.revision, key, option: 'requirements' });
  report = flow(root, 'question', { revision: report.revision, ...question });
  assert.equal(report.questions[0].answer, 'requirements');
  assert.deepEqual(flow(root, 'ask').questions, []);
  assert.equal(flow(root, 'take').step.id, 'training');

  for (const [kind, version, summary] of [
    ['quiet', 'save-0', '常规保存'],
    ['impact', 'save-1', '入库培训有影响'],
    ['impact', 'save-2', '入库培训已定位至超收章节'],
    ['impact', 'save-2', '入库培训已定位至超收章节'],
  ]) {
    report = flow(root, 'status');
    flow(root, 'notice', { revision: report.revision, kind, object: 'inbound-training', version, summary });
  }
  const expected = [{ object: 'inbound-training', version: 'save-2', summary: '入库培训已定位至超收章节' }];
  assert.deepEqual(flow(root, 'close').notifications, expected);
  assert.deepEqual(flow(root, 'close').notifications, []);
  report = flow(root, 'start', plan, 'later-session');
  report = flow(root, 'question', { revision: report.revision, ...question }, 'later-session');
  assert.equal(report.questions[0].answer, 'requirements');
  flow(root, 'notice', { revision: report.revision, kind: 'impact', ...expected[0] }, 'later-session');
  assert.deepEqual(flow(root, 'close', undefined, 'later-session').notifications, []);
  report = flow(root, 'status', undefined, 'later-session');
  flow(root, 'question', { revision: report.revision, ...question, version: 'new-policy' }, 'later-session');
  assert.equal(flow(root, 'ask', undefined, 'later-session').questions.length, 1);
});

test('重复认领和并发收尾只生效一次，复制工作区不会接管原队列和提醒', async t => {
  const root = project(t);
  const other = project(t);
  flow(root, 'start', { items: [{ id: 'inbound', goal: '查普通仓', paths: [] }], budget: 4 });
  const run = async (action: string) => JSON.parse((await execute(process.execPath, [entry, 'flow', action, 'warehouse', '--json'],
    { cwd: root, timeout: 15000 })).stdout);
  const work = await Promise.all([run('take'), run('take')]);
  assert.equal(work.filter(report => report.step).length, 1);
  assert.equal(flow(root, 'status').remaining, 3);
  for (const mode of ['collaborative', 'professional']) {
    writeFileSync(join(root, '.product-docs', 'inputs', `flow-warehouse.${mode}.json`), JSON.stringify({ revision: 1, mode }));
  }
  const switches = await Promise.all(['collaborative', 'professional'].map(async mode => {
    try {
      return JSON.parse((await execute(process.execPath, [entry, 'flow', 'mode', 'warehouse', '--attempt', mode, '--json'],
        { cwd: root, timeout: 15000 })).stdout);
    } catch (error) {
      return JSON.parse((error as { stdout: string }).stdout);
    }
  }));
  assert.equal(switches.filter(report => report.code === 'FLOW_CHECKPOINT_CHANGED').length, 1);
  assert.equal(switches.filter(report => report.status === 'completed').length, 1);
  const report = flow(root, 'status');
  flow(root, 'notice', { revision: report.revision, kind: 'impact', object: 'course', version: 'rev-1', summary: '入库课程待复核' });
  const closing = await Promise.all([run('close'), run('close')]);
  assert.equal(closing.flatMap(report => report.notifications).length, 1);
  cpSync(join(root, '.product-docs', 'flows'), join(other, '.product-docs', 'flows'), { recursive: true });
  assert.equal(flow(other, 'status').code, 'FLOW_NOT_FOUND');
  assert.equal(cli(other, 'flow', 'close', 'warehouse', '--artifacts').code, 'FLOW_NOT_FOUND');
  assert.deepEqual(cli(other, 'flow', 'status').flows, []);
});

test('急件先复用计划中的必要调查，已在清单中的任务可提到队首', t => {
  const root = project(t);
  const items = [{ id: 'first', goal: '原有出库调查', paths: [] },
    { id: 'upstream', goal: '查生效上限', paths: [] }, { id: 'urgent', goal: '查超收异常', paths: [] }];
  let report = flow(root, 'start', { items, budget: 4 });
  report = flow(root, 'interrupt', { revision: report.revision, ...items[2], prerequisites: ['upstream'] });
  assert.notEqual(report.status, 'blocked');
  report = flow(root, 'take');
  assert.equal(report.step.id, 'upstream');
  report = flow(root, 'record', { revision: report.revision, id: 'upstream', checkpoint: '已核超收上限', done: true });
  report = flow(root, 'take');
  assert.equal(report.step.id, 'urgent');
  assert.deepEqual(report.items, items);
  report = flow(root, 'record', { revision: report.revision, id: 'urgent', checkpoint: '已核超收异常', done: true });
  assert.equal(flow(root, 'take').step.id, 'first');
});

test('续接原清单时直接收尾登记作品的影响，同版只提醒一次，无影响时静默', t => {
  const root = project(t);
  const plan = { items: [{ id: 'handoff', goal: '核对仓管挂图', paths: [] }], budget: 2 };
  const agreement = readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url), 'utf8');
  const guide = '挂图第 6 页：普通 A 仓超收上限 5%。';
  const input = (file: string) => join(root, '.product-docs', 'inputs', file);
  writeFileSync(join(root, 'agreement.md'), agreement);
  writeFileSync(join(root, 'guide.md'), guide);
  writeFileSync(input('knowledge.json'), readFileSync(new URL('../fixtures/ow-03/warehouse.json', import.meta.url)));
  assert.equal(cli(root, 'knowledge', 'save').status, 'completed');
  mkdirSync(input('artifacts'));
  writeFileSync(input('artifacts/handoff.json'), JSON.stringify({ items: [{ key: 'guide', title: '收货挂图',
    path: 'guide.md', stage: 'formal', register: true, references: [{ id: 'claim_eb128569-8afa-4d77-8fea-d6f47126a08f', page: 6 }] }] }));
  const { receipt } = cli(root, 'artifact', 'plan', 'handoff').items[0];
  const close = (id = 'warehouse') => cli(root, 'flow', 'close', id, '--artifacts');
  flow(root, 'start', plan);
  const originalInput = readFileSync(input('flow-warehouse.json'), 'utf8');

  assert.deepEqual(close().notifications, []);
  writeFileSync(join(root, 'agreement.md'), agreement.replace('最多超收 5%', '最多超收 10%'));
  const impact = cli(root, 'impact', '--artifacts').reminders;
  assert.equal(impact.length, 1);
  assert.deepEqual(flow(root, 'status').notices, []);
  assert.deepEqual(flow(root, 'close').notifications, []);
  const resumed = close();
  assert.deepEqual(resumed.items, plan.items);
  assert.equal(resumed.remaining, 2);
  assert.equal(resumed.notifications.length, 1);
  assert.equal(resumed.notifications[0].object, receipt.id);
  assert.equal(resumed.notifications[0].version, impact[0].version);
  assert.match(resumed.notifications[0].summary, /收货挂图.*第 6 页.*复核/);
  assert.deepEqual(close().notifications, []);
  flow(root, 'start', plan, 'later-session');
  writeFileSync(join(root, 'unrelated.md'), '独立项目说明');
  assert.deepEqual(close('later-session').notifications, []);

  writeFileSync(join(root, 'agreement.md'), agreement.replace('最多超收 5%', '最多超收 11%'));
  const newNotice = close().notifications;
  assert.equal(newNotice.length, 1);
  assert.notEqual(newNotice[0].version, resumed.notifications[0].version);
  writeFileSync(join(root, 'agreement.md'), agreement);
  assert.deepEqual(close().notifications, []);
  assert.deepEqual(cli(root, 'artifact', 'list').artifacts, [receipt]);
  assert.equal(readFileSync(join(root, 'guide.md'), 'utf8'), guide);
  assert.equal(readFileSync(input('flow-warehouse.json'), 'utf8'), originalInput);
});
