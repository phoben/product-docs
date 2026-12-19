import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { queryKnowledge, queryLocalKnowledge, queryTaskEvidence, rebuildQueryIndex } from '../src/core/query/index.ts';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };

const rule = knowledge.inventory[0].id;
const symbol = 'allowsReceipt';
const natural = '普通仓超收时有上限吗';
const indexFile = '.product-docs/cache/knowledge.sqlite';
const read = (root: string, text: string) => queryLocalKnowledge(root, { text, kind: 'claim', locate: true, purpose: 'development' });

async function project(t: TestContext, input = knowledge) {
  const root = await mkdtemp(join(tmpdir(), 'KR-25 中文 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(root, 'receipt-rule.ts'));
  await mkdir(join(root, '.product-docs/inputs'), { recursive: true });
  await writeFile(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(input));
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const saved = spawnSync(process.execPath, [entry, 'knowledge', 'save', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(saved.status, 0, saved.stdout + saved.stderr);
  return { root, saved: JSON.parse(saved.stdout) };
}

test('V06 以自然表达查回普通仓超收规则及其原始依据', async t => {
  const { root } = await project(t);
  const answer = await read(root, natural);
  assert.ok('results' in answer && answer.results);
  assert.equal(answer.results[0]?.record.id, rule);
  assert.ok('sources' in answer.results[0] && answer.results[0].sources.some(item => item.path === 'receipt-rule.ts'));
});

test('自然检索可以命中规则结论中的业务词，撤回依据后不能用结论反查', async t => {
  const evidence = knowledge.records.find(record => record.kind === 'evidence')!;
  const { root } = await project(t, { ...knowledge, records: knowledge.records.map(record => record.id === rule
    ? { ...record, name: '签发数量校验', conclusion: '锁定原明细后重算可用量，申请超过可用量时拒绝。' } : record) });
  const text = '原明细申请超过可用量怎么办';
  const result = await read(root, text);
  assert.ok('results' in result && result.results);
  assert.equal(result.results[0]?.record.id, rule);
  assert.ok(result.results[0]?.basis?.some(item => item.id === evidence.id));

  const request = { text, kind: 'claim', locate: true };
  const host = { subject: 'reader', permissionVersion: 'v1', records: knowledge.records,
    cursorKey: Buffer.alloc(32, 6), now: () => new Date('2026-12-13T12:00:00Z') };
  const allowed = await queryKnowledge(root, request, host);
  assert.ok('results' in allowed && allowed.results?.some(hit => hit.record.id === rule));
  const revoked = await queryKnowledge(root, request, { ...host, permissionVersion: 'v2',
    records: host.records.filter(record => record !== evidence) });
  assert.ok('results' in revoked && revoked.results?.length === 0);
});

test('V06 从点号限定源码符号反查规则，精确业务键仍可定位同一依据', async t => {
  const evidence = knowledge.records.find(record => record.kind === 'evidence')!;
  const { root } = await project(t, {
    ...knowledge,
    records: knowledge.records.map(record => record === evidence ? { ...record, locator: 'receipt.' + symbol } : record),
  });
  const bySymbol = await read(root, symbol);
  const byKey = await read(root, knowledge.inventory[0].key);
  assert.ok('results' in bySymbol && bySymbol.results && 'results' in byKey && byKey.results);
  assert.equal(bySymbol.results[0]?.record.id, rule);
  assert.equal(bySymbol.results[0]?.match, 'source');
  assert.equal(byKey.results[0]?.record.id, rule);
  assert.deepEqual(bySymbol.results[0]?.basis, byKey.results[0]?.basis);
});

const feature = (number: number) => ({
  id: 'feature_00000000-0000-4000-8000-' + String(number).padStart(12, '0'),
  kind: 'feature', name: '普通仓入库控制', schema_version: '2.0', lifecycle: 'active', domain: 'wms', revision: 1,
  aliases: [{ name: '仓管红线', confirmed: true }, { name: '拟议代号', confirmed: false }],
  references: [{ relation: 'uses', target: rule }],
});

test('V06/V09 每路取前 30 项前先裁定授权，必要规则不占候选名额', async t => {
  const features = Array.from({ length: 36 }, (_, i) => feature(i + 1));
  const visible = features.at(-1)!;
  const { root, saved } = await project(t, { ...knowledge, records: [...knowledge.records, ...features] });
  const request = { text: '仓管红线', locate: true, purpose: 'development' as const };
  const evidence = knowledge.records.find(record => record.kind === 'evidence')!;
  const host = { subject: 'reader', permissionVersion: 'v1', records: [visible, ...knowledge.records],
    cursorKey: Buffer.alloc(32, 9), now: () => new Date('2026-12-13T12:00:00Z') };
  const complete = await queryLocalKnowledge(root, request);
  assert.ok('results' in complete && complete.results);
  assert.deepEqual(complete.results.map(hit => hit.record.id), features.slice(0, 30).map(item => item.id));
  const restricted = await queryKnowledge(root, request, host);
  assert.ok('results' in restricted && restricted.results);
  assert.deepEqual(restricted.results.map(hit => hit.record.id), [visible.id]);
  const alias = restricted.results[0];
  assert.equal(alias.match, 'alias');
  assert.ok('upstream' in alias && alias.upstream?.some(item => item.id === rule));
  const revoked = await queryKnowledge(root, { text: symbol, kind: 'claim', locate: true },
    { ...host, permissionVersion: 'v2', records: [visible, ...knowledge.records.filter(record => record !== evidence)] });
  assert.ok('results' in revoked && revoked.results);
  assert.deepEqual(revoked.results, []);
  assert.ok(!JSON.stringify(revoked).includes('receipt-rule.ts'));
  const pending = await queryLocalKnowledge(root, { text: '拟议代号' });
  assert.ok('results' in pending && pending.results?.length === 0);
  const required = await queryTaskEvidence(root, request,
    { at: host.now().getTime(), digest: saved.digest, rules: new Set([rule]) });
  assert.ok('results' in required && required.results);
  assert.equal(required.results.find(hit => hit.record.id === rule)?.match, 'required_relation',
    JSON.stringify({ status: required.status, task_health: required.task_health, total: required.total }));
});

test('V06 同时命中名称和别名的对象排在仅命中名称的对象之前', async t => {
  const name = '仓管红线';
  const direct = { ...feature(1), name, aliases: [] };
  const multiple = { ...feature(2), name };
  const { root } = await project(t, { ...knowledge, records: [...knowledge.records, direct, multiple] });
  const answer = await queryLocalKnowledge(root, { text: name });
  assert.ok('results' in answer && answer.results);
  assert.deepEqual(answer.results.map(hit => hit.record.id), [multiple.id, direct.id]);
  assert.equal(answer.ambiguous, true);
});

test('V06 FTS5 不可用时受控扫描找回关键项，索引重建恢复引用与顺序', async t => {
  const { root, saved } = await project(t);
  const locate = () => queryLocalKnowledge(root, { text: natural, locate: true, purpose: 'development' });
  const first = await locate();
  assert.ok('results' in first && first.results);
  assert.equal(first.index.full_text, 'fts5');
  const file = join(root, indexFile);
  const published = join(root, 'docs/knowledge/revisions', String(saved.revision).padStart(16, '0') + '.json');
  const original = await readFile(published);
  await rm(file);
  const loader = 'data:text/javascript,' + encodeURIComponent(`
    import { DatabaseSync } from 'node:sqlite';
    const execute = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      if (sql.includes('USING fts5')) throw new Error('no such module: fts5');
      return execute.call(this, sql);
    };
  `);
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const fallback = spawnSync(process.execPath, ['--import', loader, entry, 'locate', natural, '--purpose', 'development', '--json'],
    { cwd: root, encoding: 'utf8' });
  assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
  const scanned = JSON.parse(fallback.stdout);
  assert.equal(scanned.index.full_text, 'scan');
  assert.deepEqual(scanned.results, first.results);
  const noSQLite = spawnSync(process.execPath, ['--no-experimental-sqlite', entry, 'locate', natural, '--purpose', 'development', '--json'],
    { cwd: root, encoding: 'utf8' });
  assert.equal(noSQLite.status, 0, noSQLite.stdout + noSQLite.stderr);
  const readPublished = JSON.parse(noSQLite.stdout);
  assert.equal(readPublished.index.status, 'degraded');
  assert.deepEqual(readPublished.results, first.results);
  await rebuildQueryIndex(root);
  const restored = await locate();
  assert.ok('results' in restored && restored.results);
  assert.equal(restored.index.full_text, 'fts5');
  assert.deepEqual(restored.results, first.results);
  assert.deepEqual(await readFile(published), original);
});
