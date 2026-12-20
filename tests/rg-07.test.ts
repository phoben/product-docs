import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleLifecycleEvent } from '../src/core/events.ts';

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const entry = process.env.RG07_ENTRY ?? path('../src/index.ts');
const apiKey = 'rg07-test-key';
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
        return send(0, { chunks: doc.chunks.filter(chunk => chunk.available).map(chunk => ({ id: chunk.id, content: chunk.content })), total: doc.chunks.filter(chunk => chunk.available).length });
      }
      if (request.method === 'POST') {
        const content = String(body.content ?? '');
        posted.push(content);
        doc.chunks.push({ id: 'chunk' + next++, content, available: !holdIndex });
        return send(0, { chunk: { id: 'chunk' + next, content } });
      }
      if (request.method === 'DELETE') {
        const ids = new Set(Array.isArray(body.chunk_ids) ? body.chunk_ids.map(String) : []);
        doc.chunks = doc.chunks.filter(chunk => !ids.has(chunk.id));
        return send(0, { deleted_count: ids.size });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/v1/retrieval') {
      const dataset = Array.isArray(body.dataset_ids) ? String(body.dataset_ids[0]) : '';
      const documentIds = Array.isArray(body.document_ids) ? body.document_ids.map(String) : [];
      const found = documents.filter(doc => documentIds.includes(doc.id)).flatMap(doc =>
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
    setHoldIndex(value: boolean) { holdIndex = value; },
    setOffline(value: boolean) { offline = value; },
    releaseHeld() {
      holdIndex = false;
      for (const doc of docs.values()) for (const chunk of doc.chunks) chunk.available = true;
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
      cwd: project, env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: apiKey, ONTOWICK_MCP_POLICY: undefined, ...env },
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
    write('.product-docs/inputs/select.json', { ...binding, purpose: 'rag', revision, targets });
    write('.product-docs/rag-distribution.json', {
      version: 1, project: 'warehouse-demo', knowledge_digest: grant.digest, endpoint,
      dataset: 'demo-dataset',
      items: targets.map(target => ({ target, title: titles[target], questions: [questions[target]] })),
      ...(extra.withdrawn ? { withdrawn: extra.withdrawn } : {}),
    });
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
    return { digest: accepted.digest as string, revision: accepted.revision as number, items: nextItems };
  };
  return { project, cli, read, write, authorize, republishText, digest, items };
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function receiptPath(project: string, published: { receipt: string }) {
  return join(project, published.receipt);
}

function readerPolicy(receipt: string, releases: unknown[] | 'keep' = 'keep') {
  const directory = dirname(receipt);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  const indexed = JSON.parse(readFileSync(receipt, 'utf8'));
  const policyFile = join(dirname(dirname(dirname(dirname(receipt)))), 'rag-policy.json');
  const pin = { seal: indexed.seal, manifest_digest: indexed.manifest_digest, dataset: indexed.dataset, document: indexed.document };
  writeFileSync(policyFile, JSON.stringify({
    subject: 'rg07-reader', permissionVersion: '1', project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexed.knowledge_revision,
    releases: releases === 'keep' ? [pin] : releases,
    ...(releases !== 'keep' ? { withdrawn: [pin] } : {}),
  }));
  return policyFile;
}

async function mcp(receipt: string, policyFile: string) {
  const child = spawn(process.execPath, [entry, 'mcp', '--rag-release', receipt], {
    env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: apiKey, ONTOWICK_QUERY_POLICY_FILE: policyFile, ONTOWICK_MCP_POLICY: undefined },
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
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rg07', version: '1.0.0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    list: () => request('tools/list', {}),
    call: (name: string, args: object) => request('tools/call', { name, arguments: args }),
    close: () => { child.stdin.end(); child.kill(); },
  };
}

async function mcpSearch(receipt: string, question: string) {
  const session = await mcp(receipt, readerPolicy(receipt));
  try {
    const items: unknown[] = [];
    let cursor: string | undefined;
    let last: { items?: unknown[]; next_cursor?: string; status?: string } | undefined;
    for (;;) {
      const reply = await session.call('ontowick_rag_search', cursor ? { question, cursor } : { question });
      last = reply.result?.structuredContent;
      if (!last) return last;
      items.push(...(last.items ?? []));
      cursor = last.next_cursor;
      if (!cursor) return { ...last, items };
    }
  } finally {
    session.close();
  }
}

test('会话结束只记录受影响规则，不把未批准发布写入用户库', { timeout: 90000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const ended = await handleLifecycleEvent(f.project, {
    kind: 'SessionEnd', project_id: 'project', worktree_id: 'worktree', session_id: 'rg07-session',
  });
  assert.equal(ended.status, 'completed');
  const impact = f.read('.product-docs/rag-impact.json');
  assert.equal(impact.distributed, false);
  assert.equal(impact.affected.length, 3);
  assert.equal(remote.chunkContents().length, 0);
  const recovered = await f.cli(['rag', 'recover']);
  assert.equal(recovered.code, 'RAG_RELEASE_REQUIRED', JSON.stringify(recovered));
  f.write('.product-docs/selection-grants.json', { grants: [f.read('.product-docs/selection-grants.json').grants[0]] });
  const blocked = await f.cli(['rag', 'release']);
  assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
  assert.equal(remote.chunkContents().length, 0);
});

test('正式发布后可按范围对账，重复恢复不产生副本', { timeout: 90000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  await handleLifecycleEvent(f.project, {
    kind: 'Stop', project_id: 'project', worktree_id: 'worktree', session_id: 'rg07-stop',
  });
  const released = await f.cli(['rag', 'release']);
  assert.equal(released.status, 'completed', JSON.stringify(released));
  assert.equal(released.report.adopted, 3);
  assert.equal(released.report.indexed, 3);
  assert.equal(released.report.queryable, 3);
  assert.equal(released.report.withdrawn, 0);
  assert.equal(released.report.pending, 0);
  assert.equal(released.report.confirmed, true);
  assert.ok(released.report.elapsed_ms >= 0);
  assert.ok(Number.isFinite(released.report.release_to_query_ms) && released.report.release_to_query_ms >= 0);
  assert.equal(released.report.scope, 'receiving');
  const posted = remote.posted.length;
  await handleLifecycleEvent(f.project, {
    kind: 'SessionEnd', project_id: 'project', worktree_id: 'worktree', session_id: 'rg07-session',
  });
  await handleLifecycleEvent(f.project, {
    kind: 'SessionEnd', project_id: 'project', worktree_id: 'worktree', session_id: 'rg07-session',
  });
  const recovered = await f.cli(['rag', 'recover']);
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
  assert.equal(remote.posted.length, posted);
  assert.equal(remote.chunkContents().length, 3);
  const status = await f.cli(['rag', 'status']);
  assert.equal(status.report.queryable, 3, JSON.stringify(status));
  const found = await mcpSearch(receiptPath(f.project, released), questions[firstThree[0]]);
  assert.match(found.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 5%/);
});

test('同一合成库完成升级、撤权和失败恢复，未确认时不扩大结果', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const first = await f.cli(['rag', 'release']);
  assert.equal(first.status, 'completed', JSON.stringify(first));
  const revised = '<!-- product-docs:begin body -->\n普通 A 仓允许超收时，按订单累计数量验收，最多超收 8%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await f.republishText(firstThree[0], revised);
  f.authorize(firstThree, { digest: next.digest, revision: next.revision, items: next.items });
  remote.setHoldIndex(true);
  const pending = await f.cli(['rag', 'release'], { ONTOWICK_RAG_CONFIRM_BUDGET_MS: '1200' });
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.equal(pending.report.queryable, 0, JSON.stringify(pending.report));
  assert.equal(pending.report.confirmed, false);
  remote.setOffline(true);
  const unconfirmed = await f.cli(['rag', 'status']);
  assert.equal(unconfirmed.report.queryable, 0, JSON.stringify(unconfirmed));
  remote.setOffline(false);
  remote.releaseHeld();
  const recovered = await f.cli(['rag', 'recover']);
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
  const upgraded = await mcpSearch(receiptPath(f.project, recovered), questions[firstThree[0]]);
  assert.match(upgraded.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 8%/);
  const receipt = receiptPath(f.project, recovered);
  const policy = readerPolicy(receipt, []);
  const revoked = await f.cli(['rag', 'status'], { ONTOWICK_QUERY_POLICY_FILE: policy });
  assert.equal(revoked.report.queryable, 0, JSON.stringify(revoked));
  const exportsDir = '.product-docs/exports';
  const reportName = readdirSync(join(f.project, exportsDir)).find(name => name.startsWith('rag-report-'));
  assert.ok(reportName);
  const persisted = f.read(exportsDir + '/' + reportName);
  assert.equal(persisted.queryable, 0);
  assert.equal(persisted.confirmed, false);
  const denied = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [entry, 'mcp', '--rag-release', receipt], {
      env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: apiKey, ONTOWICK_QUERY_POLICY_FILE: policy, ONTOWICK_MCP_POLICY: undefined },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stderr }));
  });
  assert.notEqual(denied.code, 0);
  assert.match(denied.stderr, /RAG_QUERY_UNAUTHORIZED/);
  assert.doesNotMatch(denied.stderr, /最多超收 8%/);
});

test('反馈默认关闭，启用后只接受授权读者的脱敏分类', { timeout: 90000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const released = await f.cli(['rag', 'release']);
  const receipt = receiptPath(f.project, released);
  const policy = readerPolicy(receipt);
  const closed = await mcp(receipt, policy);
  try {
    const listed = await closed.list();
    assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ['ontowick_rag_search', 'ontowick_rag_reference']);
  } finally {
    closed.close();
  }
  f.write('.product-docs/inputs/rag-feedback.json', {
    category: 'no_hit', question: '联系 13800138000 或 clerk@example.com 后仍查不到暂缓确认',
  });
  const disabled = await f.cli(['rag', 'feedback'], { ONTOWICK_QUERY_POLICY_FILE: policy });
  assert.equal(disabled.code, 'RAG_FEEDBACK_DISABLED', JSON.stringify(disabled));
  f.write('.product-docs/rag-feedback.json', { version: 1, enabled: true });
  const unauthorized = await f.cli(['rag', 'feedback']);
  assert.equal(unauthorized.code, 'RAG_FEEDBACK_UNAUTHORIZED', JSON.stringify(unauthorized));
  const opened = await mcp(receipt, policy);
  try {
    const listed = await opened.list();
    assert.equal(listed.result.tools.some((tool: { name: string }) => tool.name === 'ontowick_rag_feedback'), true);
    const submitted = await opened.call('ontowick_rag_feedback', {
      category: 'repeated_clarification', question: '还是分不清该问谁，电话 13900139000',
    });
    assert.equal(submitted.result.structuredContent.status, 'completed', JSON.stringify(submitted));
  } finally {
    opened.close();
  }
  const accepted = await f.cli(['rag', 'feedback'], { ONTOWICK_QUERY_POLICY_FILE: policy });
  assert.equal(accepted.status, 'completed', JSON.stringify(accepted));
  const listed = await f.cli(['rag', 'feedback-list']);
  assert.equal(listed.status, 'completed', JSON.stringify(listed));
  assert.equal(listed.pending, 2);
  assert.equal(listed.items.length, 2);
  const ledger = f.read('.product-docs/rag-feedback/ledger.json');
  const stored = JSON.stringify(ledger);
  assert.equal(ledger.items.length, 2);
  assert.equal(stored.includes('13800138000'), false);
  assert.equal(stored.includes('clerk@example.com'), false);
  assert.equal(stored.includes('question'), false);
  assert.equal(ledger.items[1].category, 'no_hit');
  assert.equal(ledger.items[1].project, 'warehouse-demo');
  assert.equal(ledger.items[1].scope, 'receiving');
  assert.equal(typeof ledger.items[1].role, 'string');
  assert.equal(Number.isSafeInteger(ledger.items[1].knowledge_revision), true);
  assert.equal(ledger.items[1].permission_version, '1');
  assert.equal(ledger.items[1].subject, 'rg07-reader');
  assert.equal(listed.items[1].question_redacted, undefined);
  assert.equal(listed.items[1].question_digest, undefined);
  f.write('.product-docs/inputs/rag-feedback.json', {
    category: 'correction', question: '这条答复不对', association: { target: 'claim_not_in_scope_0001' },
  });
  const scoped = await f.cli(['rag', 'feedback'], { ONTOWICK_QUERY_POLICY_FILE: policy });
  assert.equal(scoped.code, 'RAG_FEEDBACK_SCOPE_UNCONFIRMED', JSON.stringify(scoped));
});

test('未解决问题经授权反馈、人工复核和正式发布后可重问到依据', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const first = await f.cli(['rag', 'release']);
  const receipt = receiptPath(f.project, first);
  const missed = await mcpSearch(receipt, questions[fourth]);
  assert.equal(missed.status, 'unknown', JSON.stringify(missed));
  f.write('.product-docs/rag-feedback.json', { version: 1, enabled: true });
  const policy = readerPolicy(receipt);
  f.write('.product-docs/inputs/rag-feedback.json', { category: 'no_hit', question: questions[fourth] });
  const submitted = await f.cli(['rag', 'feedback'], { ONTOWICK_QUERY_POLICY_FILE: policy });
  assert.equal(submitted.status, 'completed', JSON.stringify(submitted));
  const before = await f.cli(['knowledge', 'read']);
  f.write('.product-docs/inputs/rag-feedback-review.json', {
    id: submitted.id, decision: 'accept', reason: '合成读者确认该问法缺少已批准条目',
  });
  const reviewed = await f.cli(['rag', 'feedback-review', '--yes']);
  assert.equal(reviewed.knowledge_unchanged, true, JSON.stringify(reviewed));
  const after = await f.cli(['knowledge', 'read']);
  assert.equal(after.digest, before.digest);
  f.authorize([...firstThree, fourth]);
  const released = await f.cli(['rag', 'release']);
  assert.equal(released.status, 'completed', JSON.stringify(released));
  const found = await mcpSearch(receiptPath(f.project, released), questions[fourth]);
  assert.match(found.items.map((item: { text: string }) => item.text).join('\n'), /暂缓确认/);
  assert.match(found.items[0].reference, /^manual\.md#rule-[a-f0-9]{32}$/);
});

test('暂停分发后仍可本地查询，恢复须沿用现有授权', { timeout: 90000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const released = await f.cli(['rag', 'release']);
  assert.equal(released.status, 'completed', JSON.stringify(released));
  const paused = await f.cli(['rag', 'pause', '--yes']);
  assert.equal(paused.paused, true, JSON.stringify(paused));
  const blocked = await f.cli(['rag', 'release']);
  assert.equal(blocked.code, 'RAG_DISTRIBUTION_PAUSED', JSON.stringify(blocked));
  const local = await f.cli(['search', '超收']);
  assert.equal(local.status, 'completed', JSON.stringify(local));
  assert.ok((local.results ?? local.hits ?? []).length > 0 || JSON.stringify(local).includes('超收'));
  const still = await mcpSearch(receiptPath(f.project, released), questions[firstThree[0]]);
  assert.match(still.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 5%/);
  f.write('.product-docs/selection-grants.json', { grants: [f.read('.product-docs/selection-grants.json').grants[0]] });
  const denied = await f.cli(['rag', 'resume', '--yes']);
  assert.equal(denied.status, 'blocked', JSON.stringify(denied));
  f.authorize(firstThree);
  const resumed = await f.cli(['rag', 'resume', '--yes']);
  assert.equal(resumed.paused, false, JSON.stringify(resumed));
  const again = await f.cli(['rag', 'recover']);
  assert.equal(again.status, 'completed', JSON.stringify(again));
});

function formalRecord(project: string) {
  const directory = join(project, '.product-docs/exports');
  if (!existsSync(directory)) return undefined;
  const name = readdirSync(directory).find(item => /^rag-formal-[a-f0-9]{24}\.json$/.test(item));
  return name ? JSON.parse(readFileSync(join(directory, name), 'utf8')) : undefined;
}

async function waitFor(check: () => boolean, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('等待条件超时');
}

test('等量换版未发布或撤回未确认时，不把旧版标成当前可查', { timeout: 90000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const first = await f.cli(['rag', 'release']);
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.equal(first.report.queryable, 3);
  const revised = '<!-- product-docs:begin body -->\n普通 A 仓允许超收时，按订单累计数量验收，最多超收 8%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await f.republishText(firstThree[0], revised);
  f.authorize(firstThree, { digest: next.digest, revision: next.revision, items: next.items });
  const stale = await f.cli(['rag', 'status']);
  assert.equal(stale.report.queryable, 0, JSON.stringify(stale));
  assert.equal(stale.report.confirmed, false);
  assert.equal(stale.remaining, 3);
  const stillOld = await mcpSearch(receiptPath(f.project, first), questions[firstThree[0]]);
  assert.match(stillOld.items.map((item: { text: string }) => item.text).join('\n'), /最多超收 5%/);
  f.authorize(firstThree.slice(0, 2), { digest: next.digest, revision: next.revision, items: next.items, withdrawn: [firstThree[2]] });
  const pendingWithdraw = await f.cli(['rag', 'status']);
  assert.equal(pendingWithdraw.report.queryable, 0, JSON.stringify(pendingWithdraw));
  assert.equal(pendingWithdraw.report.withdrawn, 0, JSON.stringify(pendingWithdraw));
  assert.equal(pendingWithdraw.report.confirmed, false);
});

test('正式意图持久化后中断可恢复，未审批或清单变更仍拒绝', { timeout: 120000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  remote.setHoldIndex(true);
  const child = spawn(process.execPath, [entry, 'rag', 'release', '--json'], {
    cwd: f.project,
    env: { ...process.env, ONTOWICK_RAGFLOW_API_KEY: apiKey, ONTOWICK_MCP_POLICY: undefined, ONTOWICK_RAG_CONFIRM_BUDGET_MS: '20000' },
  });
  child.stdout.resume();
  child.stderr.resume();
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await waitFor(() => formalRecord(f.project)?.phase === 'intended', 30000);
  assert.equal(child.exitCode, null);
  child.kill();
  await new Promise<void>(resolve => child.on('close', () => resolve()));
  const interrupted = formalRecord(f.project);
  assert.equal(interrupted.phase, 'intended');
  assert.equal(interrupted.seal.length, 64);
  remote.releaseHeld();
  f.write('.product-docs/selection-grants.json', { grants: [f.read('.product-docs/selection-grants.json').grants[0]] });
  const unapproved = await f.cli(['rag', 'recover']);
  assert.equal(unapproved.status, 'blocked', JSON.stringify(unapproved));
  f.authorize(firstThree);
  const recovered = await f.cli(['rag', 'recover']);
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
  assert.equal(recovered.report.queryable, 3, JSON.stringify(recovered.report));
  assert.equal(formalRecord(f.project).phase, 'confirmed');
  const revised = '<!-- product-docs:begin body -->\n普通 A 仓允许超收时，按订单累计数量验收，最多超收 8%，按件向下取整。\n<!-- product-docs:end body -->\n';
  const next = await f.republishText(firstThree[0], revised);
  f.authorize(firstThree, { digest: next.digest, revision: next.revision, items: next.items });
  const drifted = await f.cli(['rag', 'recover']);
  assert.equal(drifted.code, 'RAG_RELEASE_MANIFEST_CHANGED', JSON.stringify(drifted));
});

test('维护者可公开读回反馈，台账只留分类关联且损坏时不覆盖', { timeout: 90000 }, async t => {
  const remote = await ragflow(t);
  const f = warehouse(t, remote.endpoint);
  f.authorize(firstThree);
  const released = await f.cli(['rag', 'release']);
  const receipt = receiptPath(f.project, released);
  const policy = readerPolicy(receipt);
  f.write('.product-docs/rag-feedback.json', { version: 1, enabled: true });
  f.write('.product-docs/inputs/rag-feedback.json', {
    category: 'correction', question: '原问含电话 13700137000 不可入库',
    association: { target: firstThree[0] },
  });
  const submitted = await f.cli(['rag', 'feedback'], { ONTOWICK_QUERY_POLICY_FILE: policy });
  assert.equal(submitted.status, 'completed', JSON.stringify(submitted));
  const listed = await f.cli(['rag', 'feedback-list']);
  assert.equal(listed.status, 'completed', JSON.stringify(listed));
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].category, 'correction');
  assert.equal(listed.items[0].association.target, firstThree[0]);
  assert.equal(listed.items[0].subject, 'rg07-reader');
  const stored = JSON.stringify(f.read('.product-docs/rag-feedback/ledger.json'));
  assert.equal(stored.includes('13700137000'), false);
  assert.equal(stored.includes('原问'), false);
  assert.equal(stored.includes('question'), false);
  f.write('.product-docs/rag-feedback/ledger.json', {
    version: 1,
    items: [{
      id: 'fb-legacy', category: 'no_hit', question_digest: 'abc', question_redacted: '旧草稿原问摘要',
      project: 'warehouse-demo', scope: 'receiving', role: listed.items[0].role,
      knowledge_revision: listed.items[0].knowledge_revision, permission_version: '1',
      subject: 'rg07-reader', recorded_at: listed.items[0].recorded_at,
    }],
  });
  const legacy = await f.cli(['rag', 'feedback-list']);
  assert.equal(legacy.items[0].id, 'fb-legacy');
  assert.equal(legacy.items[0].question_redacted, undefined);
  assert.equal(JSON.stringify(legacy).includes('旧草稿原问摘要'), false);
  f.write('.product-docs/rag-feedback/ledger.json', '{broken');
  const damaged = await f.cli(['rag', 'feedback-list']);
  assert.equal(damaged.code, 'RAG_FEEDBACK_LEDGER_CORRUPT', JSON.stringify(damaged));
  const again = await f.cli(['rag', 'feedback'], { ONTOWICK_QUERY_POLICY_FILE: policy });
  assert.equal(again.code, 'RAG_FEEDBACK_LEDGER_CORRUPT', JSON.stringify(again));
  assert.equal(readFileSync(join(f.project, '.product-docs/rag-feedback/ledger.json'), 'utf8'), '{broken');
});
