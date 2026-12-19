import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { readOptional, writeJsonOnce } from '../knowledge/transaction.ts';
import { blocked, prepareRelease, saveRelease, type Entry, type Release } from './distribution.ts';

type Backend = { endpoint: string; dataset: string };
type Document = { id: string; name: string };
type Chunk = { id: string; content: string };
type ItemReceipt = { id: string; send: 'skipped' | 'sent' | 'withdrawn' | 'paused'; index: 'confirmed' | 'pending' | 'removed'; retrieve?: 'confirmed' | 'pending' };
type SyncState = {
  endpoint: string; dataset: string; document: string; receipt: string; directory: string;
  seal: string; manifest_digest: string; knowledge_revision: number; started_at: string;
  items: ItemReceipt[];
};
export type IndexedRelease = Backend & { document: string; seal: string; manifest_digest: string; knowledge_revision: number };

export function localEndpoint(value: unknown): value is string {
  return typeof value === 'string' && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value) &&
    Number(value.split(':').at(-1)) <= 65535;
}

export const backendId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_-]{1,96}$/.test(value);
const credential = () => process.env.ONTOWICK_RAGFLOW_API_KEY;
export function hasRagCredential() {
  const key = credential();
  return Boolean(key && /^[A-Za-z0-9_.~-]{8,350}$/.test(key));
}

async function request(endpoint: string, method: 'GET' | 'POST' | 'DELETE', route: string, data?: object) {
  const key = credential();
  if (!localEndpoint(endpoint) || !key || !hasRagCredential()) throw new Error('RAGFlow 未配置');
  const response = await fetch(endpoint + '/api/v1' + route, {
    method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data), redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('RAGFlow 请求失败');
  const result: unknown = await response.json();
  if (!object(result) || result.code !== 0) throw new Error('RAGFlow 操作未被接受');
  return result.data;
}

const documentRoute = (dataset: string) => '/datasets/' + dataset + '/documents';
function isDocument(value: unknown): value is Document {
  return object(value) && backendId(value.id) && typeof value.name === 'string';
}
async function findDocument(config: Backend, title: string) {
  const matches: Document[] = [];
  let page = 1;
  for (;;) {
    const route = documentRoute(config.dataset) + '?page=' + page + '&page_size=100&keywords=' + encodeURIComponent(title);
    const data = await request(config.endpoint, 'GET', route);
    if (!object(data) || !Array.isArray(data.docs) || !data.docs.every(isDocument) || typeof data.total !== 'number') {
      throw new Error('无法核对远端文档');
    }
    matches.push(...data.docs.filter(document => document.name === title));
    if (page * 100 >= data.total) break;
    if (!data.docs.length) throw new Error('远端文档分页不完整');
    page++;
  }
  if (matches.length > 1) throw new Error('同名索引');
  return matches[0];
}
export const chunkText = (entry: Entry) => entry.title + '\n' + entry.text + '\n' + entry.id;
const chunkRuleId = (content: string) => content.split('\n').at(-1) ?? '';
async function listChunks(config: Backend, doc: Document) {
  const data = await request(config.endpoint, 'GET', documentRoute(config.dataset) + '/' + doc.id + '/chunks?page_size=100');
  if (!object(data) || !Array.isArray(data.chunks) || !Number.isSafeInteger(data.total) || data.total !== data.chunks.length ||
      !data.chunks.every((row: unknown) => object(row) && backendId(row.id) && typeof row.content === 'string')) {
    throw new Error('无法核对远端分块');
  }
  return data.chunks.map(row => ({ id: row.id as string, content: row.content as string }));
}
async function sameRelease(root: string, release: Release) {
  const current = await prepareRelease(root);
  if (current.status !== 'ready' || current.seal !== release.seal) throw new Error('授权、原件或发布范围已变化');
}

const destKey = (config: Backend) => digest([config.endpoint, config.dataset]).slice(0, 24);
export const currentPointerPath = (config: Backend) => '.product-docs/exports/rag-current-' + destKey(config) + '.json';
const documentTitle = (release: Release) =>
  'ontowick-' + digest([release.config.project, release.manifest.scope, release.manifest.role,
    release.manifest.language, release.manifest.product_version, release.config.dataset]).slice(0, 32) + '.md';

async function writeSync(root: string, path: string, value: unknown) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  await mkdir(await canonicalProjectPath(root, parent), { recursive: true });
  const temporary = await canonicalProjectPath(root, path + '.' + randomUUID() + '.tmp');
  try {
    const file = await open(temporary, 'wx');
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + '\n');
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, await canonicalProjectPath(root, path));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readSync(root: string, config: Backend): Promise<SyncState | undefined> {
  const text = await readOptional(root, currentPointerPath(config));
  if (!text) return;
  const value: unknown = JSON.parse(text);
  if (!object(value) || value.endpoint !== config.endpoint || value.dataset !== config.dataset ||
      !backendId(value.document) || typeof value.receipt !== 'string' || typeof value.directory !== 'string' ||
      typeof value.seal !== 'string' || typeof value.manifest_digest !== 'string' ||
      !Number.isSafeInteger(value.knowledge_revision) || typeof value.started_at !== 'string' ||
      !Array.isArray(value.items)) return;
  return value as SyncState;
}

function confirmBudgetMs() {
  const raw = process.env.ONTOWICK_RAG_CONFIRM_BUDGET_MS;
  const value = raw === undefined ? 300000 : Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : 300000;
}

export async function publishRag(root: string) {
  const release = await prepareRelease(root);
  if (release.status !== 'ready') return release;
  if (!hasRagCredential()) return blocked('RAGFLOW_CREDENTIAL_REQUIRED');
  if (release.entries.length > 100) return blocked('RAG_BATCH_TOO_LARGE');
  const { config } = release;
  const title = documentTitle(release);
  try {
    const directory = await saveRelease(root, release);
    await sameRelease(root, release);
    const previous = await readSync(root, config);
    let doc = previous?.document ? { id: previous.document, name: title } : await findDocument(config, title);
    if (!doc) {
      const data = await request(config.endpoint, 'POST', documentRoute(config.dataset) + '?type=empty', { name: title });
      if (!isDocument(data) || data.name !== title) throw new Error('无法确认远端文档');
      doc = data;
    } else if (!previous?.document) {
      const found = await findDocument(config, title);
      if (found) doc = found;
    }
    if (previous?.document) {
      const found = await findDocument(config, title);
      if (found) doc = found;
    }
    const route = documentRoute(config.dataset) + '/' + doc.id + '/chunks';
    const expected = new Map(release.entries.map(entry => [entry.id, entry]));
    const withdrawn = new Set(release.manifest.withdrawn);
    const receipts: ItemReceipt[] = [];
    const started = previous?.manifest_digest === digest(release.manifest) ? previous.started_at : new Date().toISOString();

    const reconcile = async () => {
      const seen = await listChunks(config, doc!);
      const byRule = new Map<string, Chunk[]>();
      for (const chunk of seen) {
        const id = chunkRuleId(chunk.content);
        byRule.set(id, [...byRule.get(id) ?? [], chunk]);
      }
      const stale: string[] = [];
      for (const [id, chunks] of byRule) {
        const entry = expected.get(id);
        if (withdrawn.has(id) || entry && chunks.some(chunk => chunk.content !== chunkText(entry)) ||
            !entry && !release.manifest.partial) {
          stale.push(...chunks.filter(chunk => !entry || chunk.content !== chunkText(entry) || withdrawn.has(id)).map(chunk => chunk.id));
        }
        if (entry && chunks.filter(chunk => chunk.content === chunkText(entry)).length > 1) {
          stale.push(...chunks.filter(chunk => chunk.content === chunkText(entry)).slice(1).map(chunk => chunk.id));
        }
      }
      if (stale.length) {
        await sameRelease(root, release);
        await request(config.endpoint, 'DELETE', route, { chunk_ids: [...new Set(stale)] });
      }
      const current = stale.length ? await listChunks(config, doc!) : seen;
      const present = new Set(current.map(chunk => chunk.content));
      receipts.length = 0;
      for (const entry of release.entries) {
        const already = present.has(chunkText(entry));
        if (!already) {
          await sameRelease(root, release);
          await request(config.endpoint, 'POST', route, { content: chunkText(entry), questions: entry.questions });
          receipts.push({ id: entry.id, send: 'sent', index: 'pending' });
        } else {
          receipts.push({ id: entry.id, send: 'skipped', index: 'confirmed' });
        }
      }
      for (const id of withdrawn) receipts.push({ id, send: 'withdrawn', index: 'removed' });
      if (release.manifest.partial && previous) {
        for (const item of previous.items) {
          if (!expected.has(item.id) && !withdrawn.has(item.id)) receipts.push({ id: item.id, send: 'paused', index: 'pending' });
        }
      }
      return present;
    };

    await reconcile();
    const pendingNow = async () => {
      const actual = await listChunks(config, doc!);
      const present = new Set(actual.map(chunk => chunk.content));
      const missing = release.entries.filter(entry => !present.has(chunkText(entry))).map(entry => entry.id);
      const leftover = actual.filter(chunk => withdrawn.has(chunkRuleId(chunk.content))).map(chunk => chunkRuleId(chunk.content));
      return [...new Set([...missing, ...leftover])];
    };

    const deadline = Date.now() + Math.min(confirmBudgetMs(), 8000);
    for (;;) {
      const pending = await pendingNow();
      if (!pending.length) {
        const indexed: IndexedRelease = { endpoint: config.endpoint, dataset: config.dataset, document: doc.id,
          seal: release.seal, manifest_digest: digest(release.manifest), knowledge_revision: release.manifest.knowledge_revision };
        await sameRelease(root, release);
        const receiptPath = directory + '/ragflow-' + destKey(config) + '.json';
        await writeJsonOnce(root, receiptPath, indexed, () => sameRelease(root, release));
        const saved = await readOptional(root, receiptPath);
        if (!saved || digest(JSON.parse(saved)) !== digest(indexed)) return blocked('RAGFLOW_RECEIPT_MISMATCH');
        const items: ItemReceipt[] = [];
        for (const item of receipts) {
          if (!expected.has(item.id)) {
            items.push(item);
            continue;
          }
          const entry = expected.get(item.id)!;
          const hits = await retrieveRag(indexed, release.entries, entry.questions[0] ?? entry.title);
          items.push({ ...item, index: 'confirmed',
            retrieve: hits.some(hit => hit.reference === entry.reference) ? 'confirmed' : 'pending' });
        }
        const state: SyncState = { endpoint: config.endpoint, dataset: config.dataset, document: doc.id, receipt: receiptPath,
          directory, seal: indexed.seal, manifest_digest: indexed.manifest_digest,
          knowledge_revision: indexed.knowledge_revision, started_at: started, items };
        const latest = await readSync(root, config);
        if (!latest || latest.knowledge_revision <= state.knowledge_revision) {
          await writeSync(root, currentPointerPath(config), state);
          await writeSync(root, directory + '/ragflow-' + destKey(config) + '-items.json', { items, confirmed_at: new Date().toISOString() });
        }
        return { status: release.manifest.partial ? 'partial' : 'completed', directory, receipt: receiptPath,
          items: release.entries.length, knowledge_revision: indexed.knowledge_revision, targets: items };
      }
      if (Date.now() >= deadline) {
        const elapsed = Date.now() - Date.parse(started);
        const timeout = elapsed >= confirmBudgetMs();
        const items = release.entries.map(entry => ({
          id: entry.id, send: receipts.find(item => item.id === entry.id)?.send ?? 'sent',
          index: pending.includes(entry.id) ? 'pending' as const : 'confirmed' as const,
        }));
        return { status: 'pending' as const, code: timeout ? 'RAGFLOW_INDEX_TIMEOUT' : 'RAGFLOW_INDEX_PENDING',
          directory, pending, targets: items };
      }
      await reconcile();
      await setTimeout(400);
    }
  } catch {
    return blocked('RAGFLOW_NOT_CONFIRMED');
  }
}

export async function retrieveRag(indexed: IndexedRelease, entries: Entry[], question: string) {
  const data = await request(indexed.endpoint, 'POST', '/retrieval', {
    question, dataset_ids: [indexed.dataset], document_ids: [indexed.document], page_size: 5,
    vector_similarity_weight: 0.4, keyword: true, include_knowledge_compilation: false,
  });
  if (!object(data) || !Array.isArray(data.chunks)) throw new Error('无法核对检索结果');
  const approved = new Map(entries.map(entry => [chunkText(entry), entry]));
  const results = new Map<string, Entry>();
  for (const chunk of data.chunks) {
    if (!object(chunk) || chunk.dataset_id !== indexed.dataset || chunk.document_id !== indexed.document ||
        typeof chunk.content !== 'string') continue;
    const entry = approved.get(chunk.content);
    if (entry) results.set(entry.id, entry);
  }
  return [...results.values()].map(({ title, text, reference }) => ({ title, text, reference }));
}

