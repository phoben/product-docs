import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const rule = warehouse.records[2];
const request = { text: rule.id, locate: true, revision: 1 };

function cli(root: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout);
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'OW40 查询-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  copyFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url), join(root, 'agreement.md'));
  writeFileSync(join(root, '.product-docs', 'inputs', 'knowledge.json'), JSON.stringify(warehouse));
  const saved = cli(root, 'knowledge', 'save');
  cli(root, 'knowledge', 'rebuild-index');
  return { root, saved };
}

async function connect(t: TestContext, root: string, policy?: object) {
  const child = spawn(process.execPath, [entry, 'mcp', '--project', root, ...(policy ? [] : ['--local-owner'])],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ONTOWICK_MCP_POLICY: policy && JSON.stringify(policy) } });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const send = (method: string, params?: unknown, id?: number) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const receive = async () => {
    const line = await lines.next();
    assert.ok(!line.done, 'MCP 未返回消息：' + stderr);
    return JSON.parse(line.value);
  };
  send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: '测试', version: '1' } }, 1);
  const init = await receive();
  assert.equal(init.result?.protocolVersion, '2025-11-25');
  send('notifications/initialized');
  const call = (args: object, id: number) => send('tools/call', { name: 'ontowick_query', arguments: args }, id);
  const end = async () => { child.stdin.end(); assert.deepEqual(await closed, [0, null]); };
  return { send, receive, call, end };
}

test('已采纳结论、出处和固定修订通过 MCP 重复查询与 CLI 一致，断开后 CLI 可继续', { timeout: 25000 }, async t => {
  const { root } = project(t);
  const expected = cli(root, 'locate', rule.id, '--revision', '1');
  const session = await connect(t, root);
  session.send('tools/list', {}, 2);
  assert.equal((await session.receive()).result.tools[0].name, 'ontowick_query');
  for (const id of [3, 4]) {
    session.call(request, id);
    assert.deepEqual((await session.receive()).result.structuredContent, expected);
  }
  const receipt = { ordered: '100', incoming: '105', unit: 'piece',
    conditions: { warehouse: { mode: 'not_applicable' } } };
  session.call({ text: rule.id, kind: 'claim', revision: 1, receipt }, 5);
  const cliReceipt = cli(root, 'rules', rule.id, '--revision', '1', '--receipt', JSON.stringify(receipt));
  assert.deepEqual((await session.receive()).result.structuredContent, cliReceipt);
  await session.end();
  assert.equal(cli(root, 'locate', rule.id, '--revision', '1').results[0].sources[0].path, 'agreement.md');
});

test('重连与并发按各次请求限定角色，拒绝跨项目参数、伪造授权及空范围查询', { timeout: 30000 }, async t => {
  const { root, saved } = project(t);
  const draft = '未采纳草稿标记';
  const altered = { ...rule, revision: 2, statement: draft, name: draft };
  writeFileSync(join(root, '.product-docs', 'inputs', 'knowledge.json'), JSON.stringify({
    ...warehouse, base_digest: saved.digest, submission_id: 'pending',
    records: [...warehouse.records.slice(0, 2), altered], dependencies: [],
    scopes: [{ id: 'receiving', inventory_revision: 'v1', completeness: 'complete', pending: [],
      sources: { [warehouse.records[1].source_id!]: warehouse.records[1].source_version } }],
  }));
  assert.equal(cli(root, 'knowledge', 'submit').status, 'prepared');
  const pins = warehouse.records.map(({ id, revision }) => ({ id, revision }));
  const policy = { subject: 'fixture', permissionVersion: '1', records: pins, delivery: pins,
    roles: { reader: pins, empty: [] } };
  const session = await connect(t, root, policy);
  const tasks = [
    { ...request, role: 'reader' },
    { ...request, role: 'empty' },
    { ...request, role: 'unassigned' },
    { ...request, root: '../other-project' },
    { ...request, impactFrom: '../other-project' },
    { ...request, host: { records: [altered] } },
    { text: rule.id, revision: 2 },
    { text: draft, role: 'reader' },
    {},
    { ...request, role: 'reader', maxTokens: 1 },
    { text: ' ' },
  ];
  tasks.forEach((args, i) => session.call(args, i + 10));
  const replies = new Map();
  for (const _ of tasks) {
    const reply = await session.receive();
    replies.set(reply.id, reply.result.structuredContent);
  }
  assert.equal(replies.get(10).results[0].record.revision, 1);
  assert.equal(replies.get(11).total, 0);
  assert.equal(replies.get(12).code, 'QUERY_ACCESS_DENIED');
  for (const id of [13, 14, 15, 18, 20]) assert.equal(replies.get(id).code, 'INVALID_MCP_QUERY');
  assert.equal(replies.get(16).code, 'QUERY_UNAVAILABLE');
  assert.equal(replies.get(17).total, 0);
  const cursor = replies.get(19).next_cursor;
  assert.ok(cursor);
  session.call({ ...request, role: 'empty', cursor }, 21);
  assert.equal((await session.receive()).result.structuredContent.code, 'CURSOR_INVALID');
  await session.end();
  const reconnected = await connect(t, root, policy);
  reconnected.call({ ...request, role: 'reader', cursor }, 2);
  assert.equal((await reconnected.receive()).result.structuredContent.code, 'CURSOR_INVALID');
  reconnected.call({ ...request, role: 'reader' }, 3);
  assert.deepEqual((await reconnected.receive()).result.structuredContent, replies.get(10));
  await reconnected.end();
});
