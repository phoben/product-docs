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
const entry = process.env.RG06_ENTRY ?? path('../src/index.ts');
const maintainerKey = 'rg06-excluded-maintainer-key';
const claims = [
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003',
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0004',
];
const freeze = JSON.parse(readFileSync(path('../fixtures/rg-06/freeze.json'), 'utf8'));
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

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

const publicQuestions = {
  mismatch: '普通库存按三位小数收货，订购 72 件，物料超收 5%，全局 10%，拟收 80.5 件，这票能不能过账？',
  exact: '普通库存角色按三位小数收货，订购 128 件，物料超收 5%，全局 10%，先收货再核对 134.413 件，这票能不能入账？',
  general: '物料超收比例不是零时，计算超收应先看物料比例还是全局比例？',
  swapped: '普通库存按三位小数收货，订购 72 件，物料超收 10%，全局 5%，拟收 80.5 件，这票能不能过账？',
  missingGate: '订购 72 件，物料超收 5%，全局 10%，拟收 80.5 件，这票能不能过账？',
};

type Chunk = { id: string; content: string };
type Doc = { id: string; name: string; chunks: Chunk[] };
type ExcludedExample = { reference: string; unmatched_conditions: string[] };
type SearchItem = {
  title: string; text: string; reference: string; conditions: string[];
  conclusion?: string; next_action?: string;
};
type SearchData = {
  status: string; question?: string; knowledge_revision: number; permission_version: string;
  items: SearchItem[]; next_cursor?: string; check?: string[]; conclusion?: string; next_action?: string;
  excluded_examples?: ExcludedExample[];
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
  let emptyHits = false;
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
      if (holdRetrieval) {
        const current = holdRetrieval;
        holdRetrieval = undefined;
        await current();
      }
      const question = String(body.question ?? '');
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
    setEmptyHits(value: boolean) { emptyHits = value; },
    holdNextRetrieval(handler: () => Promise<void>) { holdRetrieval = handler; },
  };
}

function project(t: TestContext, endpoint: string, projectName: string, dataset: string, options: {
  items?: typeof erpnextItems; omit?: string;
} = {}) {
  const prepared = JSON.parse(execFileSync(process.execPath,
    [path('../fixtures/rg-05/prepare.mjs'), entry, 'erpnext', projectName], { encoding: 'utf8' }));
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
  const catalog = options.items ?? erpnextItems;
  const published = catalog.filter(item => item.target !== options.omit);
  const selected = claims.filter(target => target !== options.omit);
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
  return { project: root, workspace: prepared.workspace as string, cli, publish };
}

function pinOf(receipt: string) {
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  return { seal: indexed.seal, manifest_digest: indexed.manifest_digest, dataset: indexed.dataset, document: indexed.document };
}

function policyFor(receipt: string, subject: string, extra: Record<string, unknown> = {}) {
  const directory = dirname(receipt);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  return {
    subject, permissionVersion: '1', project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexed.knowledge_revision,
    releases: [pinOf(receipt)], ...extra,
  };
}

function deploymentNotice(receipt: string, deployment: string, sequence: number, held?: string[]) {
  const directory = dirname(receipt);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  return {
    project: manifest.project, deployment, sequence, kind: 'activate', product_version: manifest.product_version,
    knowledge_revision: JSON.parse(readFileSync(receipt, 'utf8')).knowledge_revision, ...pinOf(receipt),
    ...(held ? { held } : {}),
  };
}

async function connect(t: TestContext, receipt: string, key: string, policyFile: string, deploymentFile?: string) {
  const child = spawn(process.execPath, [entry, 'mcp', '--rag-release', receipt], {
    env: {
      ...process.env, ONTOWICK_RAGFLOW_API_KEY: key, ONTOWICK_QUERY_POLICY_FILE: policyFile, ONTOWICK_MCP_POLICY: undefined,
      ...(deploymentFile ? { ONTOWICK_RAG_DEPLOYMENT_FILE: deploymentFile } : { ONTOWICK_RAG_DEPLOYMENT_FILE: undefined }),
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
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'rg06-excluded', version: '1' } });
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

test('新公开合成问法不进入冻结留出摘要', () => {
  const frozen = new Set(freeze.questions.map((item: { question_sha256: string }) => item.question_sha256));
  for (const question of Object.values(publicQuestions)) {
    assert.equal(frozen.has(sha(question)), false, question);
  }
});

test('数量门槛未匹配时公开检索只返回同版引用和未对应门槛', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const buying = project(t, remote.endpoint, 'buying-rg06-excluded', 'ds-rg06-excluded');
  remote.grant('key-rg06-excluded', 'ds-rg06-excluded');
  const published = await buying.publish();
  const receipt = join(buying.project, published.receipt);
  const policy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'buyer-rg06-excluded')));
  const mcp = await connect(t, receipt, 'key-rg06-excluded', policy);

  const found = await search(mcp, publicQuestions.mismatch);
  assert.equal(found.status, 'pending', texts(found));
  assert.ok((found.check ?? []).length > 0, texts(found));
  assert.match(texts(found.items), /非零物料比例优先|零比例才用全局上限|缺少实时配置/);
  assert.equal(found.conclusion, undefined, texts(found));
  assert.equal(found.next_action, undefined, texts(found));
  assert.doesNotMatch(texts(found.items), /134\.413 件不能通过|134\.412 件可以通过|订购 128 件且物料超收 5%/);
  assert.ok(Array.isArray(found.excluded_examples), texts(found));
  assert.ok((found.excluded_examples ?? []).length > 0, texts(found));
  assert.ok((found.excluded_examples ?? []).length <= 2, texts(found));
  for (const item of found.excluded_examples ?? []) {
    assert.deepEqual(Object.keys(item).sort(), ['reference', 'unmatched_conditions']);
    assert.match(item.reference, /^manual\.md#rule-[a-f0-9]{32}$/);
    assert.ok(item.unmatched_conditions.length > 0, texts(item));
    assert.ok(item.unmatched_conditions.every(condition =>
      ['普通库存', '三位小数', '128件', '物料超收5%', '全局10%', '134.413件', '收货'].includes(condition)), texts(item));
    assert.equal(item.unmatched_conditions.includes('128件'), true, texts(item));
    assert.equal(item.unmatched_conditions.includes('134.413件'), true, texts(item));
    assert.doesNotMatch(texts(item), /已核验|当前不满足|不能通过|可以通过/);
  }
  assert.ok(found.next_cursor, texts(found));
});

test('门槛全部对应时仍按原样例作答，通则和零命中不补排除说明', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const buying = project(t, remote.endpoint, 'buying-rg06-exact', 'ds-rg06-exact');
  remote.grant('key-rg06-exact', 'ds-rg06-exact');
  const published = await buying.publish();
  const receipt = join(buying.project, published.receipt);
  const policy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'buyer-rg06-exact')));
  const mcp = await connect(t, receipt, 'key-rg06-exact', policy);

  const exact = await search(mcp, publicQuestions.exact);
  assert.equal(exact.status, 'completed', texts(exact));
  assert.match(texts(exact), /134\.413 件不能通过/);
  assert.equal(exact.excluded_examples, undefined, texts(exact));

  const general = await search(mcp, publicQuestions.general);
  assert.equal(general.status, 'completed', texts(general));
  assert.match(texts(general), /优先/);
  assert.equal(general.excluded_examples, undefined, texts(general));
  assert.doesNotMatch(texts(general), /134\.413 件不能通过|excluded_examples/);

  const swapped = await search(mcp, publicQuestions.swapped);
  assert.equal(swapped.status, 'pending', texts(swapped));
  assert.ok((swapped.excluded_examples ?? []).some(item =>
    item.unmatched_conditions.includes('物料超收5%') && item.unmatched_conditions.includes('全局10%')), texts(swapped));
  assert.doesNotMatch(texts(swapped.items), /134\.413 件不能通过|134\.412 件可以通过/);

  const missing = await search(mcp, publicQuestions.missingGate);
  assert.equal(missing.status, 'pending', texts(missing));
  assert.ok((missing.excluded_examples ?? []).some(item =>
    item.unmatched_conditions.includes('普通库存') && item.unmatched_conditions.includes('三位小数')), texts(missing));

  remote.setEmptyHits(true);
  const missed = await search(mcp, publicQuestions.mismatch);
  assert.equal(missed.status, 'unknown', texts(missed));
  assert.equal(missed.items.length, 0, texts(missed));
  assert.equal(missed.excluded_examples, undefined, texts(missed));
  assert.doesNotMatch(texts(missed), /128件|134\.413件|收货数量精度边界/);
});

test('样例或决定性关系被扣留时不泄露排除引用，关系链也不能带回样例正文', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const relatedItems = erpnextItems.map(item => item.target === claims[1]
    ? { ...item, relations: [claims[3]] }
    : item.target === claims[0] ? { ...item, relations: [claims[1]] } : item);
  const heldRelation = project(t, remote.endpoint, 'buying-rg06-hold-rel', 'ds-rg06-hold-rel', {
    items: relatedItems, omit: claims[3],
  });
  const heldSelf = project(t, remote.endpoint, 'buying-rg06-hold-self', 'ds-rg06-hold-self');
  remote.grant('key-rg06-hold-rel', 'ds-rg06-hold-rel');
  remote.grant('key-rg06-hold-self', 'ds-rg06-hold-self');
  const relatedPublished = await heldRelation.publish();
  const selfPublished = await heldSelf.publish();
  const relatedReceipt = join(heldRelation.project, relatedPublished.receipt);
  const selfReceipt = join(heldSelf.project, selfPublished.receipt);
  const relatedPolicy = join(heldRelation.workspace, 'policy.json');
  writeFileSync(relatedPolicy, JSON.stringify(policyFor(relatedReceipt, 'buyer-hold-rel')));
  const relatedMcp = await connect(t, relatedReceipt, 'key-rg06-hold-rel', relatedPolicy);

  const related = await search(relatedMcp, publicQuestions.mismatch);
  assert.equal(related.excluded_examples, undefined, texts(related));
  assert.doesNotMatch(texts(related), /收货数量精度边界|134\.413 件不能通过|134\.412 件可以通过/);

  const sample = JSON.parse(readFileSync(join(heldSelf.project, selfPublished.directory, 'entries.jsonl'), 'utf8')
    .trim().split('\n').find((line: string) => line.includes('收货数量精度边界'))!);
  const notice = join(heldSelf.workspace, 'deploy.json');
  writeFileSync(notice, JSON.stringify(deploymentNotice(selfReceipt, 'buyer-hold-self', 1, [sample.id])));
  const deployed = await heldSelf.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice });
  assert.equal(deployed.status, 'completed', texts(deployed));
  const selfPolicy = join(heldSelf.workspace, 'policy.json');
  writeFileSync(selfPolicy, JSON.stringify(policyFor(selfReceipt, 'buyer-hold-self', { deployment: 'buyer-hold-self' })));
  const selfMcp = await connect(t, selfReceipt, 'key-rg06-hold-self', selfPolicy, notice);
  const held = await search(selfMcp, publicQuestions.mismatch);
  assert.equal(held.excluded_examples, undefined, texts(held));
  assert.doesNotMatch(texts(held), /收货数量精度边界|134\.413 件不能通过|134\.412 件可以通过/);
  assert.equal((held.items ?? []).some(item => item.reference === sample.reference), false, texts(held));

  const chained = project(t, remote.endpoint, 'buying-rg06-chain', 'ds-rg06-chain', { items: relatedItems });
  remote.grant('key-rg06-chain', 'ds-rg06-chain');
  const chainedPublished = await chained.publish();
  const chainedReceipt = join(chained.project, chainedPublished.receipt);
  const chainedPolicy = join(chained.workspace, 'policy.json');
  writeFileSync(chainedPolicy, JSON.stringify(policyFor(chainedReceipt, 'buyer-chain')));
  const chainedMcp = await connect(t, chainedReceipt, 'key-rg06-chain', chainedPolicy);
  const general = await search(chainedMcp, publicQuestions.general);
  assert.equal(general.status, 'completed', texts(general));
  assert.equal(general.excluded_examples, undefined, texts(general));
  assert.doesNotMatch(texts(general.items), /134\.413 件不能通过|134\.412 件可以通过|收货数量精度边界/);
});

test('二次授权后按当前可见性和关系丢掉已失效的排除说明', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const buying = project(t, remote.endpoint, 'buying-rg06-reauth', 'ds-rg06-reauth');
  remote.grant('key-rg06-reauth', 'ds-rg06-reauth');
  const published = await buying.publish();
  const receipt = join(buying.project, published.receipt);
  const notice = join(buying.workspace, 'deploy.json');
  writeFileSync(notice, JSON.stringify(deploymentNotice(receipt, 'buyer-reauth', 1)));
  const deployed = await buying.cli(['rag', 'deploy'], { ONTOWICK_RAG_DEPLOYMENT_FILE: notice });
  assert.equal(deployed.status, 'completed', texts(deployed));
  const policy = join(buying.workspace, 'policy.json');
  writeFileSync(policy, JSON.stringify(policyFor(receipt, 'buyer-reauth', { deployment: 'buyer-reauth' })));
  const mcp = await connect(t, receipt, 'key-rg06-reauth', policy, notice);

  const before = await search(mcp, publicQuestions.mismatch);
  assert.ok((before.excluded_examples ?? []).length > 0, texts(before));

  let resume: (() => void) | undefined;
  let started: (() => void) | undefined;
  const began = new Promise<void>(resolve => { started = resolve; });
  remote.holdNextRetrieval(async () => {
    started!();
    await new Promise<void>(resolve => { resume = resolve; });
  });
  const pending = mcp.call('ontowick_rag_search', { question: publicQuestions.mismatch });
  await began;
  const distribution = JSON.parse(readFileSync(join(buying.project, '.product-docs/rag-distribution.json'), 'utf8'));
  writeFileSync(join(buying.project, '.product-docs/rag-distribution.json'), JSON.stringify({
    ...distribution, items: distribution.items.filter((item: { target: string }) => item.target !== claims[1]),
    withdrawn: [claims[1]],
  }));
  resume!();
  const after = await pending;
  const payload = (after.result?.structuredContent ?? after) as SearchData;
  assert.equal(payload.excluded_examples, undefined, texts(after));
  assert.doesNotMatch(texts(payload), /收货数量精度边界|134\.413 件不能通过|134\.412 件可以通过/);
});
