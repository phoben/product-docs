import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const entry = process.env.RG04_ENTRY ?? path('../src/index.ts');
const maintainerKey = 'rg04-maintainer-key';
const claims = [
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003',
];
const titles: Record<string, string> = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': '普通仓收货上限',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': '签发上架须先选位',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': '收货数量按件取整',
};
const questions: Record<string, string> = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': '最多能多收多少货？',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': '没选货位可以先派上架任务吗？',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': '不足一件的尾数怎么算？',
};
const oldVersion = '2026.12';
const newVersion = '2027.01';

type Chunk = { id: string; content: string };
type Doc = { id: string; name: string; chunks: Chunk[] };

function readBody(request: IncomingMessage) {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk as Buffer));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

async function ragflow(t: TestContext) {
  const datasets = new Map<string, Map<string, Doc>>();
  const keys = new Map<string, Set<string>>([[maintainerKey, new Set(['*'])]]);
  let missRetrieve = false;
  let next = 1;
  const allowed = (key: string | undefined, dataset: string) => {
    const token = key?.replace(/^Bearer /, '') ?? '';
    const scopes = keys.get(token);
    return Boolean(scopes && (scopes.has('*') || scopes.has(dataset)));
  };
  const server = createServer(async (request, response) => {
    const send = (code: number, data?: unknown) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data === undefined ? { code } : { code, data }));
    };
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const bodyText = request.method === 'GET' ? '' : await readBody(request);
    const body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {};
    const datasetMatch = url.pathname.match(/^\/api\/v1\/datasets\/([^/]+)/);
    const dataset = datasetMatch?.[1] ?? (Array.isArray(body.dataset_ids) ? String(body.dataset_ids[0]) : '');
    if (!allowed(request.headers.authorization, dataset) && url.pathname !== '/api/v1/retrieval') return send(109);
    if (url.pathname === '/api/v1/retrieval' && !allowed(request.headers.authorization, dataset)) return send(109);
    const docs = datasets.get(dataset) ?? new Map<string, Doc>();
    datasets.set(dataset, docs);
    const documents = [...docs.values()];
    const list = url.pathname.match(/^\/api\/v1\/datasets\/([^/]+)\/documents$/);
    if (request.method === 'GET' && list) {
      const keywords = url.searchParams.get('keywords') ?? '';
      const matched = documents.filter(doc => !keywords || doc.name.includes(keywords) || keywords.includes(doc.name));
      return send(0, { docs: matched.map(({ id, name }) => ({ id, name })), total: matched.length });
    }
    if (request.method === 'POST' && list && url.searchParams.get('type') === 'empty') {
      const name = String(body.name ?? '');
      const doc = { id: 'doc' + next++, name, chunks: [] as Chunk[] };
      docs.set(doc.id, doc);
      return send(0, { id: doc.id, name: doc.name });
    }
    const chunks = url.pathname.match(/^\/api\/v1\/datasets\/([^/]+)\/documents\/([^/]+)\/chunks$/);
    if (chunks) {
      const doc = docs.get(chunks[2]);
      if (!doc) return send(102);
      if (request.method === 'GET') {
        return send(0, { chunks: doc.chunks.map(chunk => ({ id: chunk.id, content: chunk.content })), total: doc.chunks.length });
      }
      if (request.method === 'POST') {
        const content = String(body.content ?? '');
        doc.chunks.push({ id: 'chunk' + next++, content });
        return send(0, { chunk: { id: 'chunk' + next, content } });
      }
      if (request.method === 'DELETE') {
        const ids = new Set(Array.isArray(body.chunk_ids) ? body.chunk_ids.map(String) : []);
        doc.chunks = doc.chunks.filter(chunk => !ids.has(chunk.id));
        return send(0, { deleted_count: ids.size });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/v1/retrieval') {
      const requested = Array.isArray(body.dataset_ids) ? body.dataset_ids.map(String) : [];
      const documentIds = Array.isArray(body.document_ids) ? body.document_ids.map(String) : [];
      const own = (requested.length ? requested : [...datasets.keys()])
        .filter(id => allowed(request.headers.authorization, id))
        .flatMap(id => [...(datasets.get(id)?.values() ?? [])]
          .filter(doc => !documentIds.length || documentIds.includes(doc.id))
          .flatMap(doc => doc.chunks.map(chunk => ({ content: chunk.content, dataset_id: id, document_id: doc.id }))));
      const size = Number.isSafeInteger(body.page_size) && (body.page_size as number) > 0 ? body.page_size as number : 5;
      const page = Number.isSafeInteger(body.page) && (body.page as number) > 0 ? body.page as number : 1;
      return send(0, { chunks: missRetrieve ? [] : own.slice((page - 1) * size, page * size) });
    }
    send(102);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    endpoint: 'http://127.0.0.1:' + address.port,
    grant(key: string, dataset: string) { keys.set(key, new Set([dataset])); },
    setMissRetrieve(value: boolean) { missRetrieve = value; },
  };
}

function warehouse(t: TestContext, endpoint: string, projectName: string, dataset: string) {
  const prepared = JSON.parse(execFileSync(process.execPath,
    [path('../fixtures/rg-04/prepare.mjs'), entry, projectName, '仓管员', '5'], { encoding: 'utf8' }));
  const project = prepared.project as string;
  t.after(() => rmSync(prepared.workspace, { recursive: true, force: true }));
  const read = (file: string) => JSON.parse(readFileSync(join(project, file), 'utf8'));
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const cli = (args: string[], env: NodeJS.ProcessEnv = {}) => new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args, '--json'], {
      cwd: project, env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: maintainerKey, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', () => {
      try { resolve(JSON.parse(stdout.trim() || stderr.trim())); }
      catch (error) { reject(new Error(stdout + stderr + String(error))); }
    });
  });
  const original = read('.product-docs/selection-grants.json').grants[0];
  const { digest, items, records, ...binding } = original;
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const authorize = (nextDigest = digest, nextItems = items, revision = binding.revision, productVersion = oldVersion) => {
    const grant = { ...binding, purpose: 'rag', revision, digest: nextDigest, records, product_version: productVersion,
      items: nextItems.map((item: object) => ({ ...item, images: [] })) };
    write('.product-docs/selection-grants.json', { grants: [original, grant] });
    write('.product-docs/inputs/select.json', { ...binding, purpose: 'rag', revision, product_version: productVersion, targets: claims });
    write('.product-docs/rag-distribution.json', {
      version: 1, project: projectName, knowledge_digest: nextDigest, endpoint, dataset,
      items: claims.map(target => ({ target, title: titles[target], questions: [questions[target]] })),
    });
  };
  authorize();
  const publish = async () => {
    const exported = await cli(['rag', 'export']);
    assert.equal(exported.status, 'completed', JSON.stringify(exported));
    const published = await cli(['rag', 'publish']);
    assert.equal(published.status, 'completed', JSON.stringify(published));
    return published as { receipt: string; directory: string };
  };
  const republishVersion = async (target: string, text: string, productVersion: string) => {
    const current = await cli(['knowledge', 'read']);
    const documents = current.documents.map((doc: { id: string; markdown: string }) => ({
      id: doc.id, draft_path: null,
      proposed: doc.id === items.find((item: { target: string }) => item.target === target).document ? text : doc.markdown,
    }));
    const submission = 'revise-' + productVersion.replaceAll('.', '');
    write('.product-docs/inputs/knowledge.json', {
      schema_version: '2.0', project_id: current.project_id, base_digest: current.digest,
      domains: current.domains ?? read('.product-docs/inputs/knowledge.json').domains,
      inventory: current.inventory, records: current.records, submission_id: submission,
      scopes: current.scopes, dependencies: current.dependencies ?? [], documents,
    });
    const submitted = await cli(['knowledge', 'submit']);
    assert.equal(submitted.status, 'prepared', JSON.stringify(submitted));
    const accepted = await cli(['knowledge', 'publish', submission]);
    assert.ok(accepted.digest, JSON.stringify(accepted));
    const nextItems = items.map((item: { target: string; document: string; sha256: string }) =>
      item.target === target ? { ...item, sha256: sha(text) } : item);
    authorize(accepted.digest, nextItems, accepted.revision, productVersion);
    return { digest: accepted.digest as string, revision: accepted.revision as number };
  };
  return { project, workspace: prepared.workspace as string, cli, publish, republishVersion, digest };
}

function pinOf(receipt: string) {
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  return { seal: indexed.seal, manifest_digest: indexed.manifest_digest, dataset: indexed.dataset, document: indexed.document };
}

function policyFor(receipt: string, subject: string, deployment: string, permissionVersion = '1') {
  const directory = dirname(receipt);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  return {
    subject, permissionVersion, project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexed.knowledge_revision,
    deployment, releases: [pinOf(receipt)],
  };
}

function deploymentNotice(receipt: string, deployment: string, sequence: number, kind: 'activate' | 'rollback' = 'activate') {
  const directory = dirname(receipt);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  return {
    project: manifest.project, deployment, sequence, kind, product_version: manifest.product_version,
    knowledge_revision: indexed.knowledge_revision, ...pinOf(receipt),
    ...(kind === 'rollback' ? { rollback_authorized: true } : {}),
  };
}

async function connect(t: TestContext, receipt: string, key: string, policyFile: string, deploymentFile?: string) {
  const child = spawn(process.execPath, [entry, 'mcp', '--rag-release', receipt], {
    env: {
      ...process.env, ONTOWICK_RAGFLOW_API_KEY: key, ONTOWICK_QUERY_POLICY_FILE: policyFile,
      ONTOWICK_MCP_POLICY: undefined, ...(deploymentFile ? { ONTOWICK_RAG_DEPLOYMENT_FILE: deploymentFile } : { ONTOWICK_RAG_DEPLOYMENT_FILE: undefined }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const request = async (method: string, params: object) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await lines.next();
    assert.ok(!line.done, 'MCP 连接提前退出');
    return JSON.parse(line.value);
  };
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'rg04', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    list: () => request('tools/list', {}),
    call: (name: string, args: object) => request('tools/call', { name, arguments: args }),
  };
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value));
}

const texts = (payload: unknown) => JSON.stringify(payload);

async function searchAll(mcp: Awaited<ReturnType<typeof connect>>, question: string) {
  const pages: unknown[] = [];
  let cursor: string | undefined;
  for (;;) {
    const reply = await mcp.call('ontowick_rag_search', cursor ? { question, cursor } : { question });
    pages.push(reply.result?.structuredContent ?? reply);
    cursor = reply.result?.structuredContent?.next_cursor;
    if (!cursor) break;
  }
  return pages;
}

test('客户 A 旧版与客户 B 新版对同一查询分别只得到同版 5% 与 10%', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const noticeA = join(site.workspace, 'deploy-a.json');
  writeJson(noticeA, deploymentNotice(receiptOld, 'customer-a', 1));
  const deployedA = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA });
  assert.equal(deployedA.status, 'completed', texts(deployedA));
  assert.equal(deployedA.deployment, 'customer-a');
  assert.equal(deployedA.product_version, oldVersion);

  const revised = '<!-- product-docs:begin body -->\n普通仓允许超收时，按订单累计数量验收，最多超收 10%，按件向下取整。\n<!-- product-docs:end body -->\n';
  await site.republishVersion(claims[0], revised, newVersion);
  const publishedNew = await site.publish();
  const receiptNew = join(site.project, publishedNew.receipt);
  const noticeB = join(site.workspace, 'deploy-b.json');
  writeJson(noticeB, deploymentNotice(receiptNew, 'customer-b', 1));
  const deployedB = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeB });
  assert.equal(deployedB.status, 'completed', texts(deployedB));
  assert.equal(deployedB.product_version, newVersion);

  const policyA = join(site.workspace, 'policy-a.json');
  const policyB = join(site.workspace, 'policy-b.json');
  const stateA = join(site.workspace, 'state-a.json');
  const stateB = join(site.workspace, 'state-b.json');
  writeJson(policyA, policyFor(receiptOld, 'clerk-a', 'customer-a'));
  writeJson(policyB, policyFor(receiptNew, 'clerk-b', 'customer-b'));
  writeJson(stateA, deployedA.record ?? deploymentNotice(receiptOld, 'customer-a', 1));
  writeJson(stateB, deployedB.record ?? deploymentNotice(receiptNew, 'customer-b', 1));

  const mcpA = await connect(t, receiptOld, 'key-reader', policyA, stateA);
  const mcpB = await connect(t, receiptNew, 'key-reader', policyB, stateB);
  const foundA = await searchAll(mcpA, questions[claims[0]]);
  const foundB = await searchAll(mcpB, questions[claims[0]]);
  assert.match(texts(foundA), /最多超收 5%/);
  assert.doesNotMatch(texts(foundA), /最多超收 10%/);
  assert.match(texts(foundB), /最多超收 10%/);
  assert.doesNotMatch(texts(foundB), /最多超收 5%/);
  const itemA = foundA.flatMap(page => (page as { items: { text: string; reference: string }[] }).items)
    .find(item => item.text.includes('最多超收 5%'));
  const itemB = foundB.flatMap(page => (page as { items: { text: string; reference: string }[] }).items)
    .find(item => item.text.includes('最多超收 10%'));
  assert.ok(itemA?.reference);
  assert.ok(itemB?.reference);
  const openedA = await mcpA.call('ontowick_rag_reference', { reference: itemA!.reference });
  const openedB = await mcpB.call('ontowick_rag_reference', { reference: itemB!.reference });
  assert.match(texts(openedA.result.structuredContent), /最多超收 5%/);
  assert.doesNotMatch(texts(openedA.result.structuredContent), /最多超收 10%/);
  assert.match(texts(openedB.result.structuredContent), /最多超收 10%/);
  assert.doesNotMatch(texts(openedB.result.structuredContent), /最多超收 5%/);
});

test('新知识入库但部署未生效时普通读者仍用旧版，候选可预查新版', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const noticeA = join(site.workspace, 'deploy-a.json');
  writeJson(noticeA, deploymentNotice(receiptOld, 'customer-a', 1));
  const deployedA = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA });
  assert.equal(deployedA.status, 'completed', texts(deployedA));

  const revised = '<!-- product-docs:begin body -->\n普通仓允许超收时，按订单累计数量验收，最多超收 10%，按件向下取整。\n<!-- product-docs:end body -->\n';
  await site.republishVersion(claims[0], revised, newVersion);
  const publishedNew = await site.publish();
  const receiptNew = join(site.project, publishedNew.receipt);

  const policyA = join(site.workspace, 'policy-a.json');
  const policyPreview = join(site.workspace, 'policy-preview.json');
  const stateA = join(site.workspace, 'state-a.json');
  writeJson(policyA, policyFor(receiptOld, 'clerk-a', 'customer-a'));
  writeJson(policyPreview, { ...policyFor(receiptNew, 'preview-host', 'customer-b'), deployment: undefined });
  writeJson(stateA, deployedA.record);

  const mcpA = await connect(t, receiptOld, 'key-reader', policyA, stateA);
  const foundA = await searchAll(mcpA, questions[claims[0]]);
  assert.match(texts(foundA), /最多超收 5%/);
  assert.doesNotMatch(texts(foundA), /最多超收 10%/);

  const preview = await connect(t, receiptNew, 'key-reader', policyPreview);
  const foundPreview = await searchAll(preview, questions[claims[0]]);
  assert.match(texts(foundPreview), /最多超收 10%/);
  assert.doesNotMatch(texts(foundPreview), /最多超收 5%/);
});

test('未通过真实检索确认时拒绝切换，普通读者保持原部署版本', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const noticeA = join(site.workspace, 'deploy-a.json');
  writeJson(noticeA, deploymentNotice(receiptOld, 'customer-a', 1));
  assert.equal((await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA })).status, 'completed');

  const revised = '<!-- product-docs:begin body -->\n普通仓允许超收时，按订单累计数量验收，最多超收 10%，按件向下取整。\n<!-- product-docs:end body -->\n';
  await site.republishVersion(claims[0], revised, newVersion);
  const publishedNew = await site.publish();
  const receiptNew = join(site.project, publishedNew.receipt);
  remote.setMissRetrieve(true);
  const noticeB = join(site.workspace, 'deploy-b.json');
  writeJson(noticeB, deploymentNotice(receiptNew, 'customer-a', 2));
  const rejected = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeB });
  assert.equal(rejected.status, 'blocked', texts(rejected));
  remote.setMissRetrieve(false);

  const policyA = join(site.workspace, 'policy-a.json');
  const stateA = join(site.workspace, 'state-a.json');
  writeJson(policyA, policyFor(receiptOld, 'clerk-a', 'customer-a'));
  writeJson(stateA, deploymentNotice(receiptOld, 'customer-a', 1));
  const mcpA = await connect(t, receiptOld, 'key-reader', policyA, stateA);
  const foundA = await searchAll(mcpA, questions[claims[0]]);
  assert.match(texts(foundA), /最多超收 5%/);
  assert.doesNotMatch(texts(foundA), /最多超收 10%/);

  const policyBoundNew = join(site.workspace, 'policy-bound-new.json');
  writeJson(policyBoundNew, policyFor(receiptNew, 'clerk-a', 'customer-a'));
  const unbound = await connect(t, receiptNew, 'key-reader', policyBoundNew)
    .then(mcp => mcp.call('ontowick_rag_search', { question: questions[claims[0]] }))
    .catch((error: Error) => ({ error: error.message }));
  assert.doesNotMatch(texts(unbound), /最多超收 10%/);
  const policyPreview = join(site.workspace, 'policy-preview.json');
  writeJson(policyPreview, { ...policyFor(receiptNew, 'preview-host', 'customer-a'), deployment: undefined });
  const preview = await connect(t, receiptNew, 'key-reader', policyPreview);
  const foundPreview = await searchAll(preview, questions[claims[0]]);
  assert.match(texts(foundPreview), /最多超收 10%/);
});

test('重复投递不增状态，过期与乱序部署通知不引起版本倒退', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const noticeA = join(site.workspace, 'deploy-a.json');
  writeJson(noticeA, deploymentNotice(receiptOld, 'customer-a', 1));
  const first = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA });
  assert.equal(first.status, 'completed', texts(first));
  const duplicate = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA });
  assert.equal(duplicate.status, 'completed', texts(duplicate));
  assert.equal(duplicate.sequence, 1);

  const revised = '<!-- product-docs:begin body -->\n普通仓允许超收时，按订单累计数量验收，最多超收 10%，按件向下取整。\n<!-- product-docs:end body -->\n';
  await site.republishVersion(claims[0], revised, newVersion);
  const publishedNew = await site.publish();
  const receiptNew = join(site.project, publishedNew.receipt);
  const skipped = join(site.workspace, 'deploy-skip.json');
  writeJson(skipped, deploymentNotice(receiptNew, 'customer-a', 3));
  const outOfOrder = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: skipped });
  assert.equal(outOfOrder.status, 'blocked', texts(outOfOrder));

  const noticeNext = join(site.workspace, 'deploy-next.json');
  writeJson(noticeNext, deploymentNotice(receiptNew, 'customer-a', 2));
  const advanced = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeNext });
  assert.equal(advanced.status, 'completed', texts(advanced));
  assert.equal(advanced.sequence, 2);

  const stale = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA });
  assert.equal(stale.status, 'blocked', texts(stale));

  const policyA = join(site.workspace, 'policy-a.json');
  const stateA = join(site.workspace, 'state-a.json');
  writeJson(policyA, policyFor(receiptNew, 'clerk-a', 'customer-a'));
  writeJson(stateA, advanced.record);
  const mcpA = await connect(t, receiptNew, 'key-reader', policyA, stateA);
  const foundA = await searchAll(mcpA, questions[claims[0]]);
  assert.match(texts(foundA), /最多超收 10%/);
  assert.doesNotMatch(texts(foundA), /最多超收 5%/);
});

test('产品先升级但知识未就绪时受影响结论待核，其他有据规则仍可查', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const noticeA = join(site.workspace, 'deploy-a.json');
  writeJson(noticeA, deploymentNotice(receiptOld, 'customer-a', 1));
  const deployedA = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA });
  assert.equal(deployedA.status, 'completed', texts(deployedA));
  const oldEntries = readFileSync(join(site.project, publishedOld.directory, 'entries.jsonl'), 'utf8')
    .trim().split('\n').map(row => JSON.parse(row) as { id: string; text: string; reference: string });
  const held = oldEntries.find(item => item.text.includes('最多超收 5%'))!.id;

  const upgrade = join(site.workspace, 'deploy-upgrade.json');
  writeJson(upgrade, { ...deploymentNotice(receiptOld, 'customer-a', 2), runtime_version: newVersion, held: [held] });
  const deployedUpgrade = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: upgrade });
  assert.equal(deployedUpgrade.status, 'completed', texts(deployedUpgrade));

  const policyA = join(site.workspace, 'policy-a.json');
  const stateA = join(site.workspace, 'state-a.json');
  writeJson(policyA, { ...policyFor(receiptOld, 'clerk-a', 'customer-a'), product_version: newVersion });
  writeJson(stateA, deployedUpgrade.record);
  const mcpA = await connect(t, receiptOld, 'key-reader', policyA, stateA);
  const affected = await searchAll(mcpA, questions[claims[0]]);
  assert.doesNotMatch(texts(affected), /最多超收 5%/);
  assert.match(texts(affected), /pending|待核|unknown/);
  const kept = await searchAll(mcpA, questions[claims[1]]);
  assert.match(texts(kept), /必须先选定可用货架位置/);
});

test('授权回滚切回旧规则，并按当前权限排除已撤回正文', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const noticeA = join(site.workspace, 'deploy-a.json');
  writeJson(noticeA, deploymentNotice(receiptOld, 'customer-a', 1));
  assert.equal((await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA })).status, 'completed');

  const revised = '<!-- product-docs:begin body -->\n普通仓允许超收时，按订单累计数量验收，最多超收 10%，按件向下取整。\n<!-- product-docs:end body -->\n';
  await site.republishVersion(claims[0], revised, newVersion);
  const publishedNew = await site.publish();
  const receiptNew = join(site.project, publishedNew.receipt);
  const noticeNew = join(site.workspace, 'deploy-new.json');
  writeJson(noticeNew, deploymentNotice(receiptNew, 'customer-a', 2));
  assert.equal((await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeNew })).status, 'completed');

  const unauthorized = join(site.workspace, 'rollback-denied.json');
  writeJson(unauthorized, { ...deploymentNotice(receiptOld, 'customer-a', 3), kind: 'rollback' });
  const deniedRollback = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: unauthorized });
  assert.equal(deniedRollback.status, 'blocked', texts(deniedRollback));

  const current = JSON.parse(readFileSync(join(site.project, '.product-docs/rag-distribution.json'), 'utf8'));
  writeFileSync(join(site.project, '.product-docs/rag-distribution.json'), JSON.stringify({
    ...current, items: current.items.filter((item: { target: string }) => item.target !== claims[1]), withdrawn: [claims[1]],
  }));
  const rollback = join(site.workspace, 'rollback.json');
  writeJson(rollback, deploymentNotice(receiptOld, 'customer-a', 3, 'rollback'));
  const rolled = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: rollback });
  assert.equal(rolled.status, 'completed', texts(rolled));
  assert.equal(rolled.product_version, oldVersion);

  const policyA = join(site.workspace, 'policy-a.json');
  const stateA = join(site.workspace, 'state-a.json');
  writeJson(policyA, { ...policyFor(receiptOld, 'clerk-a', 'customer-a'), permissionVersion: '9' });
  writeJson(stateA, rolled.record);
  const mcpA = await connect(t, receiptOld, 'key-reader', policyA, stateA);
  const found = await searchAll(mcpA, questions[claims[0]]);
  assert.match(texts(found), /最多超收 5%/);
  assert.doesNotMatch(texts(found), /最多超收 10%/);
  const item = found.flatMap(page => (page as { items: { text: string; reference: string }[] }).items)
    .find(entry => entry.text.includes('最多超收 5%'));
  const opened = await mcpA.call('ontowick_rag_reference', { reference: item!.reference });
  assert.match(texts(opened.result.structuredContent), /最多超收 5%/);
  const withdrawn = await searchAll(mcpA, questions[claims[1]]);
  assert.doesNotMatch(texts(withdrawn), /必须先选定可用货架位置/);

  writeJson(policyA, { ...policyFor(receiptOld, 'clerk-a', 'customer-a'), permissionVersion: '1', releases: [] });
  const revoked = await mcpA.call('ontowick_rag_search', { question: questions[claims[0]] });
  assert.doesNotMatch(texts(revoked), /最多超收 5%/);
});

test('同一可信通知文件换入未确认或过期通知后读者仍只使用已接受部署', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const notice = join(site.workspace, 'deploy-live.json');
  writeJson(notice, deploymentNotice(receiptOld, 'customer-a', 1));
  const deployedOld = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice });
  assert.equal(deployedOld.status, 'completed', texts(deployedOld));

  const revised = '<!-- product-docs:begin body -->\n普通仓允许超收时，按订单累计数量验收，最多超收 10%，按件向下取整。\n<!-- product-docs:end body -->\n';
  await site.republishVersion(claims[0], revised, newVersion);
  const publishedNew = await site.publish();
  const receiptNew = join(site.project, publishedNew.receipt);

  writeJson(notice, deploymentNotice(receiptNew, 'customer-a', 2));
  const policyNew = join(site.workspace, 'policy-unconfirmed.json');
  writeJson(policyNew, policyFor(receiptNew, 'clerk-a', 'customer-a'));
  const leaked = await connect(t, receiptNew, 'key-reader', policyNew, notice)
    .then(mcp => mcp.call('ontowick_rag_search', { question: questions[claims[0]] }))
    .catch((error: Error) => ({ error: error.message }));
  assert.doesNotMatch(texts(leaked), /最多超收 10%/);

  const policyOld = join(site.workspace, 'policy-old.json');
  writeJson(policyOld, policyFor(receiptOld, 'clerk-a', 'customer-a'));
  const kept = await connect(t, receiptOld, 'key-reader', policyOld, notice);
  const foundOld = await searchAll(kept, questions[claims[0]]);
  assert.match(texts(foundOld), /最多超收 5%/);
  assert.doesNotMatch(texts(foundOld), /最多超收 10%/);

  writeJson(notice, deploymentNotice(receiptNew, 'customer-a', 2));
  const deployedNew = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice });
  assert.equal(deployedNew.status, 'completed', texts(deployedNew));
  writeJson(notice, deploymentNotice(receiptOld, 'customer-a', 1));
  writeJson(policyOld, policyFor(receiptOld, 'clerk-a', 'customer-a'));
  const rolledBack = await connect(t, receiptOld, 'key-reader', policyOld, notice)
    .then(mcp => mcp.call('ontowick_rag_search', { question: questions[claims[0]] }))
    .catch((error: Error) => ({ error: error.message }));
  assert.doesNotMatch(texts(rolledBack), /最多超收 5%/);
});

test('未单独授权时 activate 不能回到过去版本，撤回清单异常时失败关闭', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const notice = join(site.workspace, 'deploy-live.json');
  writeJson(notice, deploymentNotice(receiptOld, 'customer-a', 1));
  assert.equal((await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice })).status, 'completed');

  const revised = '<!-- product-docs:begin body -->\n普通仓允许超收时，按订单累计数量验收，最多超收 10%，按件向下取整。\n<!-- product-docs:end body -->\n';
  await site.republishVersion(claims[0], revised, newVersion);
  const publishedNew = await site.publish();
  const receiptNew = join(site.project, publishedNew.receipt);
  writeJson(notice, deploymentNotice(receiptNew, 'customer-a', 2));
  assert.equal((await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice })).status, 'completed');

  writeJson(notice, deploymentNotice(receiptOld, 'customer-a', 3));
  const sneaky = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice });
  assert.equal(sneaky.status, 'blocked', texts(sneaky));
  writeJson(notice, deploymentNotice(receiptNew, 'customer-a', 2));

  const policy = join(site.workspace, 'policy-a.json');
  writeJson(policy, policyFor(receiptNew, 'clerk-a', 'customer-a'));
  const distribution = JSON.parse(readFileSync(join(site.project, '.product-docs/rag-distribution.json'), 'utf8'));
  writeFileSync(join(site.project, '.product-docs/rag-distribution.json'), '{');
  const broken = await connect(t, receiptNew, 'key-reader', policy, notice)
    .then(mcp => mcp.call('ontowick_rag_search', { question: questions[claims[0]] }))
    .catch((error: Error) => ({ error: error.message }));
  assert.doesNotMatch(texts(broken), /最多超收 10%/);
  writeFileSync(join(site.project, '.product-docs/rag-distribution.json'), JSON.stringify({ ...distribution, withdrawn: 'bad' }));
  const malformed = await connect(t, receiptNew, 'key-reader', policy, notice)
    .then(mcp => mcp.call('ontowick_rag_search', { question: questions[claims[0]] }))
    .catch((error: Error) => ({ error: error.message }));
  assert.doesNotMatch(texts(malformed), /最多超收 10%/);
});

test('运行版本已切换但未给出待核范围时不放出旧规则', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const notice = join(site.workspace, 'deploy-live.json');
  writeJson(notice, deploymentNotice(receiptOld, 'customer-a', 1));
  assert.equal((await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice })).status, 'completed');
  writeJson(notice, { ...deploymentNotice(receiptOld, 'customer-a', 2), runtime_version: newVersion });
  const upgraded = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice });
  assert.equal(upgraded.status, 'completed', texts(upgraded));
  const policy = join(site.workspace, 'policy-a.json');
  writeJson(policy, { ...policyFor(receiptOld, 'clerk-a', 'customer-a'), product_version: newVersion });
  const mcp = await connect(t, receiptOld, 'key-reader', policy, notice);
  const found = await searchAll(mcp, questions[claims[0]]);
  assert.doesNotMatch(texts(found), /最多超收 5%/);
  const other = await searchAll(mcp, questions[claims[1]]);
  assert.doesNotMatch(texts(other), /必须先选定可用货架位置/);
});

test('部署身份 a-seen 不与其他客户历史文件冲突，待核列表须命中已确认回执', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const site = warehouse(t, remote.endpoint, 'warehouse-demo', 'ds-shared');
  remote.grant('key-reader', 'ds-shared');
  const publishedOld = await site.publish();
  const receiptOld = join(site.project, publishedOld.receipt);
  const noticeA = join(site.workspace, 'deploy-a.json');
  writeJson(noticeA, deploymentNotice(receiptOld, 'a', 1));
  assert.equal((await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA })).status, 'completed');
  const noticeSeen = join(site.workspace, 'deploy-a-seen.json');
  writeJson(noticeSeen, deploymentNotice(receiptOld, 'a-seen', 1));
  const deployedSeen = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeSeen });
  assert.equal(deployedSeen.status, 'completed', texts(deployedSeen));
  assert.equal(deployedSeen.deployment, 'a-seen');
  const acceptedA = JSON.parse(readFileSync(join(site.project, '.product-docs/exports/rag-deploy-a.json'), 'utf8'));
  assert.equal(acceptedA.deployment, 'a');
  const policyA = join(site.workspace, 'policy-a.json');
  writeJson(policyA, policyFor(receiptOld, 'clerk-a', 'a'));
  const stillA = await connect(t, receiptOld, 'key-reader', policyA, noticeA);
  const foundA = await searchAll(stillA, questions[claims[0]]);
  assert.match(texts(foundA), /最多超收 5%/);

  writeJson(noticeA, { ...deploymentNotice(receiptOld, 'a', 2), runtime_version: newVersion,
    held: ['rule-ffffffffffffffffffffffffffffffff'] });
  const bogus = await site.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: noticeA });
  assert.equal(bogus.status, 'blocked', texts(bogus));
  const stillAccepted = JSON.parse(readFileSync(join(site.project, '.product-docs/exports/rag-deploy-a.json'), 'utf8'));
  assert.equal(stillAccepted.sequence, 1);
  writeJson(policyA, policyFor(receiptOld, 'clerk-a', 'a'));
  const unchanged = await connect(t, receiptOld, 'key-reader', policyA, noticeA);
  const found = await searchAll(unchanged, questions[claims[0]]);
  assert.match(texts(found), /最多超收 5%/);

  writeFileSync(join(site.project, '.product-docs/exports/rag-deploy-a.json'), JSON.stringify({
    ...stillAccepted, runtime_version: newVersion, held: ['rule-ffffffffffffffffffffffffffffffff'],
  }));
  writeJson(noticeA, { ...deploymentNotice(receiptOld, 'a', 1), runtime_version: newVersion,
    held: ['rule-ffffffffffffffffffffffffffffffff'] });
  writeJson(policyA, { ...policyFor(receiptOld, 'clerk-a', 'a'), product_version: newVersion });
  const leaked = await connect(t, receiptOld, 'key-reader', policyA, noticeA);
  const heldMiss = await searchAll(leaked, questions[claims[0]]);
  assert.doesNotMatch(texts(heldMiss), /最多超收 5%/);
});
