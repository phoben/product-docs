import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, lstat } from 'node:fs/promises';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { readOptional } from '../knowledge/transaction.ts';
import { readExternalAuthority } from '../knowledge/evaluation.ts';
import { blocked, type Entry } from './distribution.ts';
import { backendId, hasRagCredential, localEndpoint, retrieveRag, type IndexedRelease } from './ragflow.ts';
import type { RagReleasePin } from './reader-policy.ts';

const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/.test(value);
const digestValue = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export type RagDeploymentRecord = RagReleasePin & {
  project: string;
  deployment: string;
  sequence: number;
  kind: 'activate' | 'rollback';
  product_version: string;
  knowledge_revision: number;
  rollback_authorized?: boolean;
  runtime_version?: string;
  held?: string[];
};

export function ragDeploymentConfigured() {
  return process.env.ONTOWICK_RAG_DEPLOYMENT_FILE !== undefined;
}

function checkedRecord(value: unknown): RagDeploymentRecord | undefined {
  if (!object(value) || !identifier(value.project) || !identifier(value.deployment) ||
      !Number.isSafeInteger(value.sequence) || (value.sequence as number) < 1 ||
      value.kind !== 'activate' && value.kind !== 'rollback' ||
      typeof value.product_version !== 'string' || !value.product_version.trim() ||
      !Number.isSafeInteger(value.knowledge_revision) || (value.knowledge_revision as number) < 1 ||
      !digestValue(value.seal) || !digestValue(value.manifest_digest) ||
      !backendId(value.dataset) || !backendId(value.document)) return;
  if (value.kind === 'rollback' && value.rollback_authorized !== true) return;
  if (value.runtime_version !== undefined && (typeof value.runtime_version !== 'string' || !value.runtime_version.trim())) return;
  if (value.held !== undefined && (!Array.isArray(value.held) || !value.held.every(id => typeof id === 'string' && /^rule-[a-f0-9]{32}$/.test(id)) ||
      new Set(value.held).size !== value.held.length)) return;
  const allowed = new Set(['project', 'deployment', 'sequence', 'kind', 'product_version', 'knowledge_revision',
    'seal', 'manifest_digest', 'dataset', 'document', 'rollback_authorized', 'runtime_version', 'held']);
  if (Object.keys(value).some(key => !allowed.has(key))) return;
  return {
    project: value.project, deployment: value.deployment, sequence: value.sequence as number,
    kind: value.kind, product_version: value.product_version, knowledge_revision: value.knowledge_revision as number,
    seal: value.seal, manifest_digest: value.manifest_digest, dataset: value.dataset, document: value.document,
    ...(value.kind === 'rollback' ? { rollback_authorized: true } : {}),
    ...(typeof value.runtime_version === 'string' ? { runtime_version: value.runtime_version } : {}),
    ...(Array.isArray(value.held) ? { held: value.held as string[] } : {}),
  };
}

export function deployedRuntimeVersion(record: RagDeploymentRecord) {
  return record.runtime_version ?? record.product_version;
}

export async function readTrustedDeployment(root: string): Promise<RagDeploymentRecord> {
  const record = checkedRecord(await readExternalAuthority(root, process.env.ONTOWICK_RAG_DEPLOYMENT_FILE));
  if (!record) throw new Error('部署状态不可用');
  return record;
}

export function deploymentPinsRelease(record: RagDeploymentRecord, manifest: Record<string, unknown>, indexed: {
  seal: string; manifest_digest: string; dataset: string; document: string; knowledge_revision: number;
}) {
  return record.project === manifest.project && record.product_version === manifest.product_version &&
    record.knowledge_revision === indexed.knowledge_revision && record.seal === indexed.seal &&
    record.manifest_digest === indexed.manifest_digest && record.dataset === indexed.dataset &&
    record.document === indexed.document;
}

async function findPinnedRelease(root: string, pin: RagReleasePin) {
  let names: string[] = [];
  try { names = await readdir(await canonicalProjectPath(root, '.product-docs/exports')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return;
  }
  for (const name of names.filter(item => /^rag-[a-f0-9]{64}$/.test(item))) {
    const directory = '.product-docs/exports/' + name;
    try {
      if (!(await lstat(await canonicalProjectPath(root, directory))).isDirectory()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const manifestText = await readOptional(root, directory + '/manifest.json');
    const entriesText = await readOptional(root, directory + '/entries.jsonl');
    if (!manifestText || entriesText === undefined) continue;
    const manifest: unknown = JSON.parse(manifestText);
    if (!object(manifest) || digest(manifest) !== pin.manifest_digest) continue;
    const receiptCandidates = (await readdir(await canonicalProjectPath(root, directory)))
      .filter(item => /^ragflow-[a-f0-9]{24}\.json$/.test(item));
    for (const receiptFile of receiptCandidates) {
      const receiptText = await readOptional(root, directory + '/' + receiptFile);
      if (!receiptText) continue;
      const receipt: unknown = JSON.parse(receiptText);
      if (!object(receipt) || !localEndpoint(receipt.endpoint) || receipt.dataset !== pin.dataset ||
          receipt.document !== pin.document || receipt.seal !== pin.seal ||
          receipt.manifest_digest !== pin.manifest_digest || !Number.isSafeInteger(receipt.knowledge_revision)) continue;
      const entries = entriesText.trim() ? entriesText.trimEnd().split('\n').map(row => JSON.parse(row) as Entry) : [];
      return {
        directory, receiptPath: directory + '/' + receiptFile, manifest, entries,
        indexed: {
          endpoint: receipt.endpoint as string, dataset: pin.dataset, document: pin.document,
          seal: pin.seal, manifest_digest: pin.manifest_digest, knowledge_revision: receipt.knowledge_revision as number,
        } satisfies IndexedRelease,
      };
    }
  }
}

async function confirmRetrieval(indexed: IndexedRelease, entries: Entry[]) {
  for (const entry of entries) {
    const hits = await retrieveRag(indexed, entries, entry.questions[0] ?? entry.title);
    if (!hits.some(hit => hit.reference === entry.reference && hit.text === entry.text)) return false;
  }
  return entries.length > 0;
}

function statePath(deployment: string) {
  return '.product-docs/exports/rag-deploy-' + deployment + '.json';
}

async function writeState(root: string, path: string, value: unknown) {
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

function completed(notice: RagDeploymentRecord) {
  return { status: 'completed' as const, deployment: notice.deployment, product_version: notice.product_version,
    knowledge_revision: notice.knowledge_revision, sequence: notice.sequence, record: notice };
}

export async function deployRag(root: string) {
  if (!hasRagCredential()) return blocked('RAGFLOW_CREDENTIAL_REQUIRED');
  try {
    const notice = await readTrustedDeployment(root);
    const found = await findPinnedRelease(root, notice);
    if (!found || found.manifest.project !== notice.project || found.manifest.product_version !== notice.product_version ||
        found.indexed.knowledge_revision !== notice.knowledge_revision) {
      return blocked('RAG_DEPLOYMENT_UNCONFIRMED');
    }
    if (!await confirmRetrieval(found.indexed, found.entries)) return blocked('RAG_DEPLOYMENT_UNCONFIRMED');
    const previousText = await readOptional(root, statePath(notice.deployment));
    const previous = previousText ? checkedRecord(JSON.parse(previousText)) : undefined;
    if (previous) {
      if (previous.sequence === notice.sequence && digest(previous) === digest(notice)) return completed(notice);
      if (notice.sequence !== previous.sequence + 1) return blocked('RAG_DEPLOYMENT_STALE');
    } else if (notice.sequence !== 1) {
      return blocked('RAG_DEPLOYMENT_STALE');
    }
    await writeState(root, statePath(notice.deployment), notice);
    return completed(notice);
  } catch {
    return blocked('RAG_DEPLOYMENT_UNCONFIRMED');
  }
}
