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
const entry = process.env.RG03_ENTRY ?? path('../src/index.ts');
const maintainerKey = 'rg03-maintainer-key';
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
  let leak = false;
  let holdRetrieval: (() => Promise<void>) | undefined;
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
    if (url.pathname === '/api/v1/retrieval' && !allowed(request.headers.authorization, dataset) && !leak) return send(109);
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
      if (holdRetrieval) {
        const hold = holdRetrieval;
        holdRetrieval = undefined;
        await hold();
      }
      const requested = Array.isArray(body.dataset_ids) ? body.dataset_ids.map(String) : [];
      const documentIds = Array.isArray(body.document_ids) ? body.document_ids.map(String) : [];
      const own = (requested.length ? requested : [...datasets.keys()])
        .filter(id => allowed(request.headers.authorization, id) || leak)
        .flatMap(id => [...(datasets.get(id)?.values() ?? [])]
          .filter(doc => !documentIds.length || documentIds.includes(doc.id))
          .flatMap(doc => doc.chunks.map(chunk => ({ content: chunk.content, dataset_id: id, document_id: doc.id }))));
      const extra = leak ? [...datasets.entries()].filter(([id]) => !requested.includes(id)).flatMap(([id, store]) =>
        [...store.values()].flatMap(doc => doc.chunks.map(chunk => ({ content: chunk.content, dataset_id: id, document_id: doc.id })))) : [];
      const size = Number.isSafeInteger(body.page_size) && (body.page_size as number) > 0 ? body.page_size as number : 5;
      const page = Number.isSafeInteger(body.page) && (body.page as number) > 0 ? body.page as number : 1;
      return send(0, { chunks: [...own, ...extra].slice((page - 1) * size, page * size) });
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
    setLeak(value: boolean) { leak = value; },
    holdNextRetrieval(handler: () => Promise<void>) { holdRetrieval = handler; },
    remaining(dataset: string) {
      return [...(datasets.get(dataset)?.values() ?? [])].reduce((sum, doc) => sum + doc.chunks.length, 0);
    },
    addUnmanaged(dataset: string, content: string) {
      const doc = [...(datasets.get(dataset)?.values() ?? [])][0];
      if (!doc) throw new Error('缺少受管文档');
      doc.chunks.push({ id: 'chunk' + next++, content });
    },
  };
}

function warehouse(t: TestContext, endpoint: string, projectName: string, role: string, overage: string, dataset: string) {
  const prepared = JSON.parse(execFileSync(process.execPath,
    [path('../fixtures/rg-03/prepare.mjs'), entry, projectName, role, overage], { encoding: 'utf8' }));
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
  const authorize = (nextDigest = digest, nextItems = items, revision = binding.revision) => {
    const grant = { ...binding, purpose: 'rag', revision, digest: nextDigest, records,
      items: nextItems.map((item: object) => ({ ...item, images: [] })) };
    write('.product-docs/selection-grants.json', { grants: [original, grant] });
    write('.product-docs/inputs/select.json', { ...binding, purpose: 'rag', revision, targets: claims });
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
  const republishText = async (target: string, text: string) => {
    const current = await cli(['knowledge', 'read']);
    const documents = current.documents.map((doc: { id: string; markdown: string }) => ({
      id: doc.id, draft_path: null,
      proposed: doc.id === items.find((item: { target: string }) => item.target === target).document ? text : doc.markdown,
    }));
    const submission = 'revise-' + target.slice(-4);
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
    authorize(accepted.digest, nextItems, accepted.revision);
    return { digest: accepted.digest as string, revision: accepted.revision as number };
  };
  return { project, workspace: prepared.workspace as string, cli, publish, republishText, digest, role, projectName, dataset };
}

function policyFor(receipt: string, subject: string, permissionVersion = '1') {
  const directory = dirname(receipt);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  return {
    subject, permissionVersion, project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexed.knowledge_revision,
    releases: [{ seal: indexed.seal, manifest_digest: indexed.manifest_digest, dataset: indexed.dataset, document: indexed.document }],
  };
}

function withdrawnFor(receipt: string, subject: string, permissionVersion = '1') {
  const current = policyFor(receipt, subject, permissionVersion);
  return { ...current, releases: [], withdrawn: current.releases };
}

async function connect(t: TestContext, receipt: string, key: string, policyFile: string) {
  const child = spawn(process.execPath, [entry, 'mcp', '--rag-release', receipt], {
    env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: key, ONTOWICK_QUERY_POLICY_FILE: policyFile, ONTOWICK_MCP_POLICY: undefined },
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
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'rg03', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    list: () => request('tools/list', {}),
    call: (name: string, args: object) => request('tools/call', { name, arguments: args }),
  };
}

function writePolicy(file: string, value: unknown) {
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

test('两个项目和不同岗位只返回当前获准内容，提问不能扩大范围', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const clerkA = warehouse(t, remote.endpoint, 'warehouse-a', '仓管员', '5', 'ds-a-clerk');
  const leadA = warehouse(t, remote.endpoint, 'warehouse-a', '主管', '5', 'ds-a-lead');
  const clerkB = warehouse(t, remote.endpoint, 'warehouse-b', '仓管员', '8', 'ds-b-clerk');
  remote.grant('key-a-clerk', 'ds-a-clerk');
  remote.grant('key-a-lead', 'ds-a-lead');
  remote.grant('key-b-clerk', 'ds-b-clerk');
  const publishedA = await clerkA.publish();
  const publishedLead = await leadA.publish();
  const publishedB = await clerkB.publish();
  const receiptA = join(clerkA.project, publishedA.receipt);
  const receiptLead = join(leadA.project, publishedLead.receipt);
  const receiptB = join(clerkB.project, publishedB.receipt);
  const policyA = join(clerkA.workspace, 'policy.json');
  const policyLead = join(leadA.workspace, 'policy.json');
  const policyB = join(clerkB.workspace, 'policy.json');
  writePolicy(policyA, policyFor(receiptA, 'clerk-a'));
  writePolicy(policyLead, policyFor(receiptLead, 'lead-a'));
  writePolicy(policyB, policyFor(receiptB, 'clerk-b'));

  const mcpA = await connect(t, receiptA, 'key-a-clerk', policyA);
  const listed = await mcpA.list();
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ['ontowick_rag_reference', 'ontowick_rag_search']);
  const found = await searchAll(mcpA, questions[claims[0]]);
  const data = found[0] as { status: string; items: { text: string; reference: string; conditions: string[] }[] };
  assert.equal(data.status, 'completed', texts(found));
  assert.match(texts(found), /最多超收 5%/);
  assert.doesNotMatch(texts(found), /最多超收 8%|主管复核|key-a-clerk|rg03-maintainer|agreement\.md|claim_/);
  const overage = found.flatMap(page => (page as { items: { text: string; reference: string; conditions: string[] }[] }).items)
    .find(item => item.text.includes('最多超收 5%'));
  assert.ok(overage?.conditions.some(item => item.includes('最多超收 5%')));
  assert.match(overage!.reference, /^manual\.md#rule-[a-f0-9]{32}$/);
  const opened = await mcpA.call('ontowick_rag_reference', { reference: overage!.reference });
  assert.match(texts(opened.result.structuredContent), /最多超收 5%/);
  const expanded = await mcpA.call('ontowick_rag_search', { question: questions[claims[0]], dataset_ids: ['ds-b-clerk'] });
  assert.ok(expanded.error, texts(expanded));
  const empty = await mcpA.call('ontowick_rag_search', { question: '' });
  assert.ok(empty.error, texts(empty));

  const mcpLead = await connect(t, receiptLead, 'key-a-lead', policyLead);
  const lead = await searchAll(mcpLead, questions[claims[0]]);
  assert.match(texts(lead), /主管复核/);
  assert.doesNotMatch(texts(lead), /最多超收 8%/);

  const mcpB = await connect(t, receiptB, 'key-b-clerk', policyB);
  const other = await searchAll(mcpB, questions[claims[0]]);
  assert.match(texts(other), /最多超收 8%/);
  assert.doesNotMatch(texts(other), /最多超收 5%/);

  writePolicy(policyA, { ...policyFor(receiptA, 'clerk-a'), role: '主管' });
  const impersonated = await mcpA.call('ontowick_rag_search', { question: questions[claims[0]] });
  assert.doesNotMatch(texts(impersonated), /最多超收 5%|主管复核/);
  writePolicy(policyA, { ...policyFor(receiptA, 'clerk-a'), releases: [] });
  const emptied = await mcpA.list();
  assert.deepEqual(emptied.result.tools, []);
});

test('撤权后旧连接、续页和旧引用立即失效，其他读者保持正常', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const clerkA = warehouse(t, remote.endpoint, 'warehouse-a', '仓管员', '5', 'ds-a-clerk');
  const clerkB = warehouse(t, remote.endpoint, 'warehouse-b', '仓管员', '8', 'ds-b-clerk');
  remote.grant('key-a-clerk', 'ds-a-clerk');
  remote.grant('key-b-clerk', 'ds-b-clerk');
  remote.setLeak(true);
  const publishedA = await clerkA.publish();
  const publishedB = await clerkB.publish();
  const receiptA = join(clerkA.project, publishedA.receipt);
  const receiptB = join(clerkB.project, publishedB.receipt);
  const policyA = join(clerkA.workspace, 'policy.json');
  const policyB = join(clerkB.workspace, 'policy.json');
  writePolicy(policyA, policyFor(receiptA, 'clerk-a', '7'));
  writePolicy(policyB, policyFor(receiptB, 'clerk-b', '3'));
  const mcpA = await connect(t, receiptA, 'key-a-clerk', policyA);
  const first = await mcpA.call('ontowick_rag_search', { question: '收货' });
  assert.equal(first.result.structuredContent.status, 'completed', texts(first));
  assert.equal(first.result.structuredContent.items.length, 2, texts(first));
  assert.equal(typeof first.result.structuredContent.next_cursor, 'string', texts(first));
  const cursor = first.result.structuredContent.next_cursor as string;
  const continued = await mcpA.call('ontowick_rag_search', { question: '收货', cursor });
  assert.equal(continued.result.structuredContent.status, 'completed', texts(continued));
  const reference = first.result.structuredContent.items[0].reference;
  const mcpB = await connect(t, receiptB, 'key-b-clerk', policyB);
  const stillAllowed = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(stillAllowed.code, 'RAG_CLEANUP_STILL_AUTHORIZED', texts(stillAllowed));
  assert.ok(remote.remaining('ds-a-clerk') > 0);
  writePolicy(policyA, { ...policyFor(receiptA, 'clerk-a', '8'), releases: [] });
  const listed = await mcpA.list();
  assert.deepEqual(listed.result.tools, []);
  const denied = await mcpA.call('ontowick_rag_search', { question: '收货', cursor });
  assert.doesNotMatch(texts(denied), /最多超收 5%/);
  const staleRef = await mcpA.call('ontowick_rag_reference', { reference });
  assert.doesNotMatch(texts(staleRef), /最多超收 5%/);
  const kept = await searchAll(mcpB, questions[claims[0]]);
  assert.match(texts(kept), /最多超收 8%/);
  assert.ok(remote.remaining('ds-a-clerk') > 0);
  const emptyRead = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(emptyRead.code, 'RAG_CLEANUP_NOT_WITHDRAWN', texts(emptyRead));
  writePolicy(policyA, withdrawnFor(receiptA, 'clerk-a', '8'));
  const pending = await clerkA.cli(['rag', 'status'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(pending.cleanup, 'pending', texts(pending));
  assert.equal(pending.access, 'revoked', texts(pending));
  assert.equal(pending.permission_version, '8');
  assert.doesNotMatch(texts(pending), /key-a-clerk|rg03-maintainer/);
  const crossed = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyB });
  assert.equal(crossed.code, 'RAG_CLEANUP_NOT_WITHDRAWN', texts(crossed));
  assert.ok(remote.remaining('ds-a-clerk') > 0);
  rmSync(policyA);
  const missing = await mcpA.call('ontowick_rag_search', { question: questions[claims[0]] });
  assert.doesNotMatch(texts(missing), /最多超收 5%/);
  const unavailable = await clerkA.cli(['rag', 'status'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(unavailable.cleanup, 'pending', texts(unavailable));
  assert.equal(unavailable.access, 'unconfirmed', texts(unavailable));
  const blockedCleanup = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(blockedCleanup.code, 'RAG_CLEANUP_UNCONFIRMED', texts(blockedCleanup));
  assert.ok(remote.remaining('ds-a-clerk') > 0);
  writePolicy(policyA, withdrawnFor(receiptA, 'clerk-a', '8'));
  remote.addUnmanaged('ds-a-clerk', '独立文档分块');
  const cleaned = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(cleaned.remaining, 0, texts(cleaned));
  const done = await clerkA.cli(['rag', 'status'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(done.cleanup, 'completed', texts(done));
  assert.equal(done.remaining, 0);
  assert.equal(remote.remaining('ds-a-clerk'), 1);
  assert.ok(remote.remaining('ds-b-clerk') > 0);
});

test('省略宿主授权或冒用其他库凭据时不能启动或读到资料', { timeout: 90000 }, async t => {
  const remote = await ragflow(t);
  const clerkA = warehouse(t, remote.endpoint, 'warehouse-a', '仓管员', '5', 'ds-a-clerk');
  const clerkB = warehouse(t, remote.endpoint, 'warehouse-b', '仓管员', '8', 'ds-b-clerk');
  remote.grant('key-a-clerk', 'ds-a-clerk');
  remote.grant('key-b-clerk', 'ds-b-clerk');
  const publishedA = await clerkA.publish();
  await clerkB.publish();
  const receiptA = join(clerkA.project, publishedA.receipt);
  const started = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [entry, 'mcp', '--rag-release', receiptA], {
      env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: 'key-a-clerk' },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stderr }));
    child.stdin.end();
  });
  assert.equal(started.code, 1);
  assert.match(started.stderr, /受信宿主授权/);
  const policyA = join(clerkA.workspace, 'policy.json');
  writePolicy(policyA, policyFor(receiptA, 'clerk-a'));
  const crossed = await connect(t, receiptA, 'key-b-clerk', policyA);
  const leaked = await crossed.call('ontowick_rag_search', { question: questions[claims[0]] });
  assert.doesNotMatch(texts(leaked), /最多超收 5%|最多超收 8%/);
});

test('清理只接受与当前回执精确匹配的明确撤回', { timeout: 180000 }, async t => {
  const remote = await ragflow(t);
  const clerkA = warehouse(t, remote.endpoint, 'warehouse-a', '仓管员', '5', 'ds-a-clerk');
  const clerkOther = warehouse(t, remote.endpoint, 'warehouse-a', '仓管员', '5', 'ds-a-other');
  remote.grant('key-a-clerk', 'ds-a-clerk');
  remote.grant('key-a-other', 'ds-a-other');
  const publishedA = await clerkA.publish();
  const publishedOther = await clerkOther.publish();
  const receiptA = join(clerkA.project, publishedA.receipt);
  const receiptOther = join(clerkOther.project, publishedOther.receipt);
  const policyA = join(clerkA.workspace, 'policy.json');
  writePolicy(policyA, policyFor(receiptA, 'clerk-a'));
  const allowed = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(allowed.code, 'RAG_CLEANUP_STILL_AUTHORIZED', texts(allowed));
  writePolicy(policyA, { ...policyFor(receiptA, 'clerk-a', '2'), withdrawn: policyFor(receiptA, 'clerk-a', '2').releases });
  const stillAllowed = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(stillAllowed.code, 'RAG_CLEANUP_STILL_AUTHORIZED', texts(stillAllowed));
  writePolicy(policyA, { ...policyFor(receiptA, 'clerk-a', '2'), releases: [] });
  const empty = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(empty.code, 'RAG_CLEANUP_NOT_WITHDRAWN', texts(empty));
  writePolicy(policyA, { ...withdrawnFor(receiptA, 'clerk-a', '2'), withdrawn: withdrawnFor(receiptOther, 'clerk-a', '2').withdrawn });
  const otherDataset = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(otherDataset.code, 'RAG_CLEANUP_NOT_WITHDRAWN', texts(otherDataset));
  const oldWithdrawn = withdrawnFor(receiptA, 'clerk-a', '2');
  const revised = '<!-- product-docs:begin body -->\n普通仓允许超收时，按订单累计数量验收，最多超收 6%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await clerkA.republishText(claims[0], revised);
  assert.equal(next.revision, 2);
  const republished = await clerkA.publish();
  const receiptNext = join(clerkA.project, republished.receipt);
  writePolicy(policyA, oldWithdrawn);
  const later = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(later.code, 'RAG_CLEANUP_NOT_WITHDRAWN', texts(later));
  assert.ok(remote.remaining('ds-a-clerk') > 0);
  writePolicy(policyA, withdrawnFor(receiptNext, 'clerk-a', '3'));
  const cleaned = await clerkA.cli(['rag', 'cleanup', '--yes'], { ONTOWICK_QUERY_POLICY_FILE: policyA });
  assert.equal(cleaned.remaining, 0, texts(cleaned));
  assert.ok(remote.remaining('ds-a-other') > 0);
});

test('检索期间授权变化时丢弃本次内容，合法读者保持正常', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const clerkA = warehouse(t, remote.endpoint, 'warehouse-a', '仓管员', '5', 'ds-a-clerk');
  const clerkB = warehouse(t, remote.endpoint, 'warehouse-b', '仓管员', '8', 'ds-b-clerk');
  remote.grant('key-a-clerk', 'ds-a-clerk');
  remote.grant('key-b-clerk', 'ds-b-clerk');
  const publishedA = await clerkA.publish();
  const publishedB = await clerkB.publish();
  const receiptA = join(clerkA.project, publishedA.receipt);
  const receiptB = join(clerkB.project, publishedB.receipt);
  const policyA = join(clerkA.workspace, 'policy.json');
  const policyB = join(clerkB.workspace, 'policy.json');
  writePolicy(policyA, policyFor(receiptA, 'clerk-a', '4'));
  writePolicy(policyB, policyFor(receiptB, 'clerk-b', '3'));
  const mcpA = await connect(t, receiptA, 'key-a-clerk', policyA);
  const mcpB = await connect(t, receiptB, 'key-b-clerk', policyB);
  let resume: (() => void) | undefined;
  let started: (() => void) | undefined;
  const began = new Promise<void>(resolve => { started = resolve; });
  remote.holdNextRetrieval(async () => {
    started!();
    await new Promise<void>(resolve => { resume = resolve; });
  });
  const pending = mcpA.call('ontowick_rag_search', { question: questions[claims[0]] });
  await began;
  writePolicy(policyA, { ...policyFor(receiptA, 'clerk-a', '5'), releases: [] });
  resume!();
  const discarded = await pending;
  assert.doesNotMatch(texts(discarded), /最多超收 5%/);
  const kept = await searchAll(mcpB, questions[claims[0]]);
  assert.match(texts(kept), /最多超收 8%/);
});
