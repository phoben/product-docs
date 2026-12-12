import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };
import inbound from '../fixtures/ow-04/inbound.json' with { type: 'json' };

const execute = promisify(execFile);
const entry = resolve(process.env.OW30_ENTRY ?? 'src/index.ts');
const receiptFixture = resolve('fixtures/ow-30/receive.mjs');
const agreement = await readFile('fixtures/ow-03/agreement.md', 'utf8');
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const [action, evidence, rule] = warehouse.records;
const { id: ruleId } = rule;
const pin = ({ id, revision }: { id: string; revision: number }) => ({ id, revision });
const interval = { from: '2026-12-01T00:00:00Z', to: null };

async function project(t: TestContext, now?: string) {
  const root = await mkdtemp(join(tmpdir(), 'ow30 规则复核 '));
  const cleanups: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await mkdir(join(root, '.product-docs/inputs/artifacts'), { recursive: true });
  const file = (path: string, value: string) => writeFile(join(root, path), value);
  await file('agreement.md', agreement);
  const nodeOptions = [];
  if (now) {
    const clock = '.product-docs/clock.mjs';
    await file(clock, `import { mock } from 'node:test';
mock.timers.enable({ apis: ['Date'], now: new Date(${JSON.stringify(now)}) });`);
    nodeOptions.push('--import', pathToFileURL(join(root, clock)).href);
  }
  const cli = async (...args: string[]) => {
    try { return JSON.parse((await execute(process.execPath, [...nodeOptions, entry, ...args, '--json'], { cwd: root, timeout: 20000 })).stdout); }
    catch (error) {
      const result = error as { code?: number; stdout?: string };
      if (result.code === 1 && result.stdout) {
        const reply = JSON.parse(result.stdout);
        if (reply.status === 'blocked') return reply;
      }
      throw error;
    }
  };
  const submit = async (data: object) => {
    await file('.product-docs/inputs/knowledge.json', JSON.stringify(data));
    return cli('knowledge', 'submit');
  };
  return { root, cli, file, submit, cleanups };
}

test('规则变化沿已登记关系找到角色、流程、库存断言和相关作品，未涉及字节保持一致', async t => {
  const { root, cli, file, submit } = await project(t, '2026-12-12T11:30:00Z');
  const source = await cli('run', 'create');
  const role = inbound.records.find(record => record.kind === 'role')!;
  const workflow = inbound.records.find(record => record.kind === 'workflow')!;
  const assertion = { ...rule, id: 'claim_00000000-0000-4000-8000-000000000030', key: 'stock-assertion',
    subject: inbound.records[0].id, name: '入库后库存断言' };
  const independent = { ...rule, id: 'claim_00000000-0000-4000-8000-000000000031', key: 'independent-stock',
    subject: inbound.records[0].id, name: 'B 仓独立库存核对', conditions: { ...rule.conditions, warehouse: 'B' },
    evidence_ids: ['evidence_00000000-0000-4000-8000-000000000031'] };
  const stockBasis = '# B 仓独立库存核对\n';
  await file('stock.md', stockBasis);
  const stockEvidence = { ...evidence, id: independent.evidence_ids[0], name: 'B 仓库存依据',
    path: 'stock.md', locator: 'B 仓独立库存核对', sha256: hash(stockBasis), supports: [independent.id] };
  const domains = structuredClone(warehouse.domains);
  domains[0].predicates[0].qualifiers.warehouse.push('B');
  const input = (amount: string, revision: number, base_digest: string | null, submission_id: string, sourceVersion: string) => {
    const current = { ...rule, revision, value: { ...rule.value, amount } };
    const localEvidence = { ...evidence, revision, source_id: source.source.source_id, source_version: sourceVersion,
      sha256: hash(agreement.replace('5%', amount + '%')), supports: [ruleId, assertion.id] };
    return { ...warehouse, domains, base_digest, submission_id,
      inventory: [...warehouse.inventory, ...[assertion, independent].map(({ id, key, kind }) => ({ id, key, kind }))],
      records: [action, localEvidence, stockEvidence, current, ...inbound.records, assertion, independent],
      scopes: [{ id: 'stock', inventory_revision: '独立盘点-v1', sources: source.task.source_versions,
        completeness: 'complete', pending: [] }],
      dependencies: [[role, current], [workflow, current], [assertion, workflow]].map(([owner, target]) =>
        ({ owner: pin(owner), target: pin(target), kind: 'direct', valid_time: interval, reason: '固定收货培训依赖' })),
      ...(revision === 1 ? { documents: [{ id: 'independent', draft_path: null, proposed: '# B 仓库存\n' }] } : {}),
    };
  };
  const initial = await submit(input('5', 1, null, 'five', source.source.snapshot_id));
  assert.equal(initial.status, 'prepared', JSON.stringify(initial));
  const first = await cli('knowledge', 'publish', 'five');
  const files = {
    'guide.txt': '收货指南', 'course.txt': '第 2 页是 B 仓。第 6 页是入库后库存断言。',
    'unregistered.txt': '入库后库存断言', 'independent.txt': 'B 仓库存核对',
  };
  for (const [path, content] of Object.entries(files)) await file(path, content);
  const artifact = (key: string, references: object[]) => ({ key, title: key, path: key + '.txt',
    stage: 'formal', register: true, references });
  await file('.product-docs/inputs/artifacts/links.json', JSON.stringify({ items: [
    artifact('guide', [{ id: ruleId }]), artifact('course', [{ id: independent.id, page: 2 }, { id: assertion.id, page: 6 }]),
    artifact('independent', [{ id: independent.id }]),
  ] }));
  const registered = await cli('artifact', 'plan', 'links');
  assert.equal(registered.items.length, 3);
  await file('pending.txt', '尚待同意的库存断言');
  await file('.product-docs/inputs/artifacts/pending.json', JSON.stringify({ items: [
    { ...artifact('pending', [{ id: assertion.id, page: 6 }]), register: false },
  ] }));
  assert.deepEqual((await cli('artifact', 'plan', 'pending')).question.items, ['pending']);
  const before = await cli('knowledge', 'read');
  const baseline = await cli('run', 'create');
  assert.deepEqual((await cli('impact', '--artifacts')).reminders, []);
  const expectedReminders = [['course.txt', [6]], ['guide.txt', [null]]];
  const summarize = (items: any[]) => items.map(item => [item.path, item.causes.map((cause: any) => cause.page ?? null)]).sort();
  await file('agreement.md', agreement.replace('5%', '10%'));
  assert.deepEqual(summarize((await cli('impact', '--artifacts')).reminders), expectedReminders);

  const captured = await cli('run', 'create');
  const changed = await submit(input('10', 2, first.digest, 'ten', captured.source.snapshot_id));
  assert.equal(changed.status, 'prepared', JSON.stringify(changed));
  const independentlyExpected = [ruleId, role.id, workflow.id, assertion.id,
    'authorization_affbd421-60cc-4cf0-91c9-000000000003', 'operation_event_affbd421-60cc-4cf0-91c9-000000000004'].sort();
  function verifyGraph(causes: any[]) {
    const paths = causes.filter(cause => cause.changed === ruleId).flatMap(cause => cause.affected);
    assert.deepEqual([...new Set(paths.map(item => item.id))].sort(), independentlyExpected);
    assert.deepEqual(paths.find(item => item.id === assertion.id)?.path, [ruleId, workflow.id, assertion.id]);
  }
  verifyGraph(changed.diff.impact.causes);
  const second = await cli('knowledge', 'publish', 'ten');
  assert.equal(second.revision, 2);
  const report = (await cli('locate', ruleId, '--impact-from', baseline.run_id)).impact;
  verifyGraph(report.semantic);
  const artifacts = (await cli('impact', '--artifacts')).reminders;
  assert.deepEqual(summarize(artifacts), expectedReminders);
  assert.deepEqual(summarize(report.artifact_reminders), expectedReminders);
  assert.ok(artifacts.find((item: any) => item.path === 'course.txt').causes[0].impact
    .some((cause: any) => JSON.stringify(cause.path) === JSON.stringify([ruleId, workflow.id, assertion.id])));
  assert.equal((await cli('artifact', 'decide', 'pending', 'approve', 'pending')).items[0].status, 'stale');
  assert.deepEqual((await cli('knowledge', 'read')).documents, before.documents);
  for (const [path, content] of Object.entries(files)) assert.equal(hash(await readFile(join(root, path))), hash(content));

  for (const [version, limit, accepted, stock] of [
    [1, '105', [true, false, false, false], [105, 60, 60, 60]],
    [2, '110', [true, true, true, false], [105, 106, 110, 60]],
  ] as const) {
    for (const [index, count] of [105, 106, 110, 111].entries()) {
      const scenario = { conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage' },
        ordered: '100', received: '60', incoming: String(count - 60), unit: 'piece' };
      const result = await cli('rules', ruleId, '--revision', String(version), '--receipt', JSON.stringify(scenario));
      const { status, counted, limit: cap, verification } = result.results[0].decision;
      assert.deepEqual([status, counted, cap, verification], [accepted[index] ? 'allowed' : 'rejected', String(count), limit, 'unverified']);
      const observed = JSON.parse((await execute(process.execPath, [receiptFixture, version === 1 ? '5' : '10', String(count)])).stdout);
      assert.deepEqual(observed, { accepted: accepted[index], stock: stock[index] });
    }
  }
});

test('处理期间再次保存，旧序号提交受阻，复查后重试仍保留新待办', { timeout: 40000 }, async t => {
  const { root, cli, file, submit, cleanups } = await project(t);
  const run = await cli('run', 'create');
  const scope = { id: 'stock', inventory_revision: '固定盘点-v1', sources: run.task.source_versions };
  const initial = { ...warehouse, submission_id: 'initial', dependencies: [],
    scopes: [{ ...scope, completeness: 'partial', pending: ['原待办'] }] };
  assert.equal((await submit(initial)).status, 'prepared');
  const first = await cli('knowledge', 'publish', 'initial');
  const baseline = await cli('run', 'create');
  const watcher = spawn(process.execPath, [entry, 'watch', '--json'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  const stopped = once(watcher, 'close');
  const lines = createInterface({ input: watcher.stdout });
  const stopWatcher = async () => {
    if (!watcher.stdin.writableEnded) watcher.stdin.end();
    await stopped;
    lines.close();
  };
  cleanups.push(stopWatcher);
  const events = lines[Symbol.asyncIterator]();
  const ready = await events.next();
  assert.equal(JSON.parse(ready.value).status, 'listening');
  const changed = async (previous: number) => {
    const until = Date.now() + 6000;
    for (;;) {
      const status = await cli('watch', 'status');
      if (status.sequence > previous && status.sequence === status.merged_sequence) return status;
      assert.ok(Date.now() < until, JSON.stringify(status));
      await delay(25);
    }
  };
  const complete = { ...initial, base_digest: first.digest, scopes: [{ ...scope, completeness: 'complete', pending: [] }] };
  const original = await submit({ ...complete, submission_id: 'old-review' });
  assert.equal(original.status, 'prepared');
  await file('new-exception.md', '新增的独立例外，须由业务方确认');
  await changed(original.source_sequence);
  // 让监听正常落盘全部通知，随后用同一份定位收据固定待办和序号。
  await stopWatcher();
  const located = await cli('locate', ruleId, '--impact-from', baseline.run_id);
  const { impact: fresh, source_check: sourceCheck } = located;
  assert.deepEqual(fresh.investigation_todos.map((item: any) => item.path), ['new-exception.md']);
  const todo = fresh.investigation_todos[0];
  assert.equal(todo.status, 'pending');
  const stale = await cli('knowledge', 'publish', 'old-review');
  assert.equal(stale.status, 'blocked');
  assert.equal(stale.diagnostics[0].code, 'SOURCE_SEQUENCE_CHANGED');
  assert.equal((await cli('knowledge', 'read')).digest, first.digest);
  assert.equal((await submit({ ...complete, submission_id: 'old-at-submit', source_sequence: original.source_sequence })).diagnostics[0].code,
    'SOURCE_SEQUENCE_CHANGED');
  assert.equal((await cli('knowledge', 'recover', 'old-review', 'discard')).status, 'discarded');
  const revised = { ...complete, submission_id: 'fresh-review', source_sequence: sourceCheck.sequence,
    scopes: [{ ...scope, completeness: 'partial', pending: [todo.id] }] };
  const prepared = await submit(revised);
  assert.equal(prepared.status, 'prepared', JSON.stringify(prepared));
  const published = await cli('knowledge', 'recover', 'fresh-review', 'resume');
  assert.equal(published.status, 'completed', JSON.stringify(published));
  assert.deepEqual(await cli('knowledge', 'recover', 'fresh-review', 'resume'), published);
  assert.deepEqual((await cli('knowledge', 'read')).scopes[0].pending, [todo.id]);
  assert.equal(JSON.parse(await readFile(join(root, todo.location), 'utf8')).status, 'pending');
});
