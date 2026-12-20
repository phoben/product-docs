import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalPath, canonicalProjectPath } from '../../core/paths.ts';
import { backendId, hasRagCredential, localEndpoint, retrieveRag, type IndexedRelease } from '../../core/rag/ragflow.ts';
import { entryDigest, ruleId, type Entry } from '../../core/rag/distribution.ts';
import { missingRelation, planRagAnswer, readerItem } from '../../core/rag/query.ts';
import { policyAllowsDeployedRelease, policyAllowsRelease, ragPolicyConfigured, readRagReaderPolicy, type RagReaderPolicy } from '../../core/rag/reader-policy.ts';
import { deployedRuntimeVersion, deploymentPinsRelease, ragDeploymentConfigured, readAcceptedDeployment } from '../../core/rag/deployment.ts';

export const ragTool = {
  name: 'ontowick_rag_search',
  description: '在当前获准的产品知识版本中检索业务说明，返回正文、必要条件和同版手册引用。',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: { type: 'object', properties: {
    question: { type: 'string', minLength: 1, maxLength: 600 },
    cursor: { type: 'string', minLength: 1, maxLength: 800 },
  }, required: ['question'], additionalProperties: false },
};

export const ragReferenceTool = {
  name: 'ontowick_rag_reference',
  description: '按当前授权打开同版手册引用，只返回获准条目的正文和必要条件。',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: { type: 'object', properties: {
    reference: { type: 'string', minLength: 1, maxLength: 80 },
  }, required: ['reference'], additionalProperties: false },
};

export const ragFeedbackTool = {
  name: 'ontowick_rag_feedback',
  description: '在反馈已启用且当前读者获授权时，提交脱敏后的问题分类及必要业务关联。',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  inputSchema: { type: 'object', properties: {
    category: { type: 'string', enum: ['no_hit', 'repeated_clarification', 'correction'] },
    question: { type: 'string', minLength: 1, maxLength: 600 },
    association: { type: 'object', properties: {
      target: { type: 'string', minLength: 1, maxLength: 96 },
      reference: { type: 'string', minLength: 1, maxLength: 80 },
    }, additionalProperties: false },
  }, required: ['category', 'question'], additionalProperties: false },
};

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const validDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const pageSize = 2;
const denied = (): never => { throw new Error('当前查询授权不可用'); };

function indexedRelease(value: unknown): value is IndexedRelease {
  return object(value) && localEndpoint(value.endpoint) && backendId(value.dataset) && backendId(value.document) &&
    validDigest(value.seal) && validDigest(value.manifest_digest) && Number.isSafeInteger(value.knowledge_revision);
}

function readerEntry(value: unknown): value is Entry {
  return object(value) && typeof value.id === 'string' && /^rule-[a-f0-9]{32}$/.test(value.id) &&
    typeof value.title === 'string' && typeof value.text === 'string' && Array.isArray(value.questions) &&
    value.questions.every(q => typeof q === 'string') && value.reference === 'manual.md#' + value.id &&
    value.content_digest === entryDigest(value as Entry);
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
  return { indexed, entries, manifest, seal: digest(indexed), directory };
}

function projectRootFromReceipt(path: string) {
  return dirname(dirname(dirname(dirname(path))));
}

async function currentlyWithdrawn(path: string, manifest: Record<string, unknown>, indexed: IndexedRelease) {
  if (typeof manifest.project !== 'string' || typeof manifest.scope !== 'string' ||
      typeof manifest.role !== 'string' || typeof manifest.language !== 'string') denied();
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(projectRootFromReceipt(path), '.product-docs/rag-distribution.json'), 'utf8'));
  } catch {
    denied();
  }
  if (!object(raw) || raw.project !== manifest.project || raw.dataset !== indexed.dataset) denied();
  const distribution = raw as Record<string, unknown>;
  if (distribution.withdrawn === undefined) return [] as string[];
  if (!Array.isArray(distribution.withdrawn) ||
      !distribution.withdrawn.every(target => typeof target === 'string' && target.length > 0)) denied();
  return (distribution.withdrawn as string[]).map(target =>
    ruleId(manifest.project as string, manifest.scope as string, manifest.role as string, manifest.language as string, target));
}

function heldForRuntime(deployed: Awaited<ReturnType<typeof readAcceptedDeployment>>, entries: Entry[]) {
  const known = new Set(entries.map(entry => entry.id));
  const scoped = (deployed.held ?? []).filter(id => known.has(id));
  if (deployedRuntimeVersion(deployed) !== deployed.product_version && !scoped.length) {
    return new Set(entries.map(entry => entry.id));
  }
  return new Set(scoped);
}

function deploymentBound(policy: { deployment?: string }) {
  return typeof policy.deployment === 'string';
}

async function assertCurrentRelease(path: string, indexed: IndexedRelease, manifest: Record<string, unknown>, policy?: { deployment?: string }) {
  if (policy && deploymentBound(policy) && !ragDeploymentConfigured()) denied();
  if (ragDeploymentConfigured()) {
    const deployed = await readAcceptedDeployment(projectRootFromReceipt(path));
    if (!deploymentPinsRelease(deployed, manifest, indexed)) throw new Error('知识分发版本已变化');
    return;
  }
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

function encodeCursor(sessionKey: Uint8Array, policy: RagReaderPolicy, indexed: IndexedRelease, question: string, offset: number) {
  const payload = Buffer.from(JSON.stringify({
    q: sha(question), o: offset, v: policy.permissionVersion, s: indexed.seal,
  }), 'utf8').toString('base64url');
  const mac = createHmac('sha256', sessionKey).update(payload).digest('base64url');
  return payload + '.' + mac;
}

function decodeCursor(sessionKey: Uint8Array, policy: RagReaderPolicy, indexed: IndexedRelease, question: string, cursor: string) {
  const [payload, mac] = cursor.split('.');
  if (!payload || !mac) denied();
  const expected = createHmac('sha256', sessionKey).update(payload).digest();
  const actual = Buffer.from(mac, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) denied();
  const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (!object(value) || value.q !== sha(question) || value.v !== policy.permissionVersion || value.s !== indexed.seal ||
      typeof value.o !== 'number' || !Number.isSafeInteger(value.o) || value.o < 0) {
    throw new Error('当前查询授权不可用');
  }
  return value.o;
}

async function authorize(path: string, initial: Awaited<ReturnType<typeof readRagRelease>>, subject: string) {
  const policy = await readRagReaderPolicy(initial.directory, subject);
  const current = await readRagRelease(path);
  if (current.seal !== initial.seal) throw new Error('知识分发版本已变化');
  await assertCurrentRelease(path, current.indexed, current.manifest, policy);
  if (deploymentBound(policy) || ragDeploymentConfigured()) {
    if (!ragDeploymentConfigured()) denied();
    const deployed = await readAcceptedDeployment(projectRootFromReceipt(path));
    if (policy.deployment !== deployed.deployment || policy.project !== deployed.project ||
        policy.product_version !== deployedRuntimeVersion(deployed) ||
        !deploymentPinsRelease(deployed, current.manifest, current.indexed) ||
        !policyAllowsDeployedRelease(policy, current.manifest, current.indexed, deployedRuntimeVersion(deployed))) {
      denied();
    }
    return { policy, current, held: new Set([...heldForRuntime(deployed, current.entries),
      ...await currentlyWithdrawn(path, current.manifest, current.indexed)]) };
  }
  if (!policyAllowsRelease(policy, current.manifest, current.indexed)) denied();
  return { policy, current, held: new Set<string>() };
}

export async function ragReader(path: string) {
  if (!path || !isAbsolute(path) || !hasRagCredential() || !ragPolicyConfigured()) throw new Error('请配置本机阅读服务');
  const initial = await readRagRelease(path);
  const started = await readRagReaderPolicy(initial.directory);
  if (deploymentBound(started) || ragDeploymentConfigured()) {
    if (!ragDeploymentConfigured()) denied();
    const deployed = await readAcceptedDeployment(projectRootFromReceipt(path));
    if (started.deployment !== deployed.deployment || started.project !== deployed.project ||
        started.product_version !== deployedRuntimeVersion(deployed) ||
        !deploymentPinsRelease(deployed, initial.manifest, initial.indexed) ||
        !policyAllowsDeployedRelease(started, initial.manifest, initial.indexed, deployedRuntimeVersion(deployed))) denied();
  } else if (!policyAllowsRelease(started, initial.manifest, initial.indexed)) denied();
  await assertCurrentRelease(path, initial.indexed, initial.manifest, started);
  const subject = started.subject;
  const sessionKey = randomBytes(32);
  const tools = async () => {
    try {
      await authorize(path, initial, subject);
      const { feedbackEnabled } = await import('../../core/rag/feedback.ts');
      return await feedbackEnabled(projectRootFromReceipt(path))
        ? [ragTool, ragReferenceTool, ragFeedbackTool] : [ragTool, ragReferenceTool];
    } catch {
      return [];
    }
  };
  const search = async (args: unknown) => {
    if (!object(args) || typeof args.question !== 'string' || !args.question.trim() || args.question.length > 600 ||
        Object.keys(args).some(key => key !== 'question' && key !== 'cursor') ||
        args.cursor !== undefined && (typeof args.cursor !== 'string' || !args.cursor || args.cursor.length > 800)) {
      throw new Error('请提供一个查询问题');
    }
    const started = await authorize(path, initial, subject);
    const planned = await planRagAnswer(started.current.entries, args.question, started.held, (query, limit) =>
      retrieveRag(started.current.indexed, started.current.entries, query, limit));
    const { policy, current, held } = await authorize(path, initial, subject);
    if (policy.permissionVersion !== started.policy.permissionVersion || current.seal !== started.current.seal) denied();
    const allowed = new Map(current.entries.filter(entry => !held.has(entry.id)).map(entry => [entry.id, entry]));
    const items = planned.items.flatMap(entry => {
      const currentEntry = allowed.get(entry.id);
      return currentEntry && currentEntry.title === entry.title && currentEntry.text === entry.text &&
        !missingRelation(currentEntry, allowed, held) ? [currentEntry] : [];
    });
    const dropped = items.length !== planned.items.length;
    const status = planned.status === 'clarify' ? 'clarify'
      : planned.status === 'completed' && !items.length ? 'unknown'
      : dropped || planned.status === 'pending' ? 'pending' : planned.status;
    const lead = items[0];
    const visibleExcluded = status === 'pending' ? (planned.excluded_examples ?? []).filter(item => {
      const entry = allowed.get(item.reference.slice('manual.md#'.length));
      return entry?.reference === item.reference && !missingRelation(entry, allowed, held);
    }).slice(0, 2) : [];
    const offset = typeof args.cursor === 'string' ? decodeCursor(sessionKey, policy, current.indexed, args.question, args.cursor) : 0;
    const page = status === 'clarify' ? [] : items.slice(offset, offset + pageSize).map(readerItem);
    const next = status !== 'clarify' && offset + page.length < items.length
      ? encodeCursor(sessionKey, policy, current.indexed, args.question, offset + page.length) : undefined;
    const data = { status: status === 'completed' && !page.length ? 'unknown' : status,
      question: planned.question, knowledge_revision: current.indexed.knowledge_revision,
      permission_version: policy.permissionVersion, items: page,
      ...(planned.clarify ? { clarify: planned.clarify } : {}),
      ...(planned.check ? { check: planned.check } : {}),
      ...(visibleExcluded.length ? { excluded_examples: visibleExcluded } : {}),
      ...(status === 'completed' && lead?.conclusion ? { conclusion: lead.conclusion } : {}),
      ...(status === 'completed' && lead?.next_action ? { next_action: lead.next_action } : {}),
      ...(next ? { next_cursor: next } : {}) };
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
  };
  const reference = async (args: unknown) => {
    if (!object(args) || Object.keys(args).length !== 1 || typeof args.reference !== 'string' ||
        !/^manual\.md#rule-[a-f0-9]{32}$/.test(args.reference)) throw new Error('请提供当前手册引用');
    const started = await authorize(path, initial, subject);
    const { policy, current, held } = await authorize(path, initial, subject);
    if (policy.permissionVersion !== started.policy.permissionVersion || current.seal !== started.current.seal) denied();
    const allowed = new Map(current.entries.filter(item => !held.has(item.id)).map(item => [item.id, item]));
    const entry = current.entries.find(item => item.reference === args.reference);
    if (!entry || held.has(entry.id) || missingRelation(entry, allowed, held)) {
      const data = { status: entry && (held.has(entry.id) || missingRelation(entry, allowed, held)) ? 'pending' : 'unknown',
        knowledge_revision: current.indexed.knowledge_revision,
        permission_version: policy.permissionVersion, items: [] as ReturnType<typeof readerItem>[] };
      return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    const data = { status: 'completed', knowledge_revision: current.indexed.knowledge_revision,
      permission_version: policy.permissionVersion, items: [readerItem(entry)] };
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
  };
  const feedback = async (args: unknown) => {
    await authorize(path, initial, subject);
    const { submitRagFeedback } = await import('../../core/rag/feedback.ts');
    const result = await submitRagFeedback(projectRootFromReceipt(path), args);
    return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  };
  return {
    tools,
    invoke: async (name: string, args: unknown) => name === ragReferenceTool.name ? reference(args)
      : name === ragFeedbackTool.name ? feedback(args) : search(args),
  };
}
