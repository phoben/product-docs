import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalPath, canonicalProjectPath } from '../../core/paths.ts';
import { backendId, hasRagCredential, localEndpoint, retrieveRag, type IndexedRelease } from '../../core/rag/ragflow.ts';
import type { Entry } from '../../core/rag/distribution.ts';

export const ragTool = {
  name: 'ontowick_rag_search',
  description: '在当前获准的产品知识版本中检索业务说明，返回正文及同版手册引用。',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: { type: 'object', properties: { question: { type: 'string', minLength: 1, maxLength: 600 } },
    required: ['question'], additionalProperties: false },
};

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const validDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function indexedRelease(value: unknown): value is IndexedRelease {
  return object(value) && localEndpoint(value.endpoint) && backendId(value.dataset) && backendId(value.document) &&
    validDigest(value.seal) && validDigest(value.manifest_digest) && Number.isSafeInteger(value.knowledge_revision);
}

function readerEntry(value: unknown): value is Entry {
  return object(value) && typeof value.id === 'string' && /^rule-[a-f0-9]{32}$/.test(value.id) &&
    typeof value.title === 'string' && typeof value.text === 'string' && Array.isArray(value.questions) &&
    value.questions.every(q => typeof q === 'string') && value.reference === 'manual.md#' + value.id &&
    value.content_digest === digest({ title: value.title, questions: value.questions, text: value.text });
}

async function readRagRelease(path: string) {
  const directory = await canonicalPath(dirname(path));
  const read = async (name: string) => readFile(await canonicalProjectPath(directory, name), 'utf8');
  const [receipt, manifestText, jsonl, manual] = await Promise.all(
    [basename(path), 'manifest.json', 'entries.jsonl', 'manual.md'].map(read));
  const indexed: unknown = JSON.parse(receipt);
  const manifest: unknown = JSON.parse(manifestText);
  if (!indexedRelease(indexed) || !object(manifest) || manifest.schema_version !== 1 ||
      manifest.knowledge_revision !== indexed.knowledge_revision || digest(manifest) !== indexed.manifest_digest ||
      !object(manifest.files) || manifest.files['entries.jsonl'] !== sha(jsonl) ||
      manifest.files['manual.md'] !== sha(manual)) throw new Error('知识包与检索回执不一致');
  const entries: unknown[] = jsonl.trimEnd().split('\n').map(row => JSON.parse(row));
  if (!entries.every(readerEntry) ||
      digest(entries.map(({ id, content_digest, reference }) => ({ id, content_digest, reference }))) !== digest(manifest.items)) {
    throw new Error('知识包条目与清单不一致');
  }
  return { indexed, entries, seal: digest(indexed), directory };
}

async function assertCurrentRelease(path: string, indexed: IndexedRelease) {
  const pointer = join(dirname(dirname(path)), 'rag-current-' + digest([indexed.endpoint, indexed.dataset]).slice(0, 24) + '.json');
  try {
    const current: unknown = JSON.parse(await readFile(pointer, 'utf8'));
    if (!object(current) || current.seal !== indexed.seal || current.manifest_digest !== indexed.manifest_digest ||
        current.document !== indexed.document) throw new Error('知识分发版本已变化');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error instanceof Error ? error : new Error('知识分发版本已变化');
  }
}

export async function ragReader(path: string) {
  if (!path || !isAbsolute(path) || !hasRagCredential()) throw new Error('请配置本机阅读服务');
  const initial = await readRagRelease(path);
  await assertCurrentRelease(path, initial.indexed);
  return async (args: unknown) => {
    if (!object(args) || Object.keys(args).length !== 1 || typeof args.question !== 'string' ||
        !args.question.trim() || args.question.length > 600) throw new Error('请提供一个查询问题');
    await assertCurrentRelease(path, initial.indexed);
    const result = await retrieveRag(initial.indexed, initial.entries, args.question);
    const current = await readRagRelease(path);
    if (current.seal !== initial.seal) throw new Error('知识分发版本已变化');
    const data = { status: result.length ? 'completed' : 'unknown',
      knowledge_revision: current.indexed.knowledge_revision, items: result };
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
  };
}
