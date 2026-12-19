import { setTimeout } from 'node:timers/promises';
import { digest, object } from '../../schema/knowledge.ts';
import { readOptional, writeJsonOnce } from '../knowledge/transaction.ts';
import { blocked, prepareRelease, saveRelease, type Entry, type Release } from './distribution.ts';

type Backend = { endpoint: string; dataset: string };
type Document = { id: string; name: string };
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

async function request(endpoint: string, method: 'GET' | 'POST', route: string, data?: object) {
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
const chunkText = (entry: Entry) => entry.title + '\n' + entry.text + '\n' + entry.id;
async function listChunks(config: Backend, doc: Document) {
  const data = await request(config.endpoint, 'GET', documentRoute(config.dataset) + '/' + doc.id + '/chunks?page_size=100');
  if (!object(data) || !Array.isArray(data.chunks) || !Number.isSafeInteger(data.total) || data.total !== data.chunks.length ||
      !data.chunks.every((row: unknown) => object(row) && typeof row.content === 'string')) throw new Error('无法核对远端分块');
  return data.chunks.map(row => row.content as string);
}
async function sameRelease(root: string, release: Release) {
  const current = await prepareRelease(root);
  if (current.status !== 'ready' || current.seal !== release.seal) throw new Error('授权、原件或发布范围已变化');
}

export async function publishRag(root: string) {
  const release = await prepareRelease(root);
  if (release.status !== 'ready') return release;
  if (!hasRagCredential()) return blocked('RAGFLOW_CREDENTIAL_REQUIRED');
  if (release.entries.length > 100) return blocked('RAG_BATCH_TOO_LARGE');
  const { config } = release;
  const title = 'ontowick-' + digest(release.manifest) + '.md';
  try {
    const directory = await saveRelease(root, release);
    await sameRelease(root, release);
    let doc = await findDocument(config, title);
    if (!doc) {
      const data = await request(config.endpoint, 'POST', documentRoute(config.dataset) + '?type=empty', { name: title });
      if (!isDocument(data) || data.name !== title) throw new Error('无法确认远端文档');
      doc = data;
    }
    const seen = await listChunks(config, doc);
    const expected = release.entries.map(chunkText);
    if (seen.length > new Set(seen).size || seen.some(text => !expected.includes(text))) return blocked('RAGFLOW_INDEX_MISMATCH');
    const route = documentRoute(config.dataset) + '/' + doc.id + '/chunks';
    for (const entry of release.entries.filter(item => !seen.includes(chunkText(item)))) {
      await sameRelease(root, release);
      await request(config.endpoint, 'POST', route, { content: chunkText(entry), questions: entry.questions });
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      const actual = await listChunks(config, doc);
      if (actual.length === expected.length && expected.every(text => actual.includes(text))) {
        const indexed: IndexedRelease = { endpoint: config.endpoint, dataset: config.dataset, document: doc.id,
          seal: release.seal, manifest_digest: digest(release.manifest), knowledge_revision: release.manifest.knowledge_revision };
        await sameRelease(root, release);
        const receiptPath = directory + '/ragflow-' + digest([config.endpoint, config.dataset]).slice(0, 24) + '.json';
        await writeJsonOnce(root, receiptPath, indexed, () => sameRelease(root, release));
        const saved = await readOptional(root, receiptPath);
        if (!saved || digest(JSON.parse(saved)) !== digest(indexed)) return blocked('RAGFLOW_RECEIPT_MISMATCH');
        return { status: release.manifest.partial ? 'partial' : 'completed', directory, receipt: receiptPath,
          items: expected.length, knowledge_revision: indexed.knowledge_revision };
      }
      await setTimeout(400);
    }
    return { status: 'pending' as const, code: 'RAGFLOW_INDEX_PENDING', directory };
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
