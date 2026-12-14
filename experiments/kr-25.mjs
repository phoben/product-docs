import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { candidateCommit, cases, erpnextCommit } from './kr-22/cases.mjs';
import { queryLocalKnowledge, rebuildQueryIndex } from '../dist/core/query/index.js';
import { queryRevisions } from '../dist/core/knowledge/store.js';
import { retrieve } from '../dist/core/query/retrieval.js';
import { openQueryIndex } from '../dist/core/query/sqlite.js';

const state = JSON.parse((await readFile(resolve(process.argv[2]), 'utf8')).replace(/^\uFEFF/, ''));
assert.equal(state.erpnextCommit, erpnextCommit);
assert.equal(state.candidateCommit, candidateCommit);
assert.equal(state.node, process.version);
const baseline = await import(pathToFileURL(join(state.scratch, 'new', 'dist/core/query/index.js')).href);
const cache = '.product-docs/cache/knowledge.sqlite';
const lanes = ['name', 'alias', 'key', 'text', 'source'];
const natural = {
  warehouse: ['整单点确认以后还得重新核对有没有预占吗？', 'confirm'],
  purchase: ['采购发票怎样更新订单累计实收数量？', 'invoice-stock'],
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const p95 = values => Number(values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(3));
const claims = result => result.results.filter(hit => hit.record.kind === 'claim')
  .map(hit => [hit.record.key, (hit.basis ?? []).map(item => [item.path, item.locator])]);

const work = await mkdtemp(join(tmpdir(), 'KR-25 消融 '));
try {
  const results = {};
  for (const domain of ['warehouse', 'purchase']) {
    const baselineRoot = join(work, domain, 'r12');
    const hybridRoot = join(work, domain, 'r13');
    const original = join(state.scratch, domain, 'new-rebuilt');
    await cp(original, baselineRoot, { recursive: true });
    await cp(original, hybridRoot, { recursive: true });
    const { snapshots } = await queryRevisions(hybridRoot, false);
    const [snapshot] = snapshots;
    assert.equal(snapshot.digest, state.revisions[domain + '/new-rebuilt'].digest);
    for (const item of snapshot.raw.records.filter(item => item.kind === 'evidence')) {
      assert.equal(sha(await readFile(join(hybridRoot, item.path))), state.originals[item.path]);
    }
    const build = [];
    for (const [root, rebuild] of [[baselineRoot, baseline.rebuildQueryIndex], [hybridRoot, rebuildQueryIndex]]) {
      const start = performance.now();
      assert.equal((await rebuild(root)).status, 'completed');
      build.push({ ms: performance.now() - start, bytes: (await stat(join(root, cache))).size });
    }
    const index = await openQueryIndex(hybridRoot, snapshots);
    assert.ok(!('reason' in index));
    const projection = index.projection(snapshot, true);
    const ids = new Set(projection.records.map(item => item.id));
    const records = new Map(projection.records.map(item => [item.id, item]));
    const fullText = index.fullText(snapshot);
    assert.ok(fullText, '当前复跑的 SQLite 必须提供 FTS5');
    const [phrase, expected] = natural[domain];
    const rule = projection.records.find(item => item.key === expected);
    const source = projection.records.find(item => item.kind === 'evidence' && item.supports.includes(rule.id));
    const baselineQueries = cases.filter(item => (item.domain === 'warehouse') === (domain === 'warehouse'))
      .flatMap(item => item.queries);
    const queries = [...new Set([...baselineQueries, phrase, rule.name, rule.key, source.path])];
    const measures = { baseline: [], hybrid: [], scan: [], ...Object.fromEntries(lanes.map(lane => [lane, []])) };
    const time = async (lane, run) => {
      const start = performance.now();
      const result = await run();
      measures[lane].push(performance.now() - start);
      return result;
    };
    const samples = [];
    try {
      for (let repeat = 0; repeat < 5; repeat++) {
        for (const text of queries) {
          const request = { text, locate: true, purpose: 'development' };
          const old = await time('baseline', () => baseline.queryLocalKnowledge(baselineRoot, request));
          const current = await time('hybrid', () => queryLocalKnowledge(hybridRoot, request));
          assert.equal(old.digest, current.digest);
          const previous = claims(old), hybrid = claims(current);
          assert.ok(previous.every(item => hybrid.some(hit => JSON.stringify(hit) === JSON.stringify(item))),
            domain + ' ' + text + ' 遗失原检索结果或原引用');
          const keys = matches => matches.map(item => records.get(item.id)).filter(item => item.kind === 'claim').map(item => item.key);
          const scan = keys(await time('scan', () => retrieve(projection, text.toLowerCase(), ids)));
          assert.ok(previous.every(([key]) => scan.includes(key)), domain + ' ' + text + ' 扫描遗漏基线规则');
          const without = {};
          for (const lane of lanes) {
            without[lane] = keys(await time(lane, () => retrieve(projection, text.toLowerCase(), ids, { fullText, omitted: lane })));
          }
          if (text === phrase) {
            assert.equal(hybrid[0]?.[0], expected);
            assert.ok(hybrid[0][1].some(([path, locator]) => path === source.path && locator === source.locator));
            assert.ok(scan.includes(expected));
            assert.ok(!previous.some(([key]) => key === expected) && !without.text.includes(expected));
          }
          if (repeat === 0) samples.push({ text, previous: previous.map(([key]) => key),
            hybrid: hybrid.map(([key]) => key), scan, without });
        }
      }
    } finally { index.close(); }
    results[domain] = { digest: snapshot.digest, expected, records: projection.records.length, build,
      p95Ms: Object.fromEntries(Object.entries(measures).map(([lane, times]) => [lane, p95(times)])), samples };
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  await rm(work, { recursive: true, force: true });
}
