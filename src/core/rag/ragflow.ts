import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm, rmdir } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { readOptional, writeJsonOnce } from '../knowledge/transaction.ts';
import { withWriteOnceLock } from '../knowledge/write-once-lock.ts';
import { blocked, prepareRelease, saveRelease, type Entry, type Release } from './distribution.ts';
import { distributionPaused } from './distribution-state.ts';

type Backend = { endpoint: string; dataset: string };
type Document = { id: string; name: string };
type Chunk = { id: string; content: string };
type ItemReceipt = { id: string; send: 'skipped' | 'sent' | 'withdrawn' | 'paused'; index: 'confirmed' | 'pending' | 'removed'; retrieve?: 'confirmed' | 'pending' };
type SyncState = {
  endpoint: string; dataset: string; document: string; receipt: string; directory: string;
  seal: string; manifest_digest: string; knowledge_revision: number; started_at: string;
  confirmed_at?: string; items: ItemReceipt[];
};
type Ledger = {
  endpoint: string; dataset: string; document: string; manifest_digest: string; started_at: string; sent: string[];
  timed_out_at?: string;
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
async function listDocuments(config: Backend, keywords = '') {
  const matches: Document[] = [];
  let page = 1;
  for (;;) {
    const route = documentRoute(config.dataset) + '?page=' + page + '&page_size=100' +
      (keywords ? '&keywords=' + encodeURIComponent(keywords) : '');
    const data = await request(config.endpoint, 'GET', route);
    if (!object(data) || !Array.isArray(data.docs) || !data.docs.every(isDocument) || typeof data.total !== 'number') {
      throw new Error('无法核对远端文档');
    }
    matches.push(...data.docs);
    if (page * 100 >= data.total) break;
    if (!data.docs.length) throw new Error('远端文档分页不完整');
    page++;
  }
  return matches;
}
async function findDocument(config: Backend, title: string) {
  const matches = (await listDocuments(config, title)).filter(document => document.name === title);
  if (matches.length > 1) throw new Error('同名索引');
  return matches[0];
}
async function documentById(config: Backend, id: string) {
  return (await listDocuments(config)).find(document => document.id === id);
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
const ledgerPath = (config: Backend) => '.product-docs/exports/rag-ledger-' + destKey(config) + '.json';
const documentTitle = (release: Release) =>
  'ontowick-' + digest([release.config.project, release.manifest.scope, release.manifest.role,
    release.manifest.language, release.manifest.product_version, release.config.dataset]).slice(0, 32) + '.md';
const legacyTitle = (manifestDigest: string) => 'ontowick-' + manifestDigest + '.md';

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

function isSyncState(value: unknown, config: Backend): value is SyncState {
  return object(value) && value.endpoint === config.endpoint && value.dataset === config.dataset &&
    backendId(value.document) && typeof value.receipt === 'string' && typeof value.directory === 'string' &&
    typeof value.seal === 'string' && typeof value.manifest_digest === 'string' &&
    Number.isSafeInteger(value.knowledge_revision) && typeof value.started_at === 'string' &&
    (value.confirmed_at === undefined || typeof value.confirmed_at === 'string') && Array.isArray(value.items);
}

async function readSync(root: string, config: Backend): Promise<SyncState | undefined> {
  const text = await readOptional(root, currentPointerPath(config));
  if (!text) return;
  const value: unknown = JSON.parse(text);
  return isSyncState(value, config) ? value : undefined;
}

async function readLedger(root: string, config: Backend): Promise<Ledger | undefined> {
  const text = await readOptional(root, ledgerPath(config));
  if (!text) return;
  const value: unknown = JSON.parse(text);
  if (!object(value) || value.endpoint !== config.endpoint || value.dataset !== config.dataset ||
      !backendId(value.document) || typeof value.manifest_digest !== 'string' || typeof value.started_at !== 'string' ||
      !Array.isArray(value.sent) || !value.sent.every(id => typeof id === 'string') ||
      value.timed_out_at !== undefined && typeof value.timed_out_at !== 'string') return;
  return value as Ledger;
}

function confirmBudgetMs() {
  const raw = process.env.ONTOWICK_RAG_CONFIRM_BUDGET_MS;
  const value = raw === undefined ? 300000 : Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : 300000;
}

async function withRagLock<T>(root: string, config: Backend, operation: () => Promise<T>) {
  const parent = '.product-docs/exports';
  await mkdir(await canonicalProjectPath(root, parent), { recursive: true });
  const until = Date.now() + Math.max(confirmBudgetMs(), 20000);
  for (;;) {
    const id = randomUUID();
    const staging = parent + '/' + id + '.claim';
    const stagingPath = await canonicalProjectPath(root, staging);
    const owner = 'owner-' + process.pid + '-' + id;
    await mkdir(stagingPath);
    try {
      return await withWriteOnceLock(root, currentPointerPath(config), staging, owner, operation);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('只写一次') || Date.now() >= until) throw error;
      await setTimeout(50);
    } finally {
      await rm(await canonicalProjectPath(root, staging + '/' + owner), { force: true });
      try { await rmdir(stagingPath); }
      catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanup; }
    }
  }
}

type ManagedDoc = { document: Document; revision: number; entries: Entry[]; product_version: string };

async function readManagedReceipts(root: string, config: Backend) {
  const found: ManagedDoc[] = [];
  let names: string[] = [];
  try { names = await readdir(await canonicalProjectPath(root, '.product-docs/exports')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return found;
  }
  for (const name of names.filter(item => /^rag-[a-f0-9]{64}$/.test(item))) {
    const directory = '.product-docs/exports/' + name;
    try {
      if (!(await lstat(await canonicalProjectPath(root, directory))).isDirectory()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const receiptText = await readOptional(root, directory + '/ragflow-' + destKey(config) + '.json');
    const manifestText = await readOptional(root, directory + '/manifest.json');
    const entriesText = await readOptional(root, directory + '/entries.jsonl');
    if (!receiptText || !manifestText || entriesText === undefined) continue;
    const receipt: unknown = JSON.parse(receiptText);
    const manifest: unknown = JSON.parse(manifestText);
    if (!object(receipt) || receipt.endpoint !== config.endpoint || receipt.dataset !== config.dataset ||
        !backendId(receipt.document) || typeof receipt.manifest_digest !== 'string' ||
        !Number.isSafeInteger(receipt.knowledge_revision) || !object(manifest) ||
        digest(manifest) !== receipt.manifest_digest) continue;
    const revision = receipt.knowledge_revision as number;
    const entries = entriesText.trim() ? entriesText.trimEnd().split('\n').map(row => JSON.parse(row) as Entry) : [];
    const remote = await findDocument(config, legacyTitle(receipt.manifest_digest)) ??
      await findDocument(config, 'ontowick-' + digest([
        manifest.project, manifest.scope, manifest.role, manifest.language, manifest.product_version, config.dataset,
      ]).slice(0, 32) + '.md') ??
      await documentById(config, receipt.document);
    if (!remote || remote.id !== receipt.document) continue;
    const allowed = new Set(entries.map(entry => entry.id));
    const chunks = await listChunks(config, remote);
    if (chunks.some(chunk => chunkRuleId(chunk.content) && !allowed.has(chunkRuleId(chunk.content)))) continue;
    found.push({ document: remote, revision, entries, product_version: String(manifest.product_version ?? '') });
  }
  return found.sort((left, right) => right.revision - left.revision);
}

async function previousProductVersion(root: string, previous?: SyncState) {
  if (!previous) return;
  const manifestText = await readOptional(root, previous.directory + '/manifest.json');
  if (!manifestText) return;
  const manifest: unknown = JSON.parse(manifestText);
  return object(manifest) && typeof manifest.product_version === 'string' ? manifest.product_version : undefined;
}

async function resolveDocument(root: string, config: Backend, release: Release, previous?: SyncState, ledger?: Ledger) {
  const title = documentTitle(release);
  const legacy = legacyTitle(digest(release.manifest));
  const sameVersion = await previousProductVersion(root, previous) === release.manifest.product_version;
  for (const id of [sameVersion ? previous?.document : undefined, ledger?.document]) {
    if (!id) continue;
    const found = await documentById(config, id);
    if (!found) continue;
    if (found.name === title || found.name === legacy || sameVersion && id === previous?.document) return found;
  }
  const current = await findDocument(config, title);
  if (current) return current;
  const managed = (await readManagedReceipts(root, config))
    .filter(item => item.product_version === release.manifest.product_version);
  if (managed[0]) return managed[0].document;
  const data = await request(config.endpoint, 'POST', documentRoute(config.dataset) + '?type=empty', { name: title });
  if (!isDocument(data) || data.name !== title) throw new Error('无法确认远端文档');
  return data;
}

async function withdrawOtherManaged(config: Backend, keep: Document, managed: ManagedDoc[], productVersion: string) {
  for (const item of managed) {
    if (item.document.id === keep.id || item.product_version !== productVersion) continue;
    const chunks = await listChunks(config, item.document);
    if (!chunks.length) continue;
    await request(config.endpoint, 'DELETE', documentRoute(config.dataset) + '/' + item.document.id + '/chunks',
      { chunk_ids: chunks.map(chunk => chunk.id) });
  }
}

type FormalPublication = {
  seal: string;
  manifest_digest: string;
  prepare: (directory: string) => Promise<boolean>;
  confirm: (directory: string, receipt: string) => Promise<void>;
};

export async function publishRag(root: string, expected?: FormalPublication) {
  if (await distributionPaused(root)) return blocked('RAG_DISTRIBUTION_PAUSED');
  const preview = await prepareRelease(root);
  if (preview.status !== 'ready') return preview;
  if (expected && (preview.seal !== expected.seal || digest(preview.manifest) !== expected.manifest_digest)) {
    return blocked('RAG_RELEASE_MANIFEST_CHANGED');
  }
  if (!hasRagCredential()) return blocked('RAGFLOW_CREDENTIAL_REQUIRED');
  if (preview.entries.length > 100) return blocked('RAG_BATCH_TOO_LARGE');
  try {
    return await withRagLock(root, preview.config, async () => {
      const release = await prepareRelease(root);
      if (release.status !== 'ready') return release;
      if (expected && (release.seal !== expected.seal || digest(release.manifest) !== expected.manifest_digest)) {
        return blocked('RAG_RELEASE_MANIFEST_CHANGED');
      }
      if (release.entries.length > 100) return blocked('RAG_BATCH_TOO_LARGE');
      const { config } = release;
      const directory = await saveRelease(root, release);
      await sameRelease(root, release);
      if (expected && !await expected.prepare(directory)) return blocked('RAG_RELEASE_MANIFEST_CHANGED');
      const previous = await readSync(root, config);
      const ledger = await readLedger(root, config);
      const managed = await readManagedReceipts(root, config);
      const doc = await resolveDocument(root, config, release, previous, ledger);
      await withdrawOtherManaged(config, doc, managed, release.manifest.product_version);
      const route = documentRoute(config.dataset) + '/' + doc.id + '/chunks';
      const wanted = new Map(release.entries.map(entry => [entry.id, entry]));
      const withdrawn = new Set(release.manifest.withdrawn);
      const manifestDigest = digest(release.manifest);
      const started = ledger?.manifest_digest === manifestDigest ? ledger.started_at
        : previous?.manifest_digest === manifestDigest ? previous.started_at
        : new Date().toISOString();
      const sent = new Set(ledger?.manifest_digest === manifestDigest ? ledger.sent : []);
      const receipts: ItemReceipt[] = [];

      let timedOutAt = ledger?.manifest_digest === manifestDigest ? ledger.timed_out_at : undefined;
      const persistLedger = async () => {
        await writeSync(root, ledgerPath(config), {
          endpoint: config.endpoint, dataset: config.dataset, document: doc.id,
          manifest_digest: manifestDigest, started_at: started, sent: [...sent],
          ...(timedOutAt ? { timed_out_at: timedOutAt } : {}),
        } satisfies Ledger);
      };

      const sendMissing = async (allowSend: boolean) => {
        const seen = await listChunks(config, doc);
        const byRule = new Map<string, Chunk[]>();
        for (const chunk of seen) {
          const id = chunkRuleId(chunk.content);
          byRule.set(id, [...byRule.get(id) ?? [], chunk]);
        }
        const stale: string[] = [];
        for (const [id, chunks] of byRule) {
          const entry = wanted.get(id);
          if (withdrawn.has(id) || entry && chunks.some(chunk => chunk.content !== chunkText(entry)) ||
              !entry && !release.manifest.partial) {
            stale.push(...chunks.filter(chunk => !entry || chunk.content !== chunkText(entry) || withdrawn.has(id)).map(chunk => chunk.id));
          }
          if (entry && chunks.filter(chunk => chunk.content === chunkText(entry)).length > 1) {
            stale.push(...chunks.filter(chunk => chunk.content === chunkText(entry)).slice(1).map(chunk => chunk.id));
          }
        }
        if (stale.length && allowSend) {
          await sameRelease(root, release);
          await request(config.endpoint, 'DELETE', route, { chunk_ids: [...new Set(stale)] });
        }
        const current = stale.length ? await listChunks(config, doc) : seen;
        const present = new Set(current.map(chunk => chunk.content));
        receipts.length = 0;
        for (const entry of release.entries) {
          const already = present.has(chunkText(entry));
          if (!already) {
            if (allowSend) {
              await sameRelease(root, release);
              await request(config.endpoint, 'POST', route, { content: chunkText(entry), questions: entry.questions });
              sent.add(entry.id);
            }
            receipts.push({ id: entry.id, send: 'sent', index: 'pending' });
          } else {
            receipts.push({ id: entry.id, send: sent.has(entry.id) ? 'sent' : 'skipped', index: 'confirmed' });
          }
        }
        for (const id of withdrawn) receipts.push({ id, send: 'withdrawn', index: 'removed' });
        if (release.manifest.partial && previous) {
          for (const item of previous.items) {
            if (!wanted.has(item.id) && !withdrawn.has(item.id)) receipts.push({ id: item.id, send: 'paused', index: 'pending' });
          }
        }
        await persistLedger();
        return present;
      };

      const pendingNow = async () => {
        const actual = await listChunks(config, doc);
        const present = new Set(actual.map(chunk => chunk.content));
        const missing = release.entries.filter(entry => !present.has(chunkText(entry))).map(entry => entry.id);
        const leftover = actual.filter(chunk => withdrawn.has(chunkRuleId(chunk.content))).map(chunk => chunkRuleId(chunk.content));
        return [...new Set([...missing, ...leftover])];
      };

      const pendingResult = (pending: string[], retrievePending: string[] = []) => {
        const elapsed = Date.now() - Date.parse(started);
        const timeout = elapsed >= confirmBudgetMs();
        if (timeout && !timedOutAt) timedOutAt = new Date().toISOString();
        const waiting = [...new Set([...pending, ...retrievePending])];
        const items = release.entries.map(entry => ({
          id: entry.id, send: receipts.find(item => item.id === entry.id)?.send ?? 'sent',
          index: pending.includes(entry.id) ? 'pending' as const : 'confirmed' as const,
          retrieve: retrievePending.includes(entry.id) ? 'pending' as const : undefined,
        }));
        return { status: 'pending' as const, code: timeout ? 'RAGFLOW_INDEX_TIMEOUT' : 'RAGFLOW_INDEX_PENDING',
          directory, pending: waiting, targets: items };
      };

      await persistLedger();
      const remaining = () => confirmBudgetMs() - (Date.now() - Date.parse(started));
      await sendMissing(true);
      const deadline = Date.now() + Math.min(Math.max(remaining(), 0) || 8000, 8000);
      for (;;) {
        const pending = await pendingNow();
        if (!pending.length) {
          const indexed: IndexedRelease = { endpoint: config.endpoint, dataset: config.dataset, document: doc.id,
            seal: release.seal, manifest_digest: manifestDigest, knowledge_revision: release.manifest.knowledge_revision };
          const items: ItemReceipt[] = [];
          const retrievePending: string[] = [];
          for (const item of receipts) {
            if (!wanted.has(item.id)) {
              items.push(item);
              continue;
            }
            const entry = wanted.get(item.id)!;
            const hits = await retrieveRag(indexed, release.entries, entry.questions[0] ?? entry.title);
            const confirmed = hits.some(hit => hit.reference === entry.reference);
            items.push({ ...item, index: 'confirmed', retrieve: confirmed ? 'confirmed' : 'pending' });
            if (!confirmed) retrievePending.push(entry.id);
          }
          if (retrievePending.length) {
            await persistLedger();
            if (Date.now() >= deadline) {
              const result = pendingResult([], retrievePending);
              await persistLedger();
              return result;
            }
            await setTimeout(400);
            continue;
          }
          await sameRelease(root, release);
          const receiptPath = directory + '/ragflow-' + destKey(config) + '.json';
          await writeJsonOnce(root, receiptPath, indexed, () => sameRelease(root, release));
          const saved = await readOptional(root, receiptPath);
          if (!saved || digest(JSON.parse(saved)) !== digest(indexed)) return blocked('RAGFLOW_RECEIPT_MISMATCH');
          const confirmedAt = previous?.seal === indexed.seal && previous.confirmed_at
            ? previous.confirmed_at : new Date().toISOString();
          const state: SyncState = { endpoint: config.endpoint, dataset: config.dataset, document: doc.id, receipt: receiptPath,
            directory, seal: indexed.seal, manifest_digest: indexed.manifest_digest,
            knowledge_revision: indexed.knowledge_revision, started_at: started, confirmed_at: confirmedAt, items };
          await sameRelease(root, release);
          const latest = await readSync(root, config);
          if (latest && latest.seal !== state.seal && latest.knowledge_revision > state.knowledge_revision) {
            return blocked('RAGFLOW_NOT_CONFIRMED');
          }
          await writeSync(root, currentPointerPath(config), state);
          await writeSync(root, directory + '/ragflow-' + destKey(config) + '-items.json', { items, confirmed_at: confirmedAt });
          await persistLedger();
          if (expected) await expected.confirm(directory, receiptPath);
          return { status: release.manifest.partial ? 'partial' : 'completed', directory, receipt: receiptPath,
            items: release.entries.length, knowledge_revision: indexed.knowledge_revision, targets: items };
        }
        if (Date.now() >= deadline) {
          const result = pendingResult(pending);
          await persistLedger();
          return result;
        }
        await setTimeout(400);
      }
    });
  } catch {
    return blocked('RAGFLOW_NOT_CONFIRMED');
  }
}

export async function retrieveRag(indexed: IndexedRelease, entries: Entry[], question: string, pageSize = 5) {
  const data = await request(indexed.endpoint, 'POST', '/retrieval', {
    question, dataset_ids: [indexed.dataset], document_ids: [indexed.document], page_size: pageSize,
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

async function currentDestination(root: string) {
  const raw: unknown = JSON.parse(await readFile(await canonicalProjectPath(root, '.product-docs/rag-distribution.json'), 'utf8'));
  if (!object(raw) || typeof raw.endpoint !== 'string' || !localEndpoint(raw.endpoint) || !backendId(raw.dataset)) {
    throw new Error('知识分发目标不可用');
  }
  return { endpoint: raw.endpoint, dataset: raw.dataset };
}

async function readCurrentRelease(root: string, current: SyncState) {
  const receiptText = await readOptional(root, current.receipt);
  const manifestText = await readOptional(root, current.directory + '/manifest.json');
  const entriesText = await readOptional(root, current.directory + '/entries.jsonl');
  if (!receiptText || !manifestText || entriesText === undefined) throw new Error('当前发布回执不可用');
  const receipt: unknown = JSON.parse(receiptText);
  const manifest: unknown = JSON.parse(manifestText);
  if (!object(receipt) || !object(manifest) || receipt.seal !== current.seal || receipt.document !== current.document ||
      receipt.dataset !== current.dataset || receipt.manifest_digest !== current.manifest_digest ||
      receipt.knowledge_revision !== current.knowledge_revision || digest(manifest) !== current.manifest_digest) {
    throw new Error('当前发布回执不可用');
  }
  const entries = entriesText.trim() ? entriesText.trimEnd().split('\n').map(row => JSON.parse(row) as Entry) : [];
  return { receipt, manifest, managed: new Set(entries.map(chunkText)) };
}

async function remainingManaged(root: string, config: Backend) {
  const current = await readSync(root, config);
  if (!current) return { current, remaining: [] as Chunk[], release: undefined };
  const release = await readCurrentRelease(root, current);
  const document = await documentById(config, current.document);
  if (!document) return { current, remaining: [] as Chunk[], release };
  const chunks = await listChunks(config, document);
  return { current, remaining: chunks.filter(chunk => release.managed.has(chunk.content)), release };
}

async function cleanupDecision(root: string, current: SyncState | undefined, release: Awaited<ReturnType<typeof readCurrentRelease>> | undefined) {
  const { ragPolicyConfigured, readRagReaderPolicy, policyAllowsRelease, policyWithdrawsRelease } = await import('./reader-policy.ts');
  if (!current || !release) return { state: 'unconfirmed' as const, permission_version: null as string | null };
  if (!ragPolicyConfigured()) return { state: 'unconfirmed' as const, permission_version: null as string | null };
  try {
    const policy = await readRagReaderPolicy(root);
    const indexed = {
      seal: current.seal, manifest_digest: current.manifest_digest, dataset: current.dataset,
      document: current.document, knowledge_revision: current.knowledge_revision,
    };
    if (policyAllowsRelease(policy, release.manifest, indexed)) {
      return { state: 'authorized' as const, permission_version: policy.permissionVersion };
    }
    if (policyWithdrawsRelease(policy, release.manifest, indexed)) {
      return { state: 'revoked' as const, permission_version: policy.permissionVersion };
    }
    return { state: 'mismatch' as const, permission_version: policy.permissionVersion };
  } catch {
    return { state: 'unconfirmed' as const, permission_version: null as string | null };
  }
}

export async function inspectCurrentRelease(root: string) {
  if (!hasRagCredential()) return blocked('RAGFLOW_CREDENTIAL_REQUIRED');
  try {
    const config = await currentDestination(root);
    const current = await readSync(root, config);
    if (!current) return blocked('RAG_RELEASE_REQUIRED');
    const loaded = await readCurrentRelease(root, current);
    const receipt = loaded.receipt;
    if (receipt.endpoint !== config.endpoint || receipt.dataset !== config.dataset ||
        receipt.seal !== current.seal || receipt.manifest_digest !== current.manifest_digest ||
        receipt.document !== current.document || receipt.knowledge_revision !== current.knowledge_revision) {
      return blocked('RAGFLOW_RECEIPT_MISMATCH');
    }
    const { ragPolicyConfigured } = await import('./reader-policy.ts');
    if (ragPolicyConfigured() && (await cleanupDecision(root, current, loaded)).state !== 'authorized') {
      return blocked('RAG_QUERY_UNAUTHORIZED');
    }
    const entriesText = await readOptional(root, current.directory + '/entries.jsonl');
    if (entriesText === undefined) return blocked('RAGFLOW_NOT_CONFIRMED');
    const entries = entriesText.trim() ? entriesText.trimEnd().split('\n').map(row => JSON.parse(row) as Entry) : [];
    const document = await documentById(config, current.document);
    if (!document) return blocked('RAGFLOW_NOT_CONFIRMED');
    const chunks = await listChunks(config, document);
    const present = new Set(chunks.map(chunk => chunk.content));
    const indexed: IndexedRelease = {
      endpoint: config.endpoint, dataset: config.dataset, document: current.document,
      seal: current.seal, manifest_digest: current.manifest_digest, knowledge_revision: current.knowledge_revision,
    };
    const items: ItemReceipt[] = [];
    for (const entry of entries) {
      const index = present.has(chunkText(entry)) ? 'confirmed' as const : 'pending' as const;
      let retrieve: 'confirmed' | 'pending' = 'pending';
      if (index === 'confirmed') {
        const hits = await retrieveRag(indexed, entries, entry.questions[0] ?? entry.title);
        retrieve = hits.some(hit => hit.reference === entry.reference) ? 'confirmed' : 'pending';
      }
      items.push({ id: entry.id, send: 'skipped', index, retrieve });
    }
    const planned = Array.isArray(loaded.manifest.withdrawn)
      ? loaded.manifest.withdrawn.filter((id): id is string => typeof id === 'string') : [];
    const leftover = new Set(chunks.map(chunk => chunkRuleId(chunk.content)));
    if (planned.length) {
      const managed = await readManagedReceipts(root, config);
      const otherDocuments = new Map(managed.map(item => [item.document.id, item.document]));
      otherDocuments.delete(document.id);
      for (const other of otherDocuments.values()) {
        for (const chunk of await listChunks(config, other)) leftover.add(chunkRuleId(chunk.content));
      }
    }
    const latest = await readSync(root, config);
    if (latest?.seal !== current.seal || latest.receipt !== current.receipt) return blocked('RAGFLOW_NOT_CONFIRMED');
    if (ragPolicyConfigured() && (await cleanupDecision(root, current, loaded)).state !== 'authorized') {
      return blocked('RAG_QUERY_UNAUTHORIZED');
    }
    const withdrawnConfirmed = planned.filter(id => !leftover.has(id));
    return {
      status: 'completed' as const, endpoint: config.endpoint, dataset: config.dataset,
      project: typeof loaded.manifest.project === 'string' ? loaded.manifest.project : '',
      seal: current.seal, manifest_digest: current.manifest_digest,
      knowledge_revision: current.knowledge_revision, items, withdrawnConfirmed,
      started_at: current.started_at, confirmed_at: current.confirmed_at,
      withdrawnPending: planned.filter(id => leftover.has(id)),
    };
  } catch {
    return blocked('RAGFLOW_NOT_CONFIRMED');
  }
}

export async function ragStatus(root: string) {
  if (!hasRagCredential()) return blocked('RAGFLOW_CREDENTIAL_REQUIRED');
  try {
    const config = await currentDestination(root);
    const { current, remaining, release } = await remainingManaged(root, config);
    const permission = await cleanupDecision(root, current, release);
    const cleanup = permission.state === 'authorized' ? 'active' : remaining.length ? 'pending' : 'completed';
    return { status: 'completed' as const, remaining: remaining.length, cleanup, access: permission.state,
      permission_version: permission.permission_version, knowledge_revision: current?.knowledge_revision ?? null };
  } catch {
    return blocked('RAGFLOW_NOT_CONFIRMED');
  }
}

export async function cleanupRag(root: string) {
  if (!hasRagCredential()) return blocked('RAGFLOW_CREDENTIAL_REQUIRED');
  try {
    const config = await currentDestination(root);
    return await withRagLock(root, config, async () => {
      const { current, remaining, release } = await remainingManaged(root, config);
      const permission = await cleanupDecision(root, current, release);
      if (permission.state === 'authorized') return blocked('RAG_CLEANUP_STILL_AUTHORIZED');
      if (permission.state === 'unconfirmed') return blocked('RAG_CLEANUP_UNCONFIRMED');
      if (permission.state === 'mismatch') return blocked('RAG_CLEANUP_NOT_WITHDRAWN');
      if (current && remaining.length) {
        const document = await documentById(config, current.document);
        if (document) {
          await request(config.endpoint, 'DELETE', documentRoute(config.dataset) + '/' + document.id + '/chunks',
            { chunk_ids: remaining.map(chunk => chunk.id) });
        }
      }
      const after = await remainingManaged(root, config);
      return { status: 'completed' as const, remaining: after.remaining.length,
        cleanup: after.remaining.length ? 'pending' : 'completed', access: 'revoked',
        permission_version: permission.permission_version };
    });
  } catch {
    return blocked('RAGFLOW_NOT_CONFIRMED');
  }
}
