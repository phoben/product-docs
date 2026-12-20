// 用同一批已审事实建立独立的 A 手册库和 B 结构化条目库。
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { credentials } from './backend.mjs';
import { catalog, indexQuestions, loadHoldout, readJson, root, sha, writeJson } from './lib.mjs';
import { createDataset, datasetSummary, endpoint, listChunks, ragRequest, readDataset } from './ragflow.mjs';

const cli = resolve(process.argv[2] ?? join(root, 'dist/index.js'));
const output = resolve(process.argv[3] ?? join(root, 'build/rg-06'));
mkdirSync(output, { recursive: true });
const data = catalog();
const fixture = join(root, 'fixtures/rg-05/prepare.mjs');

function write(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
}

async function run(cwd, key, args) {
  const child = spawn(process.execPath, [cli, ...args, '--json'], {
    cwd, env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: key, ONTOWICK_MCP_POLICY: undefined, ONTOWICK_QUERY_POLICY_FILE: undefined },
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 240000, windowsHide: true,
  });
  let stdout = '';
  child.stdout.on('data', value => { stdout += value; });
  child.stderr.resume();
  const [code] = await once(child, 'close');
  try { return JSON.parse(stdout); }
  catch { throw new Error(args.join(' ') + ' 返回无效回执，退出码 ' + code); }
}

function authorize(project, kind, dataset, items) {
  const grantFile = join(project, '.product-docs/selection-grants.json');
  const original = readJson(grantFile).grants[0];
  const { digest, records, items: selected, ...binding } = original;
  write(grantFile, { grants: [original, { ...binding, purpose: 'rag', digest, records, items: selected.map(item => ({ ...item, images: [] })) }] });
  write(join(project, '.product-docs/inputs/select.json'), { ...binding, purpose: 'rag', targets: items.map(item => item.target) });
  write(join(project, '.product-docs/rag-distribution.json'), {
    version: 1, project: binding.project ?? kind, knowledge_digest: digest, endpoint, dataset, items,
  });
}

async function waitChunks(key, dataset, document) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const chunks = await listChunks(key, dataset, document);
    if (chunks.length) return chunks;
    await new Promise(resolveWait => setTimeout(resolveWait, 1000));
  }
  throw new Error('手册分块未就绪');
}

async function publishHandbook(key, dataset, manual) {
  const started = Date.now();
  const form = new FormData();
  form.append('file', new Blob([manual], { type: 'text/markdown' }), 'manual.md');
  const uploaded = await ragRequest(key, 'POST', '/datasets/' + dataset + '/documents', form, 60000);
  const document = Array.isArray(uploaded) ? uploaded[0] : uploaded;
  if (!document?.id) throw new Error('手册文档未创建');
  await ragRequest(key, 'POST', '/datasets/' + dataset + '/chunks', { document_ids: [document.id] }, 60000);
  const chunks = await waitChunks(key, dataset, document.id);
  return { document: document.id, chunks, build_ms: Date.now() - started };
}

async function prepareKind(kind) {
  const creds = credentials(kind === 'warehouse' ? 'clerk' : 'buyer');
  const items = kind === 'warehouse' ? data.warehouse_items : data.erpnext_items;
  const name = 'rg06-' + kind + '-' + Date.now();
  const prepared = JSON.parse(execFileSync(process.execPath, [fixture, cli, kind, name], { encoding: 'utf8' }));
  const datasetA = await createDataset(creds.publish, 'RG06 A ' + name);
  const datasetB = await createDataset(creds.publish, 'RG06 B ' + name);
  authorize(prepared.project, prepared.project_name, datasetB.id, items);
  const exported = await run(prepared.project, creds.publish, ['rag', 'export']);
  if (exported.status !== 'completed') throw new Error(kind + ' 导出失败');
  const manual = readFileSync(join(prepared.project, exported.directory, 'manual.md'), 'utf8');
  const entries = readFileSync(join(prepared.project, exported.directory, 'entries.jsonl'), 'utf8');
  const holdout = loadHoldout() ?? [];
  if (holdout.some(item => entries.includes(item.question) || manual.includes(item.question))) {
    throw new Error('留出题进入导出材料');
  }
  if (indexQuestions(data).some(question => holdout.some(item => item.question === question))) {
    throw new Error('留出题与索引问法重叠');
  }
  const handbook = await publishHandbook(creds.publish, datasetA.id, manual);
  let published;
  const startedB = Date.now();
  for (let attempt = 0; attempt < 5; attempt++) {
    published = await run(prepared.project, creds.publish, ['rag', 'publish']);
    if (published.status !== 'pending') break;
    await new Promise(resolveWait => setTimeout(resolveWait, 900));
  }
  if (published.status !== 'completed') throw new Error(kind + ' 结构化发布失败');
  const receiptB = join(prepared.project, published.receipt);
  const indexedB = readJson(receiptB);
  const chunksB = await listChunks(creds.publish, datasetB.id, indexedB.document);
  const receiptA = {
    kind: 'handbook', endpoint, dataset: datasetA.id, document: handbook.document,
    knowledge_revision: indexedB.knowledge_revision, manual_digest: sha(manual),
    seal: sha(JSON.stringify([datasetA.id, handbook.document, sha(manual)])),
  };
  const policyDir = join(output, kind);
  mkdirSync(policyDir, { recursive: true });
  const manifest = readJson(join(dirname(receiptB), 'manifest.json'));
  const policyA = join(policyDir, 'policy-a.json');
  const policyB = join(policyDir, 'policy-b.json');
  writeJson(policyA, {
    subject: name + '-a', permissionVersion: '1', project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexedB.knowledge_revision,
    releases: [{ seal: receiptA.seal, manifest_digest: receiptA.manual_digest, dataset: receiptA.dataset, document: receiptA.document }],
  });
  writeJson(policyB, {
    subject: name + '-b', permissionVersion: '1', project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexedB.knowledge_revision,
    releases: [{ seal: indexedB.seal, manifest_digest: indexedB.manifest_digest, dataset: indexedB.dataset, document: indexedB.document }],
  });
  writeJson(join(policyDir, 'receipt-a.json'), receiptA);
  const summaryA = datasetSummary(await readDataset(creds.publish, datasetA.id));
  const summaryB = datasetSummary(await readDataset(creds.publish, datasetB.id));
  return {
    kind, role: manifest.role, project: prepared.project, workspace: prepared.workspace,
    a: {
      dataset: datasetA.id, document: handbook.document, receipt: join(policyDir, 'receipt-a.json'), policy: policyA,
      chunks: handbook.chunks.length, digest: sha(handbook.chunks.map(chunk => chunk.content).join('\n')),
      build_ms: handbook.build_ms, config: summaryA,
    },
    b: {
      dataset: datasetB.id, document: indexedB.document, receipt: receiptB, policy: policyB,
      chunks: chunksB.length, digest: sha(chunksB.map(chunk => chunk.content).join('\n')),
      build_ms: Date.now() - startedB, config: summaryB, directory: exported.directory,
    },
    manual_digest: sha(manual),
    entries_digest: sha(entries),
  };
}

const sites = [];
for (const kind of ['warehouse', 'erpnext']) sites.push(await prepareKind(kind));
const report = {
  status: 'ready',
  baseline: data.baseline,
  retrieve: data.retrieve,
  embedding: 'bge-small-zh-v1.5',
  rerank: 'unset',
  sites: sites.map(site => ({
    kind: site.kind, role: site.role,
    a: { dataset: site.a.dataset, document: site.a.document, chunks: site.a.chunks, digest: site.a.digest, build_ms: site.a.build_ms, config: site.a.config },
    b: { dataset: site.b.dataset, document: site.b.document, chunks: site.b.chunks, digest: site.b.digest, build_ms: site.b.build_ms, config: site.b.config },
    manual_digest: site.manual_digest, entries_digest: site.entries_digest,
  })),
};
writeJson(join(output, 'sites.json'), { ...report, sites });
writeJson(join(output, 'index-summary.json'), report);
console.log(JSON.stringify({ status: 'ready', sites: report.sites.length, output }));
