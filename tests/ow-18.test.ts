import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fixture from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const entry = process.env.OW18_ENTRY ? resolve(process.env.OW18_ENTRY) :
  fileURLToPath(new URL('../src/index.ts', import.meta.url));
const queryModule = new URL('./core/query/index.js', pathToFileURL(entry));
const { queryKnowledge } = await import(process.env.OW18_ENTRY ? queryModule.href : '../src/core/query/index.ts');
const [action, agreement, rule] = fixture.records;
const restricted = {
  ...agreement, id: 'evidence_00000000-0000-4000-8000-000000000008',
  name: '隔离样例专属词', source_id: 'hidden-source', path: 'internal.md', locator: '内部复核记录', supports: [],
  refutes: [rule.id], perspective: 'observed',
};
const time = { valid_at: '2026-12-10T12:00:00+08:00', known_at: '2026-12-10T12:00:00+08:00' };
const query = { text: rule.name, locate: true };

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

function project(t: TestContext, extra: Record<string, unknown>[] = [], internal = restricted) {
  const root = mkdtempSync(join(tmpdir(), 'OW-18 查询-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  const material = new URL('../fixtures/ow-03/agreement.md', import.meta.url);
  copyFileSync(material, join(root, 'agreement.md'));
  copyFileSync(material, join(root, 'internal.md'));
  const newClaims = extra.filter(item => item.kind === 'claim').map(({ id, key }) => ({ id, key, kind: 'claim' }));
  const input = { ...fixture, inventory: [...fixture.inventory, ...newClaims], records: [
    action, agreement, internal, { ...rule, evidence_ids: [agreement.id, ...(internal.refutes.includes(rule.id) ? [internal.id] : [])] }, ...extra,
  ] };
  function save(candidate: unknown) {
    writeFileSync(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(candidate));
    return cli(root, 'knowledge', 'save');
  }
  const first = save(input);
  const grants = [action, agreement, rule].map(({ id, revision }) => ({ id, revision }));
  const host = { permissionVersion: 'reader-policy-1', subject: 'sample-user', cursorKey: Buffer.alloc(32, 1),
    records: grants, delivery: [action, rule].map(({ id, revision }) => ({ id, revision })),
    roles: { supervisor: [...grants, restricted] } };
  return { root, host, input, first, save };
}

test('可信权限先于搜词、定位、总数与历史查询，换角色或用途无法扩大权限', async t => {
  const { root, host } = project(t);
  cli(root, 'knowledge', 'rebuild-index');
  const present = await queryKnowledge(root, { ...query, purpose: 'development', role: 'supervisor' }, host);
  assert.equal(present.total, 1);
  assert.equal(present.results[0].record.id, rule.id);
  assert.deepEqual(present.results[0].record.evidence_ids, [agreement.id]);
  assert.deepEqual(present.results[0].sources.map((item: { id: string }) => item.id), [agreement.id]);
  const historical = await queryKnowledge(root, { ...query, time }, host);
  assert.equal(historical.answer, 'known');
  assert.deepEqual(historical.results[0].evidence_trace.roots.map((item: { id: string }) => item.id), [agreement.id]);
  const delivery = await queryKnowledge(root, { ...query, purpose: 'delivery', role: 'supervisor' }, host);
  assert.equal(delivery.results[0].record.value.amount, '5');
  assert.deepEqual(delivery.results[0].sources, []);
  const overview = await queryKnowledge(root, { overview: true }, host);
  assert.deepEqual(overview.counts, { action: 1, claim: 1, evidence: 1 });
  const denied = await queryKnowledge(root, { text: restricted.name, role: 'supervisor' }, host);
  const absent = await queryKnowledge(root, { text: '不存在的词', role: 'supervisor' }, host);
  assert.deepEqual(denied, absent);
  const oldDenied = await queryKnowledge(root, { text: restricted.id, time }, host);
  assert.deepEqual(oldDenied, await queryKnowledge(root, { text: '不存在的词', time }, host));
  for (const result of [present, historical, delivery, overview, denied, oldDenied]) {
    const output = JSON.stringify(result);
    for (const marker of [restricted.id, restricted.name, restricted.path, restricted.source_id, restricted.locator]) {
      assert.ok(!output.includes(marker), marker);
    }
  }
});

test('历史查询采用可见依据，稍后采集的受限材料不会把已有可见答案改成未知', async t => {
  const { root, host } = project(t, [], { ...restricted, collected_at: '2026-12-12T12:00:00+08:00' });
  const historical = await queryKnowledge(root, { ...query, time }, host);
  assert.equal(historical.answer, 'known');
  assert.deepEqual(historical.results[0].basis.map((item: { id: string }) => item.id), [agreement.id]);
  assert.deepEqual(historical.results[0].evidence_trace.roots.map((item: { id: string }) => item.id), [agreement.id]);
});

test('开发者看到互相冲突的可见约定和实现，读者只看到已批准的业务内容', async t => {
  const implementation = { ...rule, id: 'claim_00000000-0000-4000-8000-000000000018',
    name: '代码允许超收 10%', key: 'warehouse-A-overage-implementation', perspective: 'implemented',
    value: { ...rule.value, amount: '10' }, evidence_ids: [restricted.id] };
  const { root, host } = project(t, [implementation],
    { ...restricted, supports: [implementation.id], refutes: [], perspective: 'implemented' });
  const owner = { ...host, records: [...host.records, implementation, restricted] };
  const development = await queryKnowledge(root, { text: rule.name }, owner);
  assert.equal(development.results[0].conflict, true);
  const [counterpart] = development.results[0].conflicting_claims;
  assert.equal(counterpart.id, implementation.id);
  assert.equal(counterpart.value.amount, '10');
  assert.equal(counterpart.basis[0].path, restricted.path);
  const reader = await queryKnowledge(root, { text: rule.name, purpose: 'delivery' }, owner);
  assert.equal(reader.results[0].conflict, false);
  assert.ok(!JSON.stringify(reader).includes(implementation.id));
});

test('摘要交还适用条件、时效、反例和依据，且预算不足时可以从原位置续查', async t => {
  const { root, host } = project(t, [{
    schema_version: '2.0', kind: 'feature', id: 'feature_00000000-0000-4000-8000-000000000018',
    name: rule.name, domain: 'wms', lifecycle: 'active', revision: 1, description: '用于制造长正文的样例文字。'.repeat(1000),
  }]);
  const development = { ...host, records: [...host.records, restricted,
    { id: 'feature_00000000-0000-4000-8000-000000000018', revision: 1 }] };
  const full = await queryKnowledge(root, query, development);
  const page = await queryKnowledge(root, { ...query, maxTokens: 870 }, development);
  assert.equal(page.truncated, true);
  assert.equal(page.total, 2);
  assert.equal(page.budget.method, 'utf8_bytes_div_3');
  assert.ok(page.budget.estimated_tokens <= 870);
  const hit = page.results.find((item: { record: { id: string } }) => item.record.id === rule.id);
  assert.deepEqual(hit.record.conditions, rule.conditions);
  assert.deepEqual(hit.record.valid_time, rule.valid_time);
  assert.equal(hit.conflict, true);
  assert.deepEqual(hit.basis.map((item: { relation: string; path: string }) => [item.relation, item.path]),
    [['supports', 'agreement.md'], ['refutes', 'internal.md']]);
  const tiny = await queryKnowledge(root, { ...query, maxTokens: 220 }, development);
  assert.deepEqual(tiny.results, []);
  assert.equal(tiny.truncation_reason, 'budget_too_small');
  const resumed = await queryKnowledge(root, { ...query, maxTokens: 20000, cursor: tiny.next_cursor }, development);
  assert.deepEqual(resumed.results, full.results);
});

test('续查顺序稳定，索引恢复保持游标可续用，工作树、修订、权限、来源和时间变化使游标失效', async t => {
  const { root, host, input, first, save } = project(t);
  function git(...args: string[]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  git('init', '-q', '-b', 'original');
  git('-c', 'user.name=OW-18', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '固定样例工作树', '--allow-empty');
  const pinned = { ...host, now: () => new Date('2026-12-15T00:00:00+08:00'), sourceVersions: { warehouse: 'a' } };
  const request = { maxTokens: 180 };
  cli(root, 'knowledge', 'rebuild-index');
  const firstPage = await queryKnowledge(root, request, pinned);
  assert.ok(firstPage.next_cursor);
  assert.deepEqual(firstPage, await queryKnowledge(root, request, { ...pinned, records: [...host.records].reverse() }));
  const resume = { cursor: firstPage.next_cursor, maxTokens: 9000 };
  const baseline = await queryKnowledge(root, resume, pinned);
  assert.deepEqual(baseline.results.map((hit: { record: { id: string } }) => hit.record.id), [action.id, rule.id, agreement.id]);
  const cache = join(root, '.product-docs/cache/knowledge.sqlite');
  rmSync(cache);
  const degraded = await queryKnowledge(root, resume, pinned);
  assert.equal(degraded.index.status, 'degraded');
  assert.deepEqual(degraded.results, baseline.results);
  cli(root, 'knowledge', 'rebuild-index');
  assert.deepEqual(await queryKnowledge(root, resume, pinned), baseline);
  const other = mkdtempSync(join(tmpdir(), 'OW-18 另一工作树-'));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  cpSync(root, other, { recursive: true });
  const invalid = async (target: string, candidate: typeof resume, context: typeof pinned) =>
    assert.equal((await queryKnowledge(target, candidate, context)).code, 'CURSOR_INVALID');
  await invalid(other, resume, pinned);
  git('switch', '-qc', 'another-checkout');
  await invalid(root, resume, pinned);
  git('switch', '-q', 'original');
  await invalid(root, resume, { ...pinned, permissionVersion: 'reader-policy-2' });
  await invalid(root, { ...resume, cursor: resume.cursor.replace(/.$/, (char: string) => char === 'a' ? 'b' : 'a') }, pinned);
  await invalid(root, resume, { ...pinned, records: pinned.records.filter(record => record.id !== agreement.id) });
  await invalid(root, resume, { ...pinned, subject: 'other-user' });
  await invalid(root, resume, { ...pinned, sourceVersions: { warehouse: 'b' } });
  await invalid(root, resume, { ...pinned, checkProfile: 'development@2' });
  await invalid(root, resume, { ...pinned, now: () => new Date('2027-01-01T00:00:00+08:00') });
  const historical = await queryKnowledge(root, { ...query, time, maxTokens: 180 }, pinned);
  assert.ok(historical.next_cursor);
  const adjusted = { ...query, time: { ...time, known_at: '2026-12-11T12:00:00+08:00' },
    cursor: historical.next_cursor, maxTokens: 9000 };
  await invalid(root, adjusted, pinned);
  save({ ...input, base_digest: first.digest, records: input.records.map(item => item.id === restricted.id ?
    { ...item, revision: 2, name: '内部记录变更' } : item) });
  await invalid(root, resume, pinned);
});

test('CLI 支持续查和用途选择，读者请求不能用角色参数取得本地维护权限', t => {
  const { root } = project(t);
  const first = cli(root, 'locate', rule.name, '--purpose', 'development', '--max-tokens', '160');
  assert.equal(first.truncated, true);
  const continued = cli(root, 'locate', rule.name, '--purpose', 'development', '--cursor', first.next_cursor, '--max-tokens', '8000');
  assert.equal(continued.results[0].record.id, rule.id);
  assert.equal(continued.results[0].conflict, true);
  const reader = cli(root, 'locate', rule.name, '--purpose', 'delivery', '--role', 'owner');
  assert.equal(reader.total, 0);
  assert.deepEqual(reader.results, []);
});
