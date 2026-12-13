import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };
import inbound from '../fixtures/ow-04/inbound.json' with { type: 'json' };

const entry = process.env.OW17_ENTRY ? resolve(process.env.OW17_ENTRY)
  : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const cache = '.product-docs/cache/knowledge.sqlite';
const rule = warehouse.records[2];
const feature = 'feature_00000000-0000-4000-8000-000000000001';
const otherFeature = 'feature_00000000-0000-4000-8000-000000000002';
const term = 'term_00000000-0000-4000-8000-000000000003';
const material = 'evidence_00000000-0000-4000-8000-000000000004';
const codePath = 'src/warehouse/receipt.ts';
const code = 'export function confirmReceipt() { return true; }\n';
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

function save(root: string, input: unknown) {
  writeFileSync(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(input));
  return cli(root, 'knowledge', 'save');
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '知识 检索-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  mkdirSync(join(root, 'src/warehouse'), { recursive: true });
  writeFileSync(join(root, codePath), code);
  const base = { schema_version: '2.0', revision: 1, lifecycle: 'active' };
  const source = {
    ...warehouse.records[1], path: codePath, source_id: 'warehouse', source_version: 'commit-a',
    locator: 'confirmReceipt', sha256: sha(code), perspective: 'required',
  };
  writeFileSync(join(root, 'agreement.md'), readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url)));
  const evidence = { ...source, id: material, name: '代码摘录', path: 'agreement.md', locator: '普通 A 仓收货约定',
    sha256: warehouse.records[1].sha256, derived_from: [{ id: source.id, revision: 1 }] };
  const input = {
    ...warehouse,
    domains: [...warehouse.domains, { namespace: 'sales', version: '1.0', requires: { core: '1.0' }, predicates: [] }],
    records: [
      warehouse.records[0], { ...source, supports: [] }, evidence, { ...rule, evidence_ids: [material] }, ...inbound.records,
      { ...base, id: feature, kind: 'feature', name: '订单确认', domain: 'wms',
        aliases: [{ name: '入库确认', confirmed: true }, { name: '暂定旧称', confirmed: false }],
        related_ids: [term], references: [{ relation: 'uses', target: rule.id }] },
      { ...base, id: otherFeature, kind: 'feature', name: '订单确认', domain: 'sales' },
      { ...base, id: term, kind: 'term', name: '收货登记', domain: 'wms', related_ids: [feature] },
    ],
  };
  return { root, input, first: save(root, input), source };
}

test('同名功能显示领域候选，已确认别名可命中，相关术语保留独立身份', t => {
  const { root } = project(t);
  cli(root, 'knowledge', 'rebuild-index');
  const matches = cli(root, 'search', '订单确认');
  assert.equal(matches.ambiguous, true);
  assert.deepEqual(matches.results.map((hit: { record: { id: string; domain: string } }) => [hit.record.id, hit.record.domain]),
    [[feature, 'wms'], [otherFeature, 'sales']]);
  assert.deepEqual(cli(root, 'search', '入库确认').results.map((hit: { match: string }) => hit.match), ['alias']);
  assert.deepEqual(cli(root, 'search', '暂定旧称').results, []);
  assert.deepEqual(cli(root, 'search', '收货登记').results.map((hit: { record: { id: string } }) => hit.record.id), [term]);
  assert.equal(cli(root, 'search', '订单确认', '--domain', 'sales').results[0].record.id, otherFeature);
});

test('导航覆盖项目、规则、角色、流程及术语，并可双向追到原件，关系回圈终止', t => {
  const { root, first, source } = project(t);
  cli(root, 'knowledge', 'rebuild-index');
  assert.equal(cli(root, 'overview').project_id, warehouse.project_id);
  for (const [command, kind] of [['rules', 'claim'], ['roles', 'role'], ['flows', 'workflow'], ['glossary', 'term']]) {
    const hits = cli(root, command).results;
    assert.ok(hits.length > 0);
    assert.ok(hits.every((hit: { record: { kind: string } }) => hit.record.kind === kind));
  }
  const result = cli(root, 'locate', feature);
  assert.equal(result.revision, first.revision);
  assert.equal(result.results[0].record.id, feature);
  assert.ok(result.results[0].upstream.some((item: { id: string }) => item.id === rule.id));
  assert.equal(result.results[0].upstream.filter((item: { id: string }) => item.id === term).length, 1);
  const origin = result.results[0].sources.find((item: { id: string }) => item.id === source.id);
  assert.deepEqual([origin.path, origin.locator, origin.source_version, origin.revision, origin.sha256],
    [codePath, 'confirmReceipt', 'commit-a', 1, sha(code)]);
  const reverse = cli(root, 'locate', codePath).results[0];
  assert.equal(reverse.record.id, source.id);
  for (const id of [material, rule.id, feature]) assert.ok(reverse.downstream.some((item: { id: string }) => item.id === id));
});

test('重建在切换前强退并删去索引后，自动重建保持同一顺序和引用', async t => {
  const { root, first } = project(t);
  cli(root, 'knowledge', 'rebuild-index');
  assert.ok(existsSync(join(root, cache)));
  const indexed = cli(root, 'locate', '订单确认');
  assert.equal(indexed.index.status, 'ready');
  const preload = join(root, '.product-docs', 'stop-before-index-rename.mjs');
  // 在测试进程中拦住发布动作，确保强退发生在 SQLite 已落盘且正式索引尚未切换时。
  writeFileSync(preload, `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    const fs = createRequire(import.meta.url)('node:fs/promises');
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (!to.endsWith('knowledge.sqlite')) return rename(from, to);
      process.stdout.write('before-index-rename\\n');
      await new Promise(() => setInterval(() => {}, 1000));
    };
    syncBuiltinESMExports();
  `);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, entry, 'knowledge', 'rebuild-index', '--json'],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
  let stoppedAtCutover = false;
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    if (output.includes('before-index-rename')) stoppedAtCutover = child.kill('SIGKILL');
  });
  const [exit] = await once(child, 'close');
  assert.equal(stoppedAtCutover, true);
  assert.equal(exit, null);
  assert.ok(readdirSync(join(root, dirname(cache))).some(name => /^knowledge\.sqlite\..+\.tmp$/.test(name)));
  const after = cli(root, 'locate', '订单确认');
  assert.ok(Date.parse(after.source_check.checked_at) >= Date.parse(indexed.source_check.checked_at));
  assert.deepEqual({ ...after, source_check: { ...after.source_check, checked_at: indexed.source_check.checked_at } }, indexed);
  const initialSignature = readFileSync(join(root, cache)).subarray(0, 15).toString();
  assert.equal(initialSignature, 'SQLite format 3');
  rmSync(join(root, cache));
  rmSync(join(root, codePath));
  const degraded = cli(root, 'locate', '订单确认');
  assert.equal(degraded.index.status, 'ready');
  assert.deepEqual(degraded.index.recovery, { attempts: 1, status: 'recovered', reason: 'unavailable' });
  assert.equal(degraded.revision, first.revision);
  assert.equal(degraded.digest, first.digest);
  assert.deepEqual(degraded.results, indexed.results);
  writeFileSync(join(root, cache), '损坏的 SQLite 索引');
  const corrupt = cli(root, 'locate', '订单确认');
  assert.equal(corrupt.index.status, 'ready');
  assert.deepEqual(corrupt.results, indexed.results);
  cli(root, 'knowledge', 'rebuild-index');
  const rebuilt = cli(root, 'locate', '订单确认');
  assert.deepEqual(rebuilt, { ...indexed, reconciliation: degraded.reconciliation,
    source_check: { ...degraded.source_check, checked_at: rebuilt.source_check.checked_at } });
  assert.equal(rebuilt.reconciliation.changes[0].code, 'EVIDENCE_UNAVAILABLE');
});

test('缓存写入入口不可用时，一次尝试后继续返回有效版本及引用', t => {
  const { root, first } = project(t);
  cli(root, 'knowledge', 'rebuild-index');
  const indexed = cli(root, 'locate', feature);
  const unavailable = '无法读取的本地索引';
  writeFileSync(join(root, cache), unavailable);
  rmSync(join(root, cache + '.writer'));
  mkdirSync(join(root, cache + '.writer'));
  const answer = cli(root, 'locate', feature);
  assert.deepEqual(answer.index, { status: 'degraded', source: 'published_knowledge', reason: 'unavailable',
    recovery: { attempts: 1, status: 'deferred', reason: 'unavailable' } });
  assert.equal(answer.digest, first.digest);
  assert.deepEqual(answer.results, indexed.results);
  assert.equal(readFileSync(join(root, cache), 'utf8'), unavailable);
});

test('索引可查已采纳正文及固定的直接、模型和集合依赖', t => {
  const { root, input, first } = project(t);
  const valid_time = { from: '2026-12-01T00:00:00+08:00', to: null };
  const owner = { id: rule.id, revision: 1 };
  const target = { id: otherFeature, revision: 1 };
  const evidenceSource = { warehouse: 'commit-a' };
  writeFileSync(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify({
    ...input, base_digest: first.digest, submission_id: 'query-manual',
    documents: [{ id: 'manual', draft_path: null, proposed: '# 仓库手册\n\n到货后盘点周转箱。\n' }],
    scopes: [{ id: 'orders', inventory_revision: 'inventory-1', sources: evidenceSource, completeness: 'complete', pending: [] }],
    dependencies: [
      { owner, kind: 'direct', target: { id: term, revision: 1 }, valid_time, reason: '规则引用收货术语' },
      { owner, kind: 'model', target: { namespace: 'wms', version: '1.2', definition: 'wms:max_overage' }, valid_time, reason: '采用最大超收比例' },
      { owner, kind: 'collection', scope_id: 'orders', sources: evidenceSource, object_kind: 'feature',
        conditions: {}, results: [target], valid_time, reason: '适用的订单功能' },
    ],
  }));
  assert.equal(cli(root, 'knowledge', 'submit').status, 'prepared');
  const published = cli(root, 'knowledge', 'publish', 'query-manual');
  cli(root, 'knowledge', 'rebuild-index');
  const draft = cli(root, 'search', '盘点周转箱').results[0];
  assert.equal(draft.record.kind, 'document');
  assert.match(draft.record.path, /^docs\/knowledge\/content\/[0-9a-f]{64}\.md$/);
  assert.equal(draft.digest, published.digest);
  const trace = cli(root, 'locate', rule.id).results[0];
  const dependencies = trace.upstream.filter((item: { reason?: string }) => item.reason)
    .map((item: { relation: string }) => item.relation).sort();
  assert.deepEqual(dependencies, ['collection', 'direct', 'model']);
  assert.equal(cli(root, 'search', '盘点周转箱', '--revision', '1').results.length, 0);
  rmSync(join(root, cache));
  assert.deepEqual(cli(root, 'locate', rule.id).results[0], trace);
});

test('按旧名称和原始依据回放双时间，更正后的名称不会出现在补录前', t => {
  const { root, input, first, source } = project(t);
  cli(root, 'knowledge', 'rebuild-index');
  const correction = '2026-12-08T09:00:00+08:00';
  writeFileSync(join(root, codePath), code + '// 已更正\n');
  const second = save(root, {
    ...input, base_digest: first.digest, records: input.records.map(record => {
      if (record.id === source.id) return { ...record, revision: 2, source_version: 'commit-b', sha256: sha(code + '// 已更正\n') };
      if (record.id === material) return { ...record, revision: 2, derived_from: [{ id: source.id, revision: 2 }] };
      if (record.id === rule.id) return { ...record, revision: 2, name: '更正后的超收上限', record_time: { from: correction, to: null } };
      return record;
    }),
  });
  const stale = cli(root, 'search', '更正后的超收上限');
  assert.equal(stale.index.status, 'ready');
  assert.equal(stale.revision, second.revision);
  cli(root, 'knowledge', 'rebuild-index');
  const lookup = (name: string, knownAt: string) => cli(root, 'locate', name,
    '--valid-at', '2026-12-03T12:00:00+08:00', '--known-at', knownAt);
  const old = lookup(rule.name, '2026-12-06T09:00:00+08:00').results[0];
  assert.equal(old.digest, first.digest);
  assert.equal(old.sources.find((item: { id: string }) => item.id === source.id).source_version, 'commit-a');
  assert.deepEqual(lookup(rule.name, '2026-12-03T12:00:00+08:00').results, []);
  assert.deepEqual(lookup('更正后的超收上限', '2026-12-06T09:00:00+08:00').results, []);
  assert.equal(lookup('更正后的超收上限', correction).results[0].digest, second.digest);
});
