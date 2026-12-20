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
const entry = process.env.RG05_ENTRY ?? path('../src/index.ts');
const maintainerKey = 'rg05-maintainer-key';
const claims = [
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0004',
];

const warehouseItems = [
  {
    target: claims[0], title: '整单确认须重核目标位',
    questions: ['整单确认时货架被占了还能继续吗？'],
    conclusion: '目标位被占时不能继续整单确认，也不能据此派上架。',
    conditions: ['必须重新校验目标库位', '目标位已被占用或存在预占时不能继续整单确认'],
    next_action: '重新选定可用库位后再整单确认。',
    entry: '整单确认', aliases: ['整单选定库位后确认'],
    conflicts_with: ['明细签发'], relations: [claims[3]],
  },
  {
    target: claims[1], title: '明细签发不等于实物落位',
    questions: ['按明细签发后货已经上架了吗？'],
    conclusion: '来源数量充足且有签发权限时，其他普通库位被占不阻止签发。',
    conditions: ['本仓来源数量仍充足', '提交人有签发权限'],
    next_action: '签发后任务待领取，等待作业员领取后再现场落位。',
    entry: '明细签发', aliases: ['按收货明细签发', '勾明细派上架'],
    conflicts_with: ['整单确认'],
  },
  {
    target: claims[2], title: '只读权限不能提交',
    questions: ['我能打开收货单看进度，为什么不能勾明细派上架？'],
    conclusion: '只读查询权限不能当作提交写入权限。',
    conditions: ['只读候选权限不能当作提交整单确认或按明细签发的写入权限'],
    next_action: '向权限管理员核对签发或整单确认所需的写入权限。',
    permission: 'read',
  },
  {
    target: claims[3], title: '整单确认须核对预占',
    questions: ['整单确认前要不要看预占？'],
    conclusion: '预占未解除时不能完成整单确认。',
    conditions: ['必须核对目标库位没有预占'],
    next_action: '先解除或避开预占，再整单确认。',
    entry: '整单确认',
  },
];

const erpnextItems = [
  {
    target: claims[0], title: '非零物料比例优先',
    questions: ['物料比例和全局比例哪个优先？'],
    conclusion: '物料超收比例为非零时优先于全局超收比例。',
    conditions: ['物料 5% 时按 5% 计算，不改用全局 10%'],
    next_action: '先核对该物料当前超收比例是否非零。',
    live_checks: ['物料超收比例', '全局超收比例'],
  },
  {
    target: claims[1], title: '收货数量精度边界',
    questions: ['134.413 件能不能收？'],
    conclusion: '普通库存角色按三位小数收货时，订购 128 件且物料超收 5% 时，134.413 件不能通过。',
    conditions: ['累计收货 134.412 件可以通过', '134.413 件不能通过'],
    next_action: '按物料比例和数量精度核对该笔收货数量。',
    live_checks: ['物料超收比例', '全局超收比例', '数量精度', '订购数量', '普通库存角色'],
    applies: ['普通库存', '三位小数', '128件', '物料超收5%', '全局10%', '134.413件', '收货'],
  },
  {
    target: claims[2], title: '零比例才用全局上限',
    questions: ['什么时候才用全局超收比例？'],
    conclusion: '只有物料超收比例为零或未设置时，才改用全局超收比例。',
    conditions: ['例外不能覆盖非零物料比例'],
    next_action: '先确认物料比例是否为零或未设置。',
  },
  {
    target: claims[3], title: '缺少实时配置时先核对',
    questions: ['没给配置时最多能收多少？'],
    conclusion: '未提供实时配置时不能猜测可收数量。',
    conditions: ['须核对物料超收比例、全局超收比例或数量精度'],
    next_action: '先核对物料超收比例、全局超收比例和数量精度。',
    live_checks: ['物料超收比例', '全局超收比例', '数量精度'],
  },
];

type Chunk = { id: string; content: string };
type Doc = { id: string; name: string; chunks: Chunk[] };
type SearchItem = {
  title: string; text: string; reference: string; conditions: string[];
  conclusion?: string; next_action?: string;
};
type SearchData = {
  status: string; question?: string; knowledge_revision: number; permission_version: string;
  items: SearchItem[]; next_cursor?: string; clarify?: { ask: string; missing: string[] };
  check?: string[]; conclusion?: string; next_action?: string;
};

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
  const asked: string[] = [];
  let emptyHits = false;
  let noiseOnly = false;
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
      const question = String(body.question ?? '');
      asked.push(question);
      const requested = Array.isArray(body.dataset_ids) ? body.dataset_ids.map(String) : [];
      const documentIds = Array.isArray(body.document_ids) ? body.document_ids.map(String) : [];
      const own = (requested.length ? requested : [...datasets.keys()])
        .filter(id => allowed(request.headers.authorization, id))
        .flatMap(id => [...(datasets.get(id)?.values() ?? [])]
          .filter(doc => !documentIds.length || documentIds.includes(doc.id))
          .flatMap(doc => doc.chunks.map(chunk => ({ content: chunk.content, dataset_id: id, document_id: doc.id }))));
      const terms = question.replace(/[^\p{L}\p{N}.%]+/gu, ' ').split(/\s+/).filter(term => term.length > 1);
      const ranked = [...own].sort((left, right) => {
        const score = (text: string) => terms.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0);
        return score(right.content) - score(left.content);
      });
      const size = Number.isSafeInteger(body.page_size) && (body.page_size as number) > 0 ? body.page_size as number : 5;
      if (emptyHits) return send(0, { chunks: [] });
      if (noiseOnly) {
        return send(0, { chunks: ranked.slice(0, size).map(chunk => ({ ...chunk, content: '无关噪音分块\nrule-ffffffffffffffffffffffffffffffff' })) });
      }
      return send(0, { chunks: ranked.slice(0, size) });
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
    asked,
    setEmptyHits(value: boolean) { emptyHits = value; },
    setNoiseOnly(value: boolean) { noiseOnly = value; },
  };
}

function project(t: TestContext, endpoint: string, kind: 'warehouse' | 'erpnext', projectName: string, dataset: string, omit?: string) {
  const prepared = JSON.parse(execFileSync(process.execPath,
    [path('../fixtures/rg-05/prepare.mjs'), entry, kind, projectName], { encoding: 'utf8' }));
  const root = prepared.project as string;
  t.after(() => rmSync(prepared.workspace, { recursive: true, force: true }));
  const read = (file: string) => JSON.parse(readFileSync(join(root, file), 'utf8'));
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const cli = (args: string[], env: NodeJS.ProcessEnv = {}) => new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args, '--json'], {
      cwd: root, env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: maintainerKey, ...env },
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
  const catalog = kind === 'warehouse' ? warehouseItems : erpnextItems;
  const published = catalog.filter(item => item.target !== omit);
  const selected = claims.filter(target => target !== omit);
  const grant = { ...binding, purpose: 'rag', digest, records, items: items.map((item: object) => ({ ...item, images: [] })) };
  write('.product-docs/selection-grants.json', { grants: [original, grant] });
  write('.product-docs/inputs/select.json', { ...binding, purpose: 'rag', targets: selected });
  write('.product-docs/rag-distribution.json', {
    version: 1, project: projectName, knowledge_digest: digest, endpoint, dataset, items: published,
  });
  const publish = async () => {
    const exported = await cli(['rag', 'export']);
    assert.equal(exported.status, 'completed', JSON.stringify(exported));
    const result = await cli(['rag', 'publish']);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    return result as { receipt: string; directory: string };
  };
  return { project: root, workspace: prepared.workspace as string, cli, publish, digest, projectName, dataset };
}

function policyFor(receipt: string, subject: string) {
  const directory = dirname(receipt);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  return {
    subject, permissionVersion: '1', project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexed.knowledge_revision,
    releases: [{ seal: indexed.seal, manifest_digest: indexed.manifest_digest, dataset: indexed.dataset, document: indexed.document }],
  };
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
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'rg05', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    call: (name: string, args: object) => request('tools/call', { name, arguments: args }),
  };
}

const texts = (payload: unknown) => JSON.stringify(payload);

async function search(mcp: Awaited<ReturnType<typeof connect>>, question: string) {
  const reply = await mcp.call('ontowick_rag_search', { question });
  return (reply.result?.structuredContent ?? reply) as SearchData;
}

test('已知整单确认或明细签发入口时返回对应结论、条件、下一动作和同版引用', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  const published = await warehouse.publish();
  const receipt = join(warehouse.project, published.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-wh', policy);

  const confirm = await search(mcp, '我现在做整单确认，货架刚被别人占了，这批货确认了就能派上架吗？');
  assert.equal(confirm.status, 'completed', texts(confirm));
  assert.equal(confirm.question, '我现在做整单确认，货架刚被别人占了，这批货确认了就能派上架吗？');
  assert.match(texts(confirm), /不能继续整单确认/);
  assert.match(texts(confirm), /重新选定可用库位/);
  assert.doesNotMatch(texts(confirm), /任务待领取|实物尚未落位|similarity|正确概率|score/);
  assert.ok(confirm.items.some(item => item.conditions.some(condition => condition.includes('必须重新校验目标库位'))), texts(confirm));
  assert.match(confirm.items[0]!.reference, /^manual\.md#rule-[a-f0-9]{32}$/);
  const opened = await mcp.call('ontowick_rag_reference', { reference: confirm.items.find(item => item.text.includes('整单选定库位后确认'))!.reference });
  assert.match(texts(opened.result.structuredContent), /整单选定库位后确认/);

  const issue = await search(mcp, '我按收货明细签发，其他普通库位被占了，这批货确认了就能派上架吗？');
  assert.equal(issue.status, 'completed', texts(issue));
  assert.match(texts(issue), /不阻止签发/);
  assert.match(texts(issue), /任务待领取/);
  assert.match(texts(issue), /实物尚未落位/);
  assert.doesNotMatch(texts(issue), /已经落位|已上架完成|不能继续整单确认/);
});

test('入口不清楚时只追问一次能改变结论的操作条件', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  const published = await warehouse.publish();
  const receipt = join(warehouse.project, published.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-wh', policy);

  const unclear = await search(mcp, '这批货确认了就能派上架吗');
  assert.equal(unclear.status, 'clarify', texts(unclear));
  assert.equal(unclear.question, '这批货确认了就能派上架吗');
  assert.match(unclear.clarify?.ask ?? '', /整单确认|明细签发/);
  assert.deepEqual(unclear.clarify?.missing, ['操作入口']);
  assert.equal(unclear.items.length, 0, texts(unclear));
  assert.doesNotMatch(texts(unclear), /不能继续整单确认|不阻止签发|任务待领取|已经落位/);

  const answered = await search(mcp, '这批货确认了就能派上架吗？当前是按收货明细签发。');
  assert.equal(answered.status, 'completed', texts(answered));
  assert.match(texts(answered), /任务待领取/);
  assert.doesNotMatch(texts(answered), /已经落位/);
});

test('复杂数量问法保留原问数字单位否定和顺序，缺配置时只指出待核项', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const buying = project(t, remote.endpoint, 'erpnext', 'buying-rg05', 'ds-rg05-buy');
  remote.grant('key-rg05-buy', 'ds-rg05-buy');
  const published = await buying.publish();
  const receipt = join(buying.project, published.receipt);
  const policy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'buyer-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-buy', policy);

  const question = '普通库存角色按三位小数收货，订了 128 件，物料超收不是 0 而是 5%，全局写着 10%，先收货再改数量到 134.413 件，能不能过？';
  const found = await search(mcp, question);
  assert.equal(found.status, 'completed', texts(found));
  assert.equal(found.question, question);
  assert.match(texts(found), /128/);
  assert.match(texts(found), /134\.413/);
  assert.match(texts(found), /5%/);
  assert.match(texts(found), /10%/);
  assert.match(texts(found), /不是 0|非零/);
  assert.match(texts(found), /不能通过|不能过/);
  assert.match(texts(found), /优先/);
  assert.ok(remote.asked.includes(question), texts(remote.asked));
  const ids = found.items.map(item => item.reference);
  assert.equal(new Set(ids).size, ids.length, texts(found));

  const missing = await search(mcp, '订了 128 件，现在最多能收多少？');
  assert.equal(missing.question, '订了 128 件，现在最多能收多少？');
  assert.match(texts(missing), /物料超收比例/);
  assert.match(texts(missing), /全局超收比例|数量精度/);
  assert.doesNotMatch(texts(missing), /134\.412|最多超收 5%|可以收 134/);
  assert.ok((missing.check ?? []).some(item => item.includes('物料超收比例')), texts(missing));
});

test('关联条件按稳定条目补齐并去重，无关问题和越界请求不泄露', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  const withheld = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05-hold', 'ds-rg05-hold', claims[3]);
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  remote.grant('key-rg05-hold', 'ds-rg05-hold');
  const published = await warehouse.publish();
  const held = await withheld.publish();
  const receipt = join(warehouse.project, published.receipt);
  const heldReceipt = join(withheld.project, held.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  const heldPolicy = join(withheld.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  writeFileSync(heldPolicy, JSON.stringify(policyFor(heldReceipt, 'clerk-hold')));
  const mcp = await connect(t, receipt, 'key-rg05-wh', policy);

  const related = await search(mcp, '整单确认前还要核对什么？');
  assert.equal(related.status, 'completed', texts(related));
  assert.match(texts(related), /没有预占|不能完成整单确认/);
  const refs = related.items.map(item => item.reference);
  assert.equal(new Set(refs).size, refs.length, texts(related));

  const readonly = await search(mcp, '我能打开收货单看进度，为什么不能勾明细派上架？');
  assert.equal(readonly.status, 'completed', texts(readonly));
  assert.match(texts(readonly), /只读/);
  assert.match(texts(readonly), /写入权限/);
  assert.doesNotMatch(texts(readonly), /因此可以提交|已经具有签发权限/);

  const unrelated = await search(mcp, '今天食堂中午吃什么？');
  assert.equal(unrelated.status, 'unknown', texts(unrelated));
  assert.equal(unrelated.items.length, 0, texts(unrelated));
  assert.doesNotMatch(texts(unrelated), /整单确认|明细签发|134\.413/);

  const expanded = await mcp.call('ontowick_rag_search', { question: '这批货确认了就能派上架吗', dataset_ids: ['ds-other'] });
  assert.ok(expanded.error, texts(expanded));

  const holdMcp = await connect(t, heldReceipt, 'key-rg05-hold', heldPolicy);
  const leaked = await search(holdMcp, '整单确认时货架被占了还能继续吗？');
  assert.equal(leaked.status, 'pending', texts(leaked));
  assert.doesNotMatch(texts(leaked), /内部扣留说明|必须核对目标库位没有预占|预占未解除时不能完成整单确认/);
});

test('后端零命中或仅有低相关噪音时不给出正式结论', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  const published = await warehouse.publish();
  const receipt = join(warehouse.project, published.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-wh', policy);

  remote.setEmptyHits(true);
  const missed = await search(mcp, '整单确认时货架被占了还能继续吗？');
  assert.equal(missed.status, 'unknown', texts(missed));
  assert.equal(missed.items.length, 0, texts(missed));
  assert.equal(missed.conclusion, undefined, texts(missed));
  assert.equal(missed.next_action, undefined, texts(missed));
  assert.doesNotMatch(texts(missed), /不能继续整单确认|重新选定可用库位/);

  remote.setEmptyHits(false);
  remote.setNoiseOnly(true);
  const noise = await search(mcp, '整单确认时货架被占了还能继续吗？');
  assert.notEqual(noise.status, 'completed', texts(noise));
  assert.equal(noise.items.length, 0, texts(noise));
  assert.doesNotMatch(texts(noise), /不能继续整单确认|重新选定可用库位/);
});

test('决定性关系不足时搜索和引用都不覆述结论，独立条目仍可查', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const withheld = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05-hold', 'ds-rg05-hold', claims[3]);
  remote.grant('key-rg05-hold', 'ds-rg05-hold');
  const held = await withheld.publish();
  const heldReceipt = join(withheld.project, held.receipt);
  const heldPolicy = join(withheld.workspace, 'policy.json');
  writeFileSync(heldPolicy, JSON.stringify(policyFor(heldReceipt, 'clerk-hold')));
  const exported = JSON.parse(readFileSync(join(withheld.project, held.directory, 'entries.jsonl'), 'utf8').trim().split('\n')
    .find(line => line.includes('整单选定库位后确认'))!);
  const holdMcp = await connect(t, heldReceipt, 'key-rg05-hold', heldPolicy);

  const leaked = await search(holdMcp, '整单确认时货架被占了还能继续吗？');
  assert.equal(leaked.status, 'pending', texts(leaked));
  assert.equal(leaked.conclusion, undefined, texts(leaked));
  assert.equal(leaked.next_action, undefined, texts(leaked));
  assert.equal(leaked.items.length, 0, texts(leaked));
  assert.doesNotMatch(texts(leaked), /不能继续整单确认|重新选定可用库位|目标位被占时不能继续整单确认/);

  const opened = await holdMcp.call('ontowick_rag_reference', { reference: exported.reference });
  assert.equal(opened.result.structuredContent.status, 'pending', texts(opened));
  assert.equal(opened.result.structuredContent.items.length, 0, texts(opened));
  assert.doesNotMatch(texts(opened), /不能继续整单确认|重新选定可用库位/);

  const independent = await search(holdMcp, '我按收货明细签发，其他普通库位被占了，这批货确认了就能派上架吗？');
  assert.equal(independent.status, 'completed', texts(independent));
  assert.match(texts(independent), /任务待领取/);
});

test('澄清问法来自审核冲突标签，采购条件不足或不一致时不贴预置数量结论', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  const buying = project(t, remote.endpoint, 'erpnext', 'buying-rg05', 'ds-rg05-buy');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  remote.grant('key-rg05-buy', 'ds-rg05-buy');
  const published = await warehouse.publish();
  const bought = await buying.publish();
  const receipt = join(warehouse.project, published.receipt);
  const buyReceipt = join(buying.project, bought.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  const buyPolicy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  writeFileSync(buyPolicy, JSON.stringify(policyFor(buyReceipt, 'buyer-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-wh', policy);
  const buyMcp = await connect(t, buyReceipt, 'key-rg05-buy', buyPolicy);

  const unclear = await search(mcp, '这批货确认了就能派上架吗');
  assert.equal(unclear.status, 'clarify', texts(unclear));
  assert.match(unclear.clarify?.ask ?? '', /整单确认/);
  assert.match(unclear.clarify?.ask ?? '', /明细签发/);

  const unrelated = await search(mcp, '今天食堂中午吃什么？');
  assert.equal(unrelated.status, 'unknown', texts(unrelated));
  assert.equal(unrelated.clarify, undefined, texts(unrelated));

  const partial = await search(buyMcp, '全局写着 10%，这批能不能过？');
  assert.equal(partial.question, '全局写着 10%，这批能不能过？');
  assert.notEqual(partial.status, 'completed', texts(partial));
  assert.doesNotMatch(texts(partial.items), /134\.412|134\.413/);
  assert.doesNotMatch(texts({ conclusion: partial.conclusion, next_action: partial.next_action }), /134\.412|134\.413/);
  assert.ok((partial.check ?? []).some(item => /物料超收比例|数量精度|订购/.test(item)), texts(partial));

  const mismatch = await search(buyMcp, '订了 128 件，物料超收不是 0 而是 8%，先收货再改数量到 134.413 件，能不能过？');
  assert.equal(mismatch.question, '订了 128 件，物料超收不是 0 而是 8%，先收货再改数量到 134.413 件，能不能过？');
  assert.match(texts(mismatch), /128/);
  assert.match(texts(mismatch), /8%/);
  assert.match(texts(mismatch), /不是 0/);
  assert.match(texts(mismatch), /134\.413/);
  assert.doesNotMatch(texts(mismatch), /134\.412 件可以通过|订购 128 件且物料超收 5%/);
  assert.ok((mismatch.check ?? []).some(item => item.includes('物料超收比例')), texts(mismatch));
});

test('订购量或精度与固定样例不一致时不套用旧数量结论', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const buying = project(t, remote.endpoint, 'erpnext', 'buying-rg05', 'ds-rg05-buy');
  remote.grant('key-rg05-buy', 'ds-rg05-buy');
  const published = await buying.publish();
  const receipt = join(buying.project, published.receipt);
  const policy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'buyer-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-buy', policy);

  const sample = '普通库存角色按三位小数收货，订了 128 件，物料超收不是 0 而是 5%，全局写着 10%，先收货再改数量到 134.413 件，能不能过？';
  const found = await search(mcp, sample);
  assert.equal(found.status, 'completed', texts(found));
  assert.equal(found.question, sample);
  assert.match(texts(found), /134\.413 件不能通过/);
  assert.match(texts(found), /普通库存|三位小数/);

  const otherQty = '普通库存角色按三位小数收货，订了 1128 件，物料超收不是 0 而是 5%，全局写着 10%，先收货再改数量到 134.413 件，能不能过？';
  const qtyMiss = await search(mcp, otherQty);
  assert.equal(qtyMiss.question, otherQty);
  assert.notEqual(qtyMiss.status, 'completed', texts(qtyMiss));
  assert.doesNotMatch(texts(qtyMiss), /134\.412 件可以通过|134\.413 件不能通过|订购 128 件且物料超收 5%/);
  assert.ok((qtyMiss.check ?? []).length > 0 || qtyMiss.status === 'pending' || qtyMiss.status === 'unknown', texts(qtyMiss));

  const twoDecimals = '普通库存角色按两位小数收货，订了 128 件，物料超收不是 0 而是 5%，全局写着 10%，先收货再改数量到 134.41 件，能不能过？';
  const precisionMiss = await search(mcp, twoDecimals);
  assert.equal(precisionMiss.question, twoDecimals);
  assert.notEqual(precisionMiss.status, 'completed', texts(precisionMiss));
  assert.doesNotMatch(texts(precisionMiss), /134\.412 件可以通过|134\.413 件不能通过|订购 128 件且物料超收 5%/);
  assert.ok((precisionMiss.check ?? []).length > 0 || precisionMiss.status === 'pending' || precisionMiss.status === 'unknown', texts(precisionMiss));

  const swapped = '普通库存角色按三位小数收货，订了 128 件，物料 10%，全局 5%，先收货再改数量到 134.413 件，能不能过？';
  const swappedMiss = await search(mcp, swapped);
  assert.equal(swappedMiss.question, swapped);
  assert.notEqual(swappedMiss.status, 'completed', texts(swappedMiss));
  assert.doesNotMatch(texts(swappedMiss), /134\.412 件可以通过|134\.413 件不能通过|订购 128 件且物料超收 5%/);
  assert.ok((swappedMiss.check ?? []).length > 0 || swappedMiss.status === 'pending' || swappedMiss.status === 'unknown', texts(swappedMiss));
});

test('公开合成自然题按已审操作或只读权限回答，缺入口仍追问', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  const published = await warehouse.publish();
  const receipt = join(warehouse.project, published.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-wh', policy);

  const dispatch = await search(mcp, '我这边按明细在签发任务，旁边普通库位被占了，还能继续签发吗？');
  assert.equal(dispatch.status, 'completed', texts(dispatch));
  assert.match(texts(dispatch), /不阻止签发|任务待领取/);
  assert.doesNotMatch(texts(dispatch), /不能继续整单确认/);

  const after = await search(mcp, '签发任务做完以后，货是不是已经放到货架上了？');
  assert.equal(after.status, 'completed', texts(after));
  assert.match(texts(after), /任务待领取|尚未落位/);
  assert.doesNotMatch(texts(after), /不能继续整单确认|已经落位/);

  const readonly = await search(mcp, '我现在只有打开单据查看进度的权限，能不能直接做提交写入？');
  assert.equal(readonly.status, 'completed', texts(readonly));
  assert.match(texts(readonly), /只读/);
  assert.match(texts(readonly), /写入权限/);
  assert.equal(readonly.clarify, undefined, texts(readonly));

  const unclear = await search(mcp, '库位被占了，这批货现在还能继续办吗？');
  assert.equal(unclear.status, 'clarify', texts(unclear));
  assert.equal(unclear.items.length, 0, texts(unclear));
  assert.doesNotMatch(texts(unclear), /不能继续整单确认|不阻止签发|任务待领取/);
});

test('检索候选参与澄清判断，定量样例不匹配时待核并保留通则', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  const buying = project(t, remote.endpoint, 'erpnext', 'buying-rg05', 'ds-rg05-buy');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  remote.grant('key-rg05-buy', 'ds-rg05-buy');
  const published = await warehouse.publish();
  const bought = await buying.publish();
  const receipt = join(warehouse.project, published.receipt);
  const buyReceipt = join(buying.project, bought.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  const buyPolicy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  writeFileSync(buyPolicy, JSON.stringify(policyFor(buyReceipt, 'buyer-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-wh', policy);
  const buyMcp = await connect(t, buyReceipt, 'key-rg05-buy', buyPolicy);

  const dispatch = await search(mcp, '收货单上的明细我准备派上架，旁边普通格子被占着，还能继续派吗？');
  assert.equal(dispatch.status, 'completed', texts(dispatch));
  assert.match(texts(dispatch), /不阻止签发|任务待领取/);
  assert.doesNotMatch(texts(dispatch), /不能继续整单确认/);

  const after = await search(mcp, '上架任务已经派出去了，货现在是不是已经放到架子上？');
  assert.equal(after.status, 'completed', texts(after));
  assert.match(texts(after), /任务待领取|尚未落位/);
  assert.doesNotMatch(texts(after), /不能继续整单确认|已经落位/);

  const readonly = await search(mcp, '账号只能查阅单据，现在能不能直接执行提交？');
  assert.equal(readonly.status, 'completed', texts(readonly));
  assert.match(texts(readonly), /只读/);
  assert.match(texts(readonly), /写入权限/);
  assert.equal(readonly.clarify, undefined, texts(readonly));

  const nearby = await search(mcp, '这批货旁边位置被占了，现在还能接着处理吗？');
  assert.equal(nearby.status, 'clarify', texts(nearby));
  assert.equal(nearby.items.length, 0, texts(nearby));
  assert.doesNotMatch(texts(nearby), /不能继续整单确认|不阻止签发|任务待领取/);

  const mismatch = await search(buyMcp, '普通库存按三位小数收，订了 96 件，物料超收 5%，全局 10%，收到 101.2 件，这票能不能入账？');
  assert.equal(mismatch.status, 'pending', texts(mismatch));
  assert.ok((mismatch.check ?? []).length > 0, texts(mismatch));
  assert.doesNotMatch(texts(mismatch), /134\.413 件不能通过|134\.412 件可以通过|订购 128 件且物料超收 5%/);
  assert.equal(mismatch.conclusion, undefined, texts(mismatch));

  const alt = await search(buyMcp, '普通库存三位小数，订购 96 件，物料超收 5%，全局 10%，准备收 101.2 件，按这个数记账行不行？');
  assert.equal(alt.status, 'pending', texts(alt));
  assert.doesNotMatch(texts(alt), /134\.413 件不能通过|134\.412 件可以通过/);

  const rule = await search(buyMcp, '物料超收比例和全局超收比例，眼下该先看哪一个？');
  assert.equal(rule.status, 'completed', texts(rule));
  assert.match(texts(rule), /优先/);
  assert.doesNotMatch(texts(rule), /134\.413 件不能通过/);
});

test('只读能力说明、已审别名线索和具体数量决策保持公开正反例', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  const buying = project(t, remote.endpoint, 'erpnext', 'buying-rg05', 'ds-rg05-buy');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  remote.grant('key-rg05-buy', 'ds-rg05-buy');
  const published = await warehouse.publish();
  const bought = await buying.publish();
  const receipt = join(warehouse.project, published.receipt);
  const buyReceipt = join(buying.project, bought.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  const buyPolicy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  writeFileSync(buyPolicy, JSON.stringify(policyFor(buyReceipt, 'buyer-rg05')));
  const mcp = await connect(t, receipt, 'key-rg05-wh', policy);
  const buyMcp = await connect(t, buyReceipt, 'key-rg05-buy', buyPolicy);

  const readonly = await search(mcp, '当前账号只具备浏览权限，现在动手改单据是否被允许？');
  assert.equal(readonly.status, 'completed', texts(readonly));
  assert.match(texts(readonly), /只读/);
  assert.match(texts(readonly), /写入权限/);
  assert.doesNotMatch(texts(readonly), /因此可以提交|已经具有签发权限/);

  const capability = await search(mcp, '现在去做提交写入，这一步是否成立？');
  assert.notEqual(capability.status, 'completed', texts(capability));
  assert.doesNotMatch(texts(capability), /因此可以提交|已经具有签发权限/);

  const line = await search(mcp, '我勾选收货明细后下发上架任务，旁边普通位置被占了，这次下发还能继续吗？');
  assert.equal(line.status, 'completed', texts(line));
  assert.match(texts(line), /不阻止签发|任务待领取/);
  assert.doesNotMatch(texts(line), /不能继续整单确认/);

  const untermed = await search(mcp, '我按每一行勾选后发出上架任务，旁边位置被占了还能发吗？');
  assert.equal(untermed.status, 'clarify', texts(untermed));
  assert.equal(untermed.items.length, 0, texts(untermed));

  const both = await search(mcp, '整单确认和明细签发我都可能做，现在还能继续吗？');
  assert.equal(both.status, 'clarify', texts(both));

  remote.setEmptyHits(true);
  const missed = await search(mcp, '当前账号只具备浏览权限，现在动手改单据是否被允许？');
  assert.equal(missed.status, 'unknown', texts(missed));
  assert.equal(missed.items.length, 0, texts(missed));
  remote.setEmptyHits(false);

  const judge = await search(buyMcp, '普通库存三位小数，订购 96 件，物料超收 5%，全局 10%，这次收到 101.2 件，请判断该数量是否落在允许范围。');
  assert.equal(judge.status, 'pending', texts(judge));
  assert.doesNotMatch(texts(judge), /134\.413 件不能通过|134\.412 件可以通过/);
  assert.equal(judge.conclusion, undefined, texts(judge));

  const audit = await search(buyMcp, '请核对这批普通库存、三位小数、订购 80 件、物料超收 5%、全局 10%、拟收 90.125 件是否超出当前上限。');
  assert.equal(audit.status, 'pending', texts(audit));
  assert.doesNotMatch(texts(audit), /134\.413 件不能通过|134\.412 件可以通过/);

  const ratio = await search(buyMcp, '物料超收比例不是零的时候，计算时先看哪一个比例？');
  assert.equal(ratio.status, 'completed', texts(ratio));
  assert.match(texts(ratio), /优先/);
});

test('两个岗位的正常会话、错用目标和启动失败可区分，空结果保持缺证', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  const buying = project(t, remote.endpoint, 'erpnext', 'buying-rg05', 'ds-rg05-buy');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  remote.grant('key-rg05-buy', 'ds-rg05-buy');
  const published = await warehouse.publish();
  const bought = await buying.publish();
  const receipt = join(warehouse.project, published.receipt);
  const buyReceipt = join(buying.project, bought.receipt);
  const policy = join(warehouse.workspace, 'policy.json');
  const buyPolicy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'clerk-rg05')));
  writeFileSync(buyPolicy, JSON.stringify(policyFor(buyReceipt, 'buyer-rg05')));

  const start = async (target: string, key: string, policyFile: string | undefined) => {
    const child = spawn(process.execPath, [entry, 'mcp', '--rag-release', target], {
      env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: key, ONTOWICK_QUERY_POLICY_FILE: policyFile, ONTOWICK_MCP_POLICY: undefined },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', value => { stderr += value; });
    const closed = once(child, 'close');
    t.after(async () => { child.kill(); await closed; });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'rg05', version: '1' } } }) + '\n');
    const line = await Promise.race([
      lines.next(),
      closed.then(() => ({ done: true, value: undefined })),
    ]);
    if (line.done) {
      const [code] = await closed;
      return { ok: false as const, stderr, code };
    }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return {
      ok: true as const,
      call: async (question: string) => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ontowick_rag_search', arguments: { question } } }) + '\n');
        const reply = await lines.next();
        assert.ok(!reply.done, 'MCP 连接提前退出');
        return JSON.parse(reply.value);
      },
    };
  };

  const clerk = await start(receipt, 'key-rg05-wh', policy);
  assert.equal(clerk.ok, true, clerk.ok ? '' : clerk.stderr);
  if (clerk.ok) {
    const normal = await clerk.call('我现在做整单确认，货架刚被别人占了，这批货确认了就能派上架吗？');
    assert.equal(normal.result.structuredContent.status, 'completed', texts(normal));
    const empty = await clerk.call('今天食堂中午吃什么？');
    assert.equal(empty.result.structuredContent.status, 'unknown', texts(empty));
    assert.equal(empty.result.structuredContent.items.length, 0, texts(empty));
  }

  const buyer = await start(buyReceipt, 'key-rg05-buy', buyPolicy);
  assert.equal(buyer.ok, true, buyer.ok ? '' : buyer.stderr);

  const crossed = await start(buyReceipt, 'key-rg05-wh', policy);
  assert.equal(crossed.ok, false);
  if (!crossed.ok) {
    assert.match(crossed.stderr, /RAG_QUERY_UNAUTHORIZED/);
    assert.doesNotMatch(crossed.stderr, /key-rg05|policy\.json|Temp/);
    assert.equal(crossed.code, 1);
  }

  const reverse = await start(receipt, 'key-rg05-buy', buyPolicy);
  assert.equal(reverse.ok, false);
  if (!reverse.ok) assert.match(reverse.stderr, /RAG_QUERY_UNAUTHORIZED/);

  const missing = await start(receipt, 'key-rg05-wh', undefined);
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.match(missing.stderr, /RAG_MCP_STARTUP_FAILED/);
    assert.doesNotMatch(missing.stderr, /RAG_QUERY_UNAUTHORIZED/);
  }
});

test('结论条件和下一步必须落在已批准正文中，口语问法不写入结论', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const warehouse = project(t, remote.endpoint, 'warehouse', 'warehouse-rg05', 'ds-rg05-wh');
  remote.grant('key-rg05-wh', 'ds-rg05-wh');
  const destination = JSON.parse(readFileSync(join(warehouse.project, '.product-docs/rag-distribution.json'), 'utf8'));
  destination.items[0].conclusion = '这段结论没有出现在已批准正文里。';
  writeFileSync(join(warehouse.project, '.product-docs/rag-distribution.json'), JSON.stringify(destination));
  const rejected = await warehouse.cli(['rag', 'export']);
  assert.equal(rejected.status, 'blocked', JSON.stringify(rejected));

  destination.items[0].conclusion = warehouseItems[0].conclusion;
  destination.items[0].questions = ['没写进正文的口语问法能不能当结论？'];
  writeFileSync(join(warehouse.project, '.product-docs/rag-distribution.json'), JSON.stringify(destination));
  const exported = await warehouse.cli(['rag', 'export']);
  assert.equal(exported.status, 'completed', JSON.stringify(exported));
  const chunk = JSON.parse(readFileSync(join(warehouse.project, exported.directory, 'entries.jsonl'), 'utf8').trim().split('\n')
    .find((line: string) => line.includes(warehouseItems[0].title))!);
  assert.equal(chunk.conclusion, warehouseItems[0].conclusion);
  assert.match(chunk.text, new RegExp(warehouseItems[0].conclusion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual(chunk.questions, ['没写进正文的口语问法能不能当结论？']);
  assert.doesNotMatch(chunk.text, /没写进正文的口语问法能不能当结论/);
});
