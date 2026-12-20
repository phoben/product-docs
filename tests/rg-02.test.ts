import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const entry = process.env.RG02_ENTRY ?? path('../src/index.ts');
const apiKey = 'rg02-test-key';
const firstThree = [
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003',
];
const fourth = 'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0004';
const titles: Record<string, string> = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': '普通仓收货上限',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': '签发上架须先选位',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': '收货数量按件取整',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0004': '超上限暂缓确认',
};
const questions: Record<string, string> = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': '最多能多收多少货？',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': '没选货位可以先派上架任务吗？',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': '不足一件的尾数怎么算？',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0004': '货到多了还没核完怎么办？',
};

type Chunk = { id: string; content: string; available: boolean };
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
  const docs = new Map<string, Doc>();
  const posted: string[] = [];
  let holdIndex = false;
  let holdMatch = '';
  let holdRetrieve = false;
  let retrieveDelay = 0;
  let offline = false;
  let next = 1;
  const server = createServer(async (request, response) => {
    const send = (code: number, data?: unknown) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data === undefined ? { code } : { code, data }));
    };
    if (offline) {
      request.destroy();
      return;
    }
    if (request.headers.authorization !== 'Bearer ' + apiKey) return send(109);
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const bodyText = request.method === 'GET' ? '' : await readBody(request);
    const body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {};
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
        return send(0, { chunks: doc.chunks.map(chunk => ({ id: chunk.id, content: chunk.content, available: chunk.available })),
          total: doc.chunks.length });
      }
      if (request.method === 'POST') {
        const content = String(body.content ?? '');
        posted.push(content);
        if (!holdIndex && !(holdMatch && content.includes(holdMatch))) {
          doc.chunks.push({ id: 'chunk' + next++, content, available: true });
        }
        return send(0, { chunk: { id: 'chunk' + next, content } });
      }
      if (request.method === 'DELETE') {
        const ids = new Set(Array.isArray(body.chunk_ids) ? body.chunk_ids.map(String) : []);
        doc.chunks = doc.chunks.filter(chunk => !ids.has(chunk.id));
        return send(0, { deleted_count: ids.size });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/v1/retrieval') {
      if (retrieveDelay) await new Promise(resolve => setTimeout(resolve, retrieveDelay));
      const dataset = Array.isArray(body.dataset_ids) ? String(body.dataset_ids[0]) : '';
      const documentIds = Array.isArray(body.document_ids) ? body.document_ids.map(String) : [];
      const found = holdRetrieve ? [] : documents.filter(doc => documentIds.includes(doc.id)).flatMap(doc =>
        doc.chunks.filter(chunk => chunk.available).map(chunk => ({
          content: chunk.content, dataset_id: dataset, document_id: doc.id,
        })));
      const size = Number.isSafeInteger(body.page_size) && (body.page_size as number) > 0 ? body.page_size as number : 5;
      return send(0, { chunks: found.slice(0, size) });
    }
    send(102);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    endpoint: 'http://127.0.0.1:' + address.port,
    posted,
    docs,
    setHoldIndex(value: boolean) { holdIndex = value; },
    setHoldMatch(value: string) { holdMatch = value; },
    setHoldRetrieve(value: boolean) { holdRetrieve = value; },
    setRetrieveDelay(value: number) { retrieveDelay = value; },
    setOffline(value: boolean) { offline = value; },
    releaseHeld() {
      holdIndex = false;
      holdMatch = '';
      holdRetrieve = false;
      for (const content of posted) {
        for (const doc of docs.values()) {
          if (!doc.chunks.some(chunk => chunk.content === content)) {
            doc.chunks.push({ id: 'chunk' + next++, content, available: true });
          }
        }
      }
    },
    chunkContents() {
      return [...docs.values()].flatMap(doc => doc.chunks.map(chunk => chunk.content));
    },
  };
}

function warehouse(t: TestContext, endpoint: string) {
  const prepared = JSON.parse(execFileSync(process.execPath,
    [path('../fixtures/rg-02/prepare.mjs'), entry], { encoding: 'utf8' }));
  const project = prepared.project as string;
  t.after(() => rmSync(dirname(project), { recursive: true, force: true }));
  const read = (file: string) => JSON.parse(readFileSync(join(project, file), 'utf8'));
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const cli = (args: string[], env: NodeJS.ProcessEnv = {}) => new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args, '--json'], {
      cwd: project, env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: apiKey, ...env },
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
  const grantsFile = '.product-docs/selection-grants.json';
  const inputFile = '.product-docs/inputs/select.json';
  const distributionFile = '.product-docs/rag-distribution.json';
  const original = read(grantsFile).grants[0];
  const { digest, items, records, ...binding } = original;
  const grantFor = (targets: string[], nextDigest = digest, nextItems = items, revision = binding.revision) => ({
    ...binding, purpose: 'rag', revision, digest: nextDigest, records,
    items: nextItems.filter((item: { target: string }) => targets.includes(item.target)).map((item: object) => ({ ...item, images: [] })),
  });
  const authorize = (targets: string[], extra: Record<string, unknown> = {}) => {
    const revision = (extra.revision as number | undefined) ?? binding.revision;
    const grant = grantFor(targets, extra.digest as string | undefined, extra.items as typeof items | undefined, revision);
    write(grantsFile, { grants: [original, grant] });
    write(inputFile, { ...binding, purpose: 'rag', revision, targets });
    write(distributionFile, {
      version: 1, project: 'warehouse-demo', knowledge_digest: grant.digest, endpoint,
      dataset: 'demo-dataset',
      items: targets.map(target => ({ target, title: titles[target], questions: [questions[target]] })),
      ...(extra.withdrawn ? { withdrawn: extra.withdrawn } : {}),
      ...extra.distribution,
    });
  };
  const publish = () => cli(['rag', 'publish']);
  const exportPack = () => cli(['rag', 'export']);
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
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
    return { digest: accepted.digest as string, revision: accepted.revision as number, items: nextItems };
  };
  return { project, prepared, cli, read, write, authorize, publish, exportPack, grantFor, original, binding, digest, items, republishText };
}

function readerPolicy(receipt: string) {
  const directory = dirname(receipt);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  const policyFile = join(dirname(dirname(dirname(dirname(receipt)))), 'rag-policy.json');
  writeFileSync(policyFile, JSON.stringify({
    subject: 'rg02-reader', permissionVersion: '1', project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexed.knowledge_revision,
    releases: [{ seal: indexed.seal, manifest_digest: indexed.manifest_digest, dataset: indexed.dataset, document: indexed.document }],
  }));
  return policyFile;
}

async function mcpSearch(receipt: string, question: string) {
  const child = spawn(process.execPath, [entry, 'mcp', '--rag-release', receipt], {
    env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: apiKey, ONTOWICK_QUERY_POLICY_FILE: readerPolicy(receipt), ONTOWICK_MCP_POLICY: undefined },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const request = async (method: string, params: object) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await lines.next();
    if (line.done) throw new Error('MCP 连接提前退出');
    return JSON.parse(line.value);
  };
  try {
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rg02', version: '1.0.0' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const items: unknown[] = [];
    let cursor: string | undefined;
    let last: { items?: unknown[]; next_cursor?: string } | undefined;
    for (;;) {
      const reply = await request('tools/call', { name: 'ontowick_rag_search', arguments: cursor ? { question, cursor } : { question } });
      last = reply.result?.structuredContent;
      if (!last) return last;
      items.push(...(last.items ?? []));
      cursor = last.next_cursor;
      if (!cursor) return { ...last, items };
    }
  } finally {
    child.stdin.end();
    child.kill();
  }
}

function receiptPath(project: string, published: { receipt: string }) {
  return join(project, published.receipt);
}

test('三条授权规则首次发布后可按原问查回同版正文', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const exported = await f.exportPack();
  assert.equal(exported.status, 'completed', JSON.stringify(exported));
  assert.equal(exported.items, 3);
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  assert.equal(published.items, 3);
  assert.equal(published.targets.length, 3);
  assert.ok(published.targets.every((item: { send: string; index: string; retrieve: string }) =>
    item.send === 'sent' && item.index === 'confirmed' && item.retrieve === 'confirmed'));
  const receipt = receiptPath(f.project, published);
  const texts = (result: { items: { text: string; reference: string }[] }) =>
    result.items.map(item => item.text).join('\n');
  const first = await mcpSearch(receipt, questions[firstThree[0]]);
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.match(texts(first), /最多超收 5%/);
  const hit = first.items.find((item: { text: string }) => item.text.includes('最多超收 5%'));
  assert.match(hit.reference, /^manual\.md#rule-[a-f0-9]{32}$/);
  const second = await mcpSearch(receipt, questions[firstThree[1]]);
  assert.match(texts(second), /必须先选定可用货架位置/);
  const third = await mcpSearch(receipt, questions[firstThree[2]]);
  assert.match(texts(third), /按件向下取整/);
  const handbook = readFileSync(join(f.project, exported.directory, 'manual.md'), 'utf8');
  assert.ok(handbook.includes(hit.reference.split('#')[1]));
});

test('改文后保留业务编号，用户查到新正文且未变条目不重送', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const firstExport = await f.exportPack();
  const firstPublish = await f.publish();
  assert.equal(firstPublish.status, 'completed', JSON.stringify(firstPublish));
  const exportedNames = readdirSync(join(f.project, '.product-docs/exports'));
  assert.equal(exportedNames.some(name => /^rag-current-[a-f0-9]{24}\.json$/.test(name)), true);
  assert.equal(exportedNames.some(name => /^rag-ledger-[a-f0-9]{24}\.json$/.test(name)), true);
  assert.equal(exportedNames.includes(firstExport.directory.split(/[/\\]/).at(-1)!), true);
  assert.match(firstExport.directory.replaceAll('\\', '/'), /\.product-docs\/exports\/rag-[a-f0-9]{64}$/);
  const before = JSON.parse(readFileSync(join(f.project, firstExport.directory, 'entries.jsonl'), 'utf8').trim().split('\n')[0] === undefined
    ? '[]' : '[' + readFileSync(join(f.project, firstExport.directory, 'entries.jsonl'), 'utf8').trim().split('\n').join(',') + ']');
  const postedAfterFirst = remote.posted.length;
  const revised = '<!-- product-docs:begin body -->\n普通 A 仓允许超收时，按订单累计数量验收，最多超收 8%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await f.republishText(firstThree[0], revised);
  f.authorize(firstThree, { digest: next.digest, revision: next.revision, items: next.items });
  const exported = await f.exportPack();
  assert.equal(exported.status, 'completed', JSON.stringify(exported));
  const after = readFileSync(join(f.project, exported.directory, 'entries.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row));
  const oldChanged = before.find((item: { text: string }) => item.text.includes('最多超收 5%'));
  const newChanged = after.find((item: { text: string }) => item.text.includes('最多超收 8%'));
  assert.equal(newChanged.id, oldChanged.id);
  for (const item of after.filter((entry: { id: string }) => entry.id !== newChanged.id)) {
    const previous = before.find((entry: { id: string }) => entry.id === item.id);
    assert.equal(item.text, previous.text);
    assert.equal(item.content_digest, previous.content_digest);
  }
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const resent = remote.posted.slice(postedAfterFirst);
  assert.equal(resent.length, 1, JSON.stringify(resent));
  assert.match(resent[0], /最多超收 8%/);
  const receipt = receiptPath(f.project, published);
  const found = await mcpSearch(receipt, '最多能多收多少货？');
  const joined = found.items.map((item: { text: string }) => item.text).join('\n');
  assert.match(joined, /最多超收 8%/);
  assert.doesNotMatch(joined, /最多超收 5%/);
  const stale = await mcpSearch(receiptPath(f.project, firstPublish), '最多能多收多少货？').catch((error: Error) => ({ status: 'blocked', message: error.message }));
  const staleText = JSON.stringify(stale);
  assert.doesNotMatch(staleText, /最多超收 5%/);
});

const entriesOf = (project: string, directory: string) =>
  readFileSync(join(project, directory, 'entries.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row));

test('新增一条规则后未变条目保持原编号和正文', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const firstExport = await f.exportPack();
  assert.equal((await f.publish()).status, 'completed');
  const before = entriesOf(f.project, firstExport.directory);
  const postedAfterFirst = remote.posted.length;
  f.authorize([...firstThree, fourth]);
  const exported = await f.exportPack();
  assert.equal(exported.items, 4);
  const after = entriesOf(f.project, exported.directory);
  for (const item of before) {
    const current = after.find((entry: { id: string }) => entry.id === item.id);
    assert.equal(current.text, item.text);
    assert.equal(current.content_digest, item.content_digest);
  }
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const resent = remote.posted.slice(postedAfterFirst);
  assert.equal(resent.length, 1, JSON.stringify(resent));
  assert.match(resent[0], /暂缓确认/);
  const found = await mcpSearch(receiptPath(f.project, published), questions[fourth]);
  assert.match(found.items.map((item: { text: string }) => item.text).join('\n'), /暂缓确认/);
});

test('明确撤回后停止返回该条，未变条目继续可查', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  const first = await f.publish();
  assert.equal(first.status, 'completed', JSON.stringify(first));
  f.authorize(firstThree.slice(0, 2), { withdrawn: [firstThree[2]] });
  const exported = await f.exportPack();
  assert.equal(exported.status, 'completed', JSON.stringify(exported));
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  assert.equal(remote.chunkContents().some(text => text.includes('不足一件的尾数不计入可收数量')), false);
  const found = await mcpSearch(receiptPath(f.project, published), questions[firstThree[2]]);
  assert.doesNotMatch(found.items.map((item: { text: string }) => item.text).join('\n'), /不足一件的尾数不计入可收数量/);
  const kept = await mcpSearch(receiptPath(f.project, published), questions[firstThree[0]]);
  assert.match(kept.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 5%/);
  const stale = await mcpSearch(receiptPath(f.project, first), questions[firstThree[2]])
    .catch((error: Error) => ({ status: 'blocked', message: error.message }));
  assert.doesNotMatch(JSON.stringify(stale), /不足一件的尾数不计入可收数量/);
  assert.equal(remote.chunkContents().length, 2);
});

test('部分导出缺口不会把未返回条目当成全部删除', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  assert.equal((await f.publish()).status, 'completed');
  const grants = f.read('.product-docs/selection-grants.json');
  grants.grants[1].items = grants.grants[1].items.map((item: { target: string; sha256: string }) =>
    item.target === firstThree[2] ? { ...item, sha256: '0'.repeat(64) } : item);
  f.write('.product-docs/selection-grants.json', grants);
  const exported = await f.exportPack();
  assert.equal(exported.status, 'partial', JSON.stringify(exported));
  const published = await f.publish();
  assert.equal(published.status, 'partial', JSON.stringify(published));
  assert.equal(remote.chunkContents().some(text => text.includes('不足一件的尾数不计入可收数量')), true);
  const paused = await mcpSearch(receiptPath(f.project, published), questions[firstThree[2]]);
  assert.doesNotMatch(JSON.stringify(paused.items ?? []), /不足一件的尾数不计入可收数量/);
});

test('单条仅确认接收时只补缺失项，重送同一清单不产生副本', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  remote.setHoldMatch('必须先选定可用货架位置');
  const pending = await f.publish();
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.equal(pending.pending.length, 1);
  assert.equal(remote.posted.filter(text => text.includes('必须先选定可用货架位置')).length, 1,
    JSON.stringify(remote.posted.filter(text => text.includes('必须先选定可用货架位置'))));
  remote.releaseHeld();
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  assert.equal(remote.chunkContents().length, 3);
  const posted = remote.posted.length;
  const again = await f.publish();
  assert.equal(again.status, 'completed', JSON.stringify(again));
  assert.equal(again.receipt, published.receipt);
  assert.equal(remote.posted.length, posted);
  assert.equal(remote.chunkContents().length, 3);
});

test('断网恢复后从已确认清单继续，旧回执不能复活旧规则', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  const first = await f.publish();
  assert.equal(first.status, 'completed', JSON.stringify(first));
  const revised = '<!-- product-docs:begin body -->\n普通 A 仓允许超收时，按订单累计数量验收，最多超收 8%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await f.republishText(firstThree[0], revised);
  f.authorize(firstThree, { digest: next.digest, revision: next.revision, items: next.items });
  await f.exportPack();
  remote.setOffline(true);
  const blocked = await f.publish();
  assert.equal(blocked.code, 'RAGFLOW_NOT_CONFIRMED', JSON.stringify(blocked));
  remote.setOffline(false);
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const found = await mcpSearch(receiptPath(f.project, published), questions[firstThree[0]]);
  assert.match(found.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 8%/);
  const stale = await mcpSearch(receiptPath(f.project, first), questions[firstThree[0]])
    .catch((error: Error) => ({ status: 'blocked', message: error.message }));
  assert.doesNotMatch(JSON.stringify(stale), /最多超收 5%/);
});

test('晚到旧回执不会覆盖新版本或复活已替换正文', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  const first = await f.publish();
  assert.equal(first.status, 'completed', JSON.stringify(first));
  const revised = '<!-- product-docs:begin body -->\n普通 A 仓允许超收时，按订单累计数量验收，最多超收 8%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await f.republishText(firstThree[0], revised);
  f.authorize(firstThree, { digest: next.digest, revision: next.revision, items: next.items });
  await f.exportPack();
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const current = await mcpSearch(receiptPath(f.project, published), questions[firstThree[0]]);
  assert.match(current.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 8%/);
  const late = await mcpSearch(receiptPath(f.project, first), questions[firstThree[0]])
    .catch((error: Error) => ({ status: 'blocked', message: error.message }));
  assert.doesNotMatch(JSON.stringify(late), /最多超收 5%/);
  const again = await f.publish();
  assert.equal(again.status, 'completed', JSON.stringify(again));
  assert.equal(again.receipt, published.receipt);
  assert.equal(remote.chunkContents().filter(text => text.includes('最多超收 5%')).length, 0);
  assert.equal(remote.chunkContents().filter(text => text.includes('最多超收 8%')).length, 1);
  const still = await mcpSearch(receiptPath(f.project, published), questions[firstThree[0]]);
  assert.match(still.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 8%/);
  assert.doesNotMatch(still.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 5%/);
});

test('索引超时列出具体待处理条目', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  remote.setHoldIndex(true);
  const pending = await f.cli(['rag', 'publish'], { ONTOWICK_RAG_CONFIRM_BUDGET_MS: '1200' });
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.ok(Array.isArray(pending.pending) && pending.pending.length === 3, JSON.stringify(pending));
});

test('确认起点跨进程保留，到期后仍列出待处理条目且不重发', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  remote.setHoldIndex(true);
  const first = await f.cli(['rag', 'publish'], { ONTOWICK_RAG_CONFIRM_BUDGET_MS: '12000' });
  assert.equal(first.status, 'pending', JSON.stringify(first));
  assert.equal(first.code, 'RAGFLOW_INDEX_PENDING', JSON.stringify(first));
  assert.equal(remote.posted.length, 3);
  await new Promise(resolve => setTimeout(resolve, 5000));
  const second = await f.cli(['rag', 'publish'], { ONTOWICK_RAG_CONFIRM_BUDGET_MS: '12000' });
  assert.equal(second.status, 'pending', JSON.stringify(second));
  assert.equal(second.code, 'RAGFLOW_INDEX_TIMEOUT', JSON.stringify(second));
  assert.ok(Array.isArray(second.pending) && second.pending.length === 3, JSON.stringify(second));
  assert.equal(remote.posted.length, 6);
  const started = JSON.parse(readFileSync(ledgerFile(f.project), 'utf8')).started_at as string;
  const third = await f.cli(['rag', 'publish'], { ONTOWICK_RAG_CONFIRM_BUDGET_MS: '12000' });
  assert.equal(third.code, 'RAGFLOW_INDEX_TIMEOUT', JSON.stringify(third));
  assert.ok(Array.isArray(third.pending) && third.pending.length === 3, JSON.stringify(third));
  assert.equal(remote.posted.length, 9);
  assert.equal(JSON.parse(readFileSync(ledgerFile(f.project), 'utf8')).started_at, started);
});

function ledgerFile(project: string) {
  const dir = join(project, '.product-docs/exports');
  const name = readdirSync(dir).find(file => file.startsWith('rag-ledger-') && file.endsWith('.json'));
  return name ? join(dir, name) : '';
}

test('索引超时后同一清单重跑仍可补发丢失分块，且不改写首次起点', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  remote.setHoldIndex(true);
  const timedOut = await f.cli(['rag', 'publish'], { ONTOWICK_RAG_CONFIRM_BUDGET_MS: '1200' });
  assert.equal(timedOut.status, 'pending', JSON.stringify(timedOut));
  assert.equal(timedOut.code, 'RAGFLOW_INDEX_TIMEOUT', JSON.stringify(timedOut));
  assert.ok(Array.isArray(timedOut.pending) && timedOut.pending.length === 3, JSON.stringify(timedOut));
  const started = JSON.parse(readFileSync(ledgerFile(f.project), 'utf8')).started_at as string;
  const postedAfterTimeout = remote.posted.length;
  remote.setHoldIndex(false);
  const published = await f.cli(['rag', 'publish'], { ONTOWICK_RAG_CONFIRM_BUDGET_MS: '1200' });
  assert.equal(published.status, 'completed', JSON.stringify(published));
  assert.equal(remote.posted.length, postedAfterTimeout + 3);
  assert.equal(remote.chunkContents().length, 3);
  const ledger = JSON.parse(readFileSync(ledgerFile(f.project), 'utf8'));
  assert.equal(ledger.started_at, started);
  assert.equal(typeof ledger.timed_out_at, 'string');
  assert.ok(Date.now() - Date.parse(started) >= 1200);
  const pointer = JSON.parse(readFileSync(pointerFile(f.project), 'utf8'));
  assert.equal(pointer.started_at, started);
});

test('迟到分块出现后重跑不重复发送', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  remote.setHoldMatch('必须先选定可用货架位置');
  const pending = await f.publish();
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.equal(remote.posted.filter(text => text.includes('必须先选定可用货架位置')).length, 1);
  remote.releaseHeld();
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  assert.equal(remote.posted.filter(text => text.includes('必须先选定可用货架位置')).length, 1);
  assert.equal(remote.chunkContents().filter(text => text.includes('必须先选定可用货架位置')).length, 1);
});

test('索引可读但检索缺项时不报告可检索完成', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  remote.setHoldRetrieve(true);
  const published = await f.publish();
  assert.notEqual(published.status, 'completed', JSON.stringify(published));
  assert.equal(published.status, 'pending', JSON.stringify(published));
  remote.releaseHeld();
  const confirmed = await f.publish();
  assert.equal(confirmed.status, 'completed', JSON.stringify(confirmed));
});

function pointerFile(project: string) {
  const dir = join(project, '.product-docs/exports');
  const name = readdirSync(dir).find(file => file.startsWith('rag-current-') && file.endsWith('.json'));
  return name ? join(dir, name) : '';
}

test('同一知识修订的不同清单并发返回时不互相覆盖', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await f.exportPack();
  assert.equal((await f.publish()).status, 'completed');
  remote.setRetrieveDelay(4000);
  const inflight = f.publish();
  await new Promise(resolve => setTimeout(resolve, 400));
  const destination = f.read('.product-docs/rag-distribution.json');
  destination.items = destination.items.map((item: { target: string; title: string; questions: string[] }) =>
    ({ ...item, title: item.title + '改' }));
  f.write('.product-docs/rag-distribution.json', destination);
  const exported = await f.exportPack();
  assert.equal(exported.status, 'completed', JSON.stringify(exported));
  remote.setRetrieveDelay(0);
  const winner = await f.publish();
  const loser = await inflight;
  assert.equal(winner.status, 'completed', JSON.stringify(winner));
  const pointer = JSON.parse(readFileSync(pointerFile(f.project), 'utf8'));
  const receipt = JSON.parse(readFileSync(join(f.project, winner.receipt), 'utf8'));
  assert.equal(pointer.seal, receipt.seal, JSON.stringify({ pointer, loser, winner }));
  assert.equal(pointer.manifest_digest, receipt.manifest_digest);
  const stale = await mcpSearch(receiptPath(f.project, { receipt: loser.receipt ?? winner.receipt }), questions[firstThree[0]])
    .catch((error: Error) => ({ status: 'blocked', message: error.message }));
  if (loser.receipt && loser.receipt !== winner.receipt) {
    assert.notEqual((stale as { status?: string }).status, 'completed');
  }
});

function archivedEntry(t: TestContext, commit: string) {
  const root = mkdtempSync(join(tmpdir(), 'RG-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path('..');
  const tar = join(root, 'legacy.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', tar, commit, 'src', 'schemas', 'package.json'], { cwd: repo });
  execFileSync('tar', ['-xf', tar, '-C', root]);
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'junction');
  return join(root, 'src', 'index.ts');
}

function runEntry(entryPath: string, project: string, args: string[]) {
  return new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, [entryPath, ...args, '--json'], {
      cwd: project, env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: apiKey },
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
}

test('从已安装 RG-01 旧回执接续同一受管文档，旧入口拒绝历史正文', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const legacy = archivedEntry(t, '4c6ed44');
  const oldExport = await runEntry(legacy, f.project, ['rag', 'export']);
  assert.equal(oldExport.status, 'completed', JSON.stringify(oldExport));
  const oldPublish = await runEntry(legacy, f.project, ['rag', 'publish']);
  assert.equal(oldPublish.status, 'completed', JSON.stringify(oldPublish));
  const oldReceipt = JSON.parse(readFileSync(join(f.project, oldPublish.receipt), 'utf8'));
  assert.equal(readdirSync(join(f.project, '.product-docs/exports')).some(name => name.startsWith('rag-current-')), false);
  const oldDoc = [...remote.docs.values()].find(doc => doc.id === oldReceipt.document);
  assert.ok(oldDoc);
  assert.match(oldDoc.name, /^ontowick-[a-f0-9]{64}\.md$/);
  const unmanaged = await fetch(remote.endpoint + '/api/v1/datasets/demo-dataset/documents?type=empty', {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'user-notes.md' }),
  }).then(response => response.json()) as { data: { id: string } };
  await fetch(remote.endpoint + '/api/v1/datasets/demo-dataset/documents/' + unmanaged.data.id + '/chunks', {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '用户自建笔记，不得删除' }),
  });
  const revised = '<!-- product-docs:begin body -->\n普通 A 仓允许超收时，按订单累计数量验收，最多超收 8%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await f.republishText(firstThree[0], revised);
  f.authorize(firstThree, { digest: next.digest, revision: next.revision, items: next.items });
  const exported = await f.exportPack();
  assert.equal(exported.status, 'completed', JSON.stringify(exported));
  const postedAfterLegacy = remote.posted.length;
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const resent = remote.posted.slice(postedAfterLegacy);
  assert.equal(resent.length, 1, JSON.stringify(resent));
  assert.match(resent[0], /最多超收 8%/);
  assert.equal(remote.posted.filter(text => text.includes('最多超收 8%')).length, 1);
  const current = JSON.parse(readFileSync(join(f.project, published.receipt), 'utf8'));
  assert.equal(current.document, oldReceipt.document);
  assert.equal([...remote.docs.values()].some(doc => doc.name === 'user-notes.md'), true);
  assert.equal(remote.chunkContents().some(text => text.includes('用户自建笔记，不得删除')), true);
  assert.equal(remote.chunkContents().filter(text => text.includes('最多超收 5%')).length, 0);
  const found = await mcpSearch(receiptPath(f.project, published), questions[firstThree[0]]);
  assert.match(found.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 8%/);
  const stale = await mcpSearch(receiptPath(f.project, oldPublish), questions[firstThree[0]])
    .catch((error: Error) => ({ status: 'blocked', message: error.message }));
  assert.doesNotMatch(JSON.stringify(stale), /最多超收 5%/);
});

test('已留下 RG-01 旧文档和 RG-02 新文档时撤回旧正文且不重送未变条目', async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const legacy = archivedEntry(t, '4c6ed44');
  const broken = archivedEntry(t, 'c7976ca');
  assert.equal((await runEntry(legacy, f.project, ['rag', 'export'])).status, 'completed');
  const oldPublish = await runEntry(legacy, f.project, ['rag', 'publish']);
  assert.equal(oldPublish.status, 'completed', JSON.stringify(oldPublish));
  const oldReceipt = JSON.parse(readFileSync(join(f.project, oldPublish.receipt), 'utf8'));
  const unmanaged = await fetch(remote.endpoint + '/api/v1/datasets/demo-dataset/documents?type=empty', {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'user-notes.md' }),
  }).then(response => response.json()) as { data: { id: string } };
  await fetch(remote.endpoint + '/api/v1/datasets/demo-dataset/documents/' + unmanaged.data.id + '/chunks', {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '用户自建笔记，不得删除' }),
  });
  const revised = '<!-- product-docs:begin body -->\n普通 A 仓允许超收时，按订单累计数量验收，最多超收 8%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await f.republishText(firstThree[0], revised);
  f.authorize(firstThree, { digest: next.digest, revision: next.revision, items: next.items });
  assert.equal((await runEntry(broken, f.project, ['rag', 'export'])).status, 'completed');
  const brokenPublish = await runEntry(broken, f.project, ['rag', 'publish']);
  assert.equal(brokenPublish.status, 'completed', JSON.stringify(brokenPublish));
  const brokenReceipt = JSON.parse(readFileSync(join(f.project, brokenPublish.receipt), 'utf8'));
  assert.notEqual(brokenReceipt.document, oldReceipt.document);
  assert.equal(remote.chunkContents().some(text => text.includes('最多超收 5%')), true);
  const postedAfterBroken = remote.posted.length;
  const published = await f.publish();
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const current = JSON.parse(readFileSync(join(f.project, published.receipt), 'utf8'));
  assert.equal(current.document, brokenReceipt.document);
  assert.equal(remote.posted.length, postedAfterBroken);
  assert.equal(remote.chunkContents().filter(text => text.includes('最多超收 5%')).length, 0);
  assert.equal(remote.chunkContents().filter(text => text.includes('最多超收 8%')).length, 1);
  assert.equal([...remote.docs.values()].some(doc => doc.name === 'user-notes.md'), true);
  assert.equal(remote.chunkContents().some(text => text.includes('用户自建笔记，不得删除')), true);
  const found = await mcpSearch(receiptPath(f.project, published), questions[firstThree[0]]);
  assert.match(found.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 8%/);
  const stale = await mcpSearch(receiptPath(f.project, oldPublish), questions[firstThree[0]])
    .catch((error: Error) => ({ status: 'blocked', message: error.message }));
  assert.doesNotMatch(JSON.stringify(stale), /最多超收 5%/);
});
