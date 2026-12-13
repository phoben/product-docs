import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { queryKnowledge, queryLocalKnowledge, rebuildQueryIndex } from '../../dist/core/query/index.js';
import { queryRevisions } from '../../dist/core/knowledge/store.js';
import { candidateCommit, erpnextCommit } from '../kr-22/cases.mjs';
import { cases, recoveryQuestions } from './cases.mjs';
import { compareVectorRecall } from './compare.mjs';

const digests = {
  warehouse: '9755c22e7ab50657fe11715b52424ca11e860fab23729493afc5f32ae05e37ca',
  purchase: '87b2239bcf8bbf0b142756d28dc170e0d660ca7a67ec21d2f5030a13032a9dcb',
};
const hashes = {
  'config.json': 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
  'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  'tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
  'special_tokens_map.json': 'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3',
  'onnx/model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
  'onnx/model_int8.onnx': 'b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5',
};
const cache = '.product-docs/cache/knowledge.sqlite';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const p95 = values => Number(values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(3));
const request = text => ({ text, kind: 'claim', locate: true, purpose: 'development' });
const summarize = hits => hits.map(({ record, basis }) => ({
  key: record.key, sources: (basis ?? []).filter(item => item.relation === 'supports').map(item => [item.path, item.locator]),
}));

async function loadModel(path, dtype) {
  const file = dtype === 'q8' ? 'onnx/model_quantized.onnx' : 'onnx/model_int8.onnx';
  const model = join(path, 'weights');
  let modelBytes = 0;
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', file]) {
    const bytes = await readFile(join(model, name));
    assert.equal(sha(bytes), hashes[name], name);
    modelBytes += bytes.length;
  }
  const transformers = join(path, 'node_modules/@huggingface/transformers');
  const pkg = JSON.parse(await readFile(join(transformers, 'package.json'), 'utf8'));
  const ort = JSON.parse(await readFile(join(path, 'node_modules/onnxruntime-node/package.json'), 'utf8'));
  assert.equal(pkg.version, '3.7.6');
  assert.equal(ort.version, '1.21.0');

  // 下载与推理分成两步。推理禁用远程权重和 fetch。
  globalThis.fetch = async () => { throw new Error('离线实验禁止网络访问'); };
  const start = performance.now();
  const { env, pipeline } = await import(pathToFileURL(join(transformers, 'dist/transformers.node.mjs')).href);
  env.allowRemoteModels = false;
  env.useFSCache = false;
  const encoder = await pipeline('feature-extraction', model, { dtype, device: 'cpu', local_files_only: true,
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 } });
  return {
    modelBytes, initMs: performance.now() - start, runtime: { transformers: pkg.version, onnx: ort.version },
    async embed(text, use) {
      const input = use === 'query' ? '为这个句子生成表示以用于检索相关文章：' + text : text;
      return (await encoder(input, { pooling: 'cls', normalize: true })).data;
    },
    dispose: () => encoder.dispose(),
  };
}

async function checkoutFixture(state, work, domain) {
  const root = join(work, domain);
  await cp(join(state.scratch, domain, 'new-rebuilt'), root, { recursive: true });
  const { snapshots: [snapshot] } = await queryRevisions(root, false);
  assert.equal(snapshot.digest, digests[domain]);
  for (const item of snapshot.raw.records.filter(item => item.kind === 'evidence')) {
    assert.equal(sha(await readFile(join(root, item.path))), state.originals[item.path]);
  }
  return { root, snapshot };
}

async function coreOnly(root, snapshot, text, key) {
  const revision = join(root, 'docs/knowledge/revisions', String(snapshot.raw.revision).padStart(16, '0') + '.json');
  const before = await readFile(revision);
  const locate = { text, locate: true, purpose: 'development' };
  assert.equal((await rebuildQueryIndex(root)).status, 'completed');
  const indexed = await queryLocalKnowledge(root, locate);
  assert.equal(indexed.index.full_text, 'fts5');
  const expected = summarize(indexed.results).find(hit => hit.key === key);
  assert.ok(expected?.sources.length);
  await rm(join(root, cache));
  const cli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
  const scan = spawnSync(process.execPath, [
    '--no-experimental-sqlite', cli, 'locate', text, '--purpose', 'development', '--json',
  ],
    { cwd: root, encoding: 'utf8' });
  assert.equal(scan.status, 0, scan.stderr);
  const fallback = JSON.parse(scan.stdout);
  assert.equal(fallback.index.status, 'degraded');
  assert.deepEqual(summarize(fallback.results).find(hit => hit.key === key), expected);
  assert.equal((await rebuildQueryIndex(root)).status, 'completed');
  const restored = await queryLocalKnowledge(root, locate);
  assert.deepEqual(restored.results, indexed.results);
  assert.deepEqual(await readFile(revision), before);
  return { scanned: summarize(fallback.results), restored: summarize(restored.results), revisionBytesUnchanged: true,
    sqliteBytes: (await stat(join(root, cache))).size };
}

async function permissions(root, snapshot, embed) {
  const records = snapshot.raw.records;
  const target = records.find(item => item.kind === 'claim' && item.key === 'confirm');
  const permitted = records.filter(item => item.id === target.id || target.evidence_ids.includes(item.id));
  const host = { subject: 'reader', permissionVersion: 'grant-v1', records: permitted,
    roles: { reader: permitted }, cursorKey: Buffer.alloc(32, 1) };
  const text = '货架格子被别人占了，我还能给这批货落账吗？';
  const inputs = [];
  const run = grant => compareVectorRecall(query => queryKnowledge(root, { ...request(query), role: 'reader' }, grant),
    (value, use) => { inputs.push(use); return embed(value, use); }, [text]);
  const granted = await run(host);
  assert.deepEqual(inputs, ['passage', 'query']);
  assert.deepEqual(granted.samples[0].additional.map(hit => hit.record.id), [target.id]);
  assert.ok(granted.samples[0].additional[0].basis.length);

  inputs.length = 0;
  const revoked = await run({ ...host, permissionVersion: 'grant-v2', roles: { reader: [target] } });
  const absent = await run({ ...host, permissionVersion: 'grant-v3', roles: {} });
  for (const result of [revoked, absent]) {
    const [sample] = result.samples;
    assert.deepEqual(sample.hybrid, []);
    assert.deepEqual(sample.additional, []);
  }
  assert.deepEqual(inputs, []);
  return { grantedUsedOneRule: true, sourceRevocationEncodedNothing: true, unregisteredRoleEncodedNothing: true };
}

const [stateFile, mode, modelDir] = process.argv.slice(2);
assert.ok(stateFile && ['core', 'q8', 'int8'].includes(mode) && (mode === 'core' || modelDir),
  '用法为 node experiments/kr-26/run.mjs <state.json> <core|q8|int8> [实验模型目录]');
const state = JSON.parse((await readFile(resolve(stateFile), 'utf8')).replace(/^\uFEFF/, ''));
assert.equal(state.erpnextCommit, erpnextCommit);
assert.equal(state.candidateCommit, candidateCommit);
const work = await mkdtemp(join(tmpdir(), 'KR-26 向量对照 '));
let model;
try {
  if (mode !== 'core') model = await loadModel(resolve(modelDir), mode);
  const result = { node: process.version, sqlite: process.versions.sqlite, mode, corpora: {} };
  for (const [domain, questions] of Object.entries(cases)) {
    const { root, snapshot } = await checkoutFixture(state, work, domain);
    if (!model) {
      const [text, [key]] = recoveryQuestions[domain];
      result.corpora[domain] = await coreOnly(root, snapshot, text, key);
      continue;
    }
    assert.equal((await rebuildQueryIndex(root)).status, 'completed');
    const texts = questions.map(([text]) => text);
    const lookup = text => queryLocalKnowledge(root, request(text));
    const compared = await compareVectorRecall(lookup, model.embed, Array.from({ length: 5 }, () => texts).flat());
    const samples = questions.map(([text, expected], index) => {
      const { hybrid, additional } = compared.samples[index];
      for (let repeat = 1; repeat < 5; repeat++) {
        const sample = compared.samples[repeat * questions.length + index];
        assert.deepEqual(summarize(sample.hybrid), summarize(hybrid));
        assert.deepEqual(summarize(sample.additional), summarize(additional));
      }
      return { text, expected, hybrid: summarize(hybrid), additional: summarize(additional) };
    });
    result.corpora[domain] = {
      digest: snapshot.digest, index: compared.index, samples,
      hybridP95Ms: p95(compared.samples.map(item => item.hybridMs)),
      totalP95Ms: p95(compared.samples.map(item => item.hybridMs + item.vectorMs)),
      vectorP95Ms: p95(compared.samples.map(item => item.vectorMs)),
      ...(domain === 'warehouse' ? { permissions: await permissions(root, snapshot, model.embed) } : {}),
    };
  }
  if (model) {
    result.model = { runtime: model.runtime, bytes: model.modelBytes, initMs: model.initMs, peakProcessRssKiB: process.resourceUsage().maxRSS };
  }
  console.log(JSON.stringify(result, null, 2));
} finally {
  try { await model?.dispose(); }
  finally { await rm(work, { recursive: true, force: true }); }
}
