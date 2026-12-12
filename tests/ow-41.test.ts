import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const installed = process.env.OW41_INSTALLED === '1';
const sdkEntry = installed ? 'product-docs-workspace/sdk' : new URL('../src/sdk.ts', import.meta.url).href;
const cliEntry = fileURLToPath(installed
  ? new URL('./index.js', import.meta.resolve(sdkEntry))
  : new URL('../src/index.ts', import.meta.url));
const time = { valid_at: '2026-12-10T00:00:00Z', known_at: '2026-12-06T00:00:00Z' };
const request = { text: 'wms:max_overage', time, receipt: {
  conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage' },
  ordered: '100', received: '0', incoming: '106', unit: 'piece',
} };

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cliEntry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

function save(root: string, input: unknown) {
  writeFileSync(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(input));
  return cli(root, 'knowledge', 'save');
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'SDK 项目 '));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  copyFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url), join(root, 'agreement.md'));
  const published = save(root, warehouse);
  cli(root, 'knowledge', 'rebuild-index');
  return { root, published };
}

function authorization() {
  const records = warehouse.records.map(({ id, revision }) => ({ id, revision }));
  return { subject: '仓储样例调用方', permissionVersion: '1', records, cursorKey: new Uint8Array(32).fill(41) };
}

test('嵌入查询和 CLI 对同一历史时点得出相同的业务判断和引用', async t => {
  const { root } = project(t);
  const { openQuery } = await import(sdkEntry);
  const client = await openQuery({ root, authorization: authorization() });
  t.after(() => client.close());
  const result = await client.query(request);
  const local = cli(root, 'rules', request.text, '--valid-at', time.valid_at,
    '--known-at', time.known_at, '--receipt', JSON.stringify(request.receipt));
  assert.equal(result.status, 'completed');
  assert.equal(result.revision, local.revision);
  assert.deepEqual(result.time, local.time);
  const [hit] = result.results;
  assert.deepEqual(hit.decision, local.results[0].decision);
  assert.equal(hit.decision.status, 'rejected');
  assert.equal(hit.decision.limit, '105');
  assert.deepEqual(hit.record.value, local.results[0].record.value);
  assert.deepEqual(JSON.parse(JSON.stringify(hit.basis)), local.results[0].basis);
  assert.equal(hit.basis[0].path, 'agreement.md');
  assert.equal(hit.basis[0].source_version, '2');
});

test('授权与角色限制可见规则和引用，调用请求无法改写项目范围', async t => {
  const { root } = project(t);
  const other = project(t);
  const { openQuery } = await import(sdkEntry);
  const auth = authorization();
  const client = await openQuery({ root, authorization: {
    ...auth, records: [auth.records[2]], roles: { shopper: [auth.records[2]] },
  } });
  t.after(() => client.close());
  const live = { text: auth.records[2].id, receipt: request.receipt };
  const visible = await client.query({ ...live, role: 'shopper' });
  assert.equal(visible.total, 1);
  assert.deepEqual(visible.results[0].basis, []);
  assert.equal(visible.results[0].decision.status, 'unknown');
  for (const role of ['unknown', '__proto__']) {
    assert.equal((await client.query({ ...live, role })).total, 0);
  }
  assert.equal((await client.query({ ...live, purpose: 'delivery' })).total, 0);
  const rejected = await client.query({ ...request, root: other.root, authorization: auth });
  assert.equal(rejected.code, 'INVALID_QUERY_REQUEST');
  assert.doesNotMatch(JSON.stringify(rejected), /agreement\.md|SDK 项目/);
  assert.equal((await client.query({ ...live, time: null })).code, 'INVALID_QUERY_REQUEST');
  await assert.rejects(openQuery({ root, authorization: undefined }), { code: 'INVALID_QUERY_AUTHORIZATION' });
});

test('关闭等待查询完成并拒绝后续调用，重新打开可读同一索引', async t => {
  const { root } = project(t);
  const { openQuery } = await import(sdkEntry);
  const options = { root, authorization: authorization() };
  const client = await openQuery(options);
  const inFlight = client.query(request);
  const closed = client.close();
  assert.equal((await client.query(request)).code, 'QUERY_CLOSED');
  const first = await inFlight;
  assert.equal(first.status, 'completed');
  assert.equal(first.index.status, 'ready');
  await Promise.all([closed, client.close()]);
  const index = join(root, '.product-docs/cache/knowledge.sqlite');
  renameSync(index, index + '.moved');
  renameSync(index + '.moved', index);
  const reopened = await openQuery(options);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.query(request), first);
});

test('续页绑定授权、项目目录和已采纳修订，旧游标失效后可重新查询', async t => {
  const { root, published } = project(t);
  const other = project(t);
  const { openQuery } = await import(sdkEntry);
  const auth = authorization();
  const client = await openQuery({ root, authorization: auth });
  const otherClient = await openQuery({ root: other.root, authorization: auth });
  const changedAuth = await openQuery({ root, authorization: { ...auth, permissionVersion: '2' } });
  t.after(() => Promise.all([client.close(), otherClient.close(), changedAuth.close()]));

  const overview = await client.query({ overview: true, maxTokens: 140 });
  assert.ok(overview.results.length > 0 && overview.results.length < overview.total);
  const more = await client.query({ overview: true, maxTokens: 10000, cursor: overview.next_cursor });
  assert.equal(overview.results.length + more.results.length, overview.total);
  const complete = await client.query({ overview: true, maxTokens: 10000 });
  assert.deepEqual([...overview.results, ...more.results], complete.results);

  const page = await client.query({ ...request, maxTokens: 160 });
  assert.equal(page.truncation_reason, 'budget_too_small');
  assert.equal(page.total, 1);
  assert.ok(page.next_cursor);
  const resume = { ...request, cursor: page.next_cursor, maxTokens: 10000 };
  assert.equal((await client.query(resume)).results[0].decision.status, 'rejected');
  assert.equal((await otherClient.query(resume)).code, 'CURSOR_INVALID');
  assert.equal((await changedAuth.query(resume)).code, 'CURSOR_INVALID');
  assert.equal((await client.query({ ...request, maxTokens: 0 })).code, 'INVALID_QUERY_BUDGET');
  assert.equal((await client.query({ ...request, cursor: 'broken' })).code, 'CURSOR_INVALID');
  assert.equal((await client.query({ ...request, time: { ...time, valid_at: 'invalid' } })).diagnostics[0].code, 'INVALID_TIME');

  const draft = structuredClone(warehouse);
  draft.records[2].name = '复核后的累计超收上限';
  draft.records[2].revision = 2;
  assert.equal(save(root, { ...draft, base_digest: published.digest }).revision, 2);
  assert.equal((await client.query(resume)).code, 'CURSOR_INVALID');
  const newPage = await client.query({ ...request, maxTokens: 10000 });
  assert.equal(newPage.revision, 2);
  assert.equal(newPage.total, 0);
  assert.equal((await client.query({ text: draft.records[2].id, revision: 1 })).results[0].record.revision, 1);
  assert.equal((await client.query({ text: draft.records[2].id })).total, 0);
  const newClient = await openQuery({ root, authorization: {
    ...auth, permissionVersion: '3', records: draft.records.map(({ id, revision }) => ({ id, revision })),
  } });
  t.after(() => newClient.close());
  assert.equal((await newClient.query({ text: draft.records[2].id })).results[0].record.name, draft.records[2].name);
});

test('已打开的项目目录被替换后停止查询，显式重开才接受新目录', async t => {
  const { root } = project(t);
  const replacement = project(t);
  const { openQuery } = await import(sdkEntry);
  const options = { root, authorization: authorization() };
  const client = await openQuery(options);
  t.after(() => client.close());
  const moved = root + '.moved';
  renameSync(root, moved);
  t.after(() => rmSync(moved, { force: true, recursive: true }));
  renameSync(replacement.root, root);
  const changed = await client.query(request);
  assert.equal(changed.code, 'QUERY_SCOPE_CHANGED');
  assert.doesNotMatch(JSON.stringify(changed), /SDK 项目/);
  const reopened = await openQuery(options);
  t.after(() => reopened.close());
  assert.equal((await reopened.query(request)).total, 1);
});

test('索引损坏时直接读已采纳知识，资料暂时不可用后可以重试', async t => {
  const { root } = project(t);
  const { openQuery } = await import(sdkEntry);
  const auth = authorization();
  const client = await openQuery({ root, authorization: auth });
  t.after(() => client.close());
  // 已打开的客户端持有授权快照，宿主必须重新核发授权才会改变当前访问范围。
  auth.records.splice(0);
  auth.cursorKey.fill(0);
  const index = join(root, '.product-docs/cache/knowledge.sqlite');
  writeFileSync(index, '损坏索引');
  const degraded = await client.query({ ...request, maxTokens: 10000 });
  assert.equal(degraded.index.status, 'degraded');
  assert.equal(degraded.results[0].decision.limit, '105');
  assert.equal(readFileSync(index, 'utf8'), '损坏索引');

  const asset = join(root, 'docs/knowledge');
  renameSync(asset, asset + '.moved');
  const failed = await client.query(request);
  assert.equal(failed.code, 'QUERY_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(failed), /docs\/knowledge|SDK 项目/);
  renameSync(asset + '.moved', asset);
  cli(root, 'knowledge', 'rebuild-index');
  assert.equal((await client.query(request)).index.status, 'ready');
});
