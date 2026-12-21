import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { runSelection } from '../selection/index.ts';
import { readSelectionJson } from '../selection/request.ts';

const configFile = '.product-docs/rag-distribution.json';
const exportInput = '.product-docs/inputs/knowledge-export.json';
const exportRoot = '.product-docs/exports';
export const blocked = (code: string) => ({ status: 'blocked' as const, code });
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/.test(value);
const safeMetadata = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 &&
  value.trim() === value && value.length > 0 && !/[\x00-\x1f<>\[\]#\\/]/.test(value);
const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const itemKeys = ['target', 'title', 'questions', 'conclusion', 'conditions', 'next_action', 'entry', 'aliases',
  'conflicts_with', 'relations', 'live_checks', 'applies', 'permission'] as const;
const listField = (value: unknown, ids = false) => value === undefined || Array.isArray(value) && value.length <= 8 &&
  value.every(item => ids ? identifier(item) : safeMetadata(item)) && new Set(value).size === value.length;

export type ApprovedItem = {
  target: string; title: string; questions: string[];
  conclusion?: string; conditions?: string[]; next_action?: string; entry?: string; aliases?: string[];
  conflicts_with?: string[]; relations?: string[]; live_checks?: string[]; applies?: string[];
  permission?: 'read' | 'submit';
};
type PackageMetadata = { project: string; items: ApprovedItem[]; withdrawn: string[] };
type Destination = PackageMetadata & { endpoint: string; dataset: string; knowledge_digest: string };

function validItem(value: unknown): value is ApprovedItem {
  if (!object(value) || Object.keys(value).some(key => !itemKeys.includes(key as typeof itemKeys[number])) ||
      !identifier(value.target) || !safeMetadata(value.title) ||
      !Array.isArray(value.questions) || value.questions.length > 8 || !value.questions.every(safeMetadata)) return false;
  if (value.conclusion !== undefined && !safeMetadata(value.conclusion)) return false;
  if (value.next_action !== undefined && !safeMetadata(value.next_action)) return false;
  if (value.entry !== undefined && !safeMetadata(value.entry)) return false;
  if (value.permission !== undefined && value.permission !== 'read' && value.permission !== 'submit') return false;
  return listField(value.conditions) && listField(value.aliases) && listField(value.conflicts_with) &&
    listField(value.relations, true) && listField(value.live_checks) && listField(value.applies);
}

export function reviewedFields(item: ApprovedItem) {
  return {
    ...(item.conclusion ? { conclusion: item.conclusion } : {}),
    ...(item.conditions ? { conditions: item.conditions } : {}),
    ...(item.next_action ? { next_action: item.next_action } : {}),
    ...(item.entry ? { entry: item.entry } : {}),
    ...(item.aliases ? { aliases: item.aliases } : {}),
    ...(item.conflicts_with ? { conflicts_with: item.conflicts_with } : {}),
    ...(item.relations ? { relations: item.relations } : {}),
    ...(item.live_checks ? { live_checks: item.live_checks } : {}),
    ...(item.applies ? { applies: item.applies } : {}),
    ...(item.permission ? { permission: item.permission } : {}),
  };
}

export function entryDigest(entry: { title: string; questions: string[]; text: string } & Partial<ApprovedItem>) {
  return digest({ title: entry.title, questions: entry.questions, text: entry.text, ...reviewedFields(entry as ApprovedItem) });
}

export function normalizeGate(text: string) {
  return text.replace(/\s+/g, '').replace(/％/g, '%');
}

export function tokenPresent(text: string, token: string) {
  const hay = normalizeGate(text);
  const needle = normalizeGate(token);
  if (!needle) return false;
  let from = 0;
  while (from <= hay.length) {
    const index = hay.indexOf(needle, from);
    if (index < 0) return false;
    const before = index > 0 ? hay[index - 1] : '';
    const after = hay[index + needle.length] ?? '';
    const startOk = !/^\d/.test(needle) || !/[\d.]/.test(before);
    const endOk = !/(\d|%)$/.test(needle) || !/\d/.test(after);
    if (startOk && endOk) return true;
    from = index + 1;
  }
  return false;
}

function percentPhrase(token: string) {
  const needle = normalizeGate(token);
  const match = needle.match(/^(.*\D)(\d+(?:\.\d+)?%)$/);
  return match ? { subject: match[1], percent: match[2] } : undefined;
}

function nearestSubject(window: string, subjects: string[]) {
  let found = '';
  let at = -1;
  for (const subject of subjects) {
    const index = window.lastIndexOf(subject);
    if (index > at || index === at && subject.length > found.length) {
      found = subject;
      at = index;
    }
  }
  return found;
}

function boundPercentPresent(hay: string, subject: string, percent: string, subjects: string[]) {
  let from = 0;
  while (from <= hay.length) {
    const index = hay.indexOf(percent, from);
    if (index < 0) return false;
    const before = index > 0 ? hay[index - 1] : '';
    const after = hay[index + percent.length] ?? '';
    const startOk = !/[\d.]/.test(before);
    const endOk = !/\d/.test(after);
    if (startOk && endOk) {
      const prefix = hay.slice(0, index);
      const lastPercent = [...prefix.matchAll(/\d+(?:\.\d+)?%/g)].at(-1);
      const window = prefix.slice(lastPercent ? lastPercent.index! + lastPercent[0].length : 0);
      if (!/不是$/.test(window) && nearestSubject(window, subjects) === subject) return true;
    }
    from = index + 1;
  }
  return false;
}

function appliesTokenMatch(question: string, token: string, subjects: string[]) {
  const phrase = percentPhrase(token);
  return phrase ? boundPercentPresent(normalizeGate(question), phrase.subject, phrase.percent, subjects)
    : tokenPresent(question, token);
}

export function unmatchedApplies(question: string, item: Pick<ApprovedItem, 'applies'>) {
  const tokens = item.applies ?? [];
  if (!tokens.length) return [] as string[];
  const subjects = tokens.map(percentPhrase).flatMap(phrase => phrase ? [phrase.subject] : []);
  return tokens.filter(token => !appliesTokenMatch(question, token, subjects));
}

export function appliesMatch(question: string, item: Pick<ApprovedItem, 'applies'>) {
  const tokens = item.applies ?? [];
  if (!tokens.length) return true;
  return unmatchedApplies(question, item).length === 0;
}

export function factsBoundToText(text: string, item: Pick<ApprovedItem, 'conclusion' | 'conditions' | 'next_action' | 'applies'>) {
  if (item.conclusion && !text.includes(item.conclusion)) return false;
  if (item.next_action && !text.includes(item.next_action)) return false;
  if (item.conditions?.some(condition => !text.includes(condition))) return false;
  return appliesMatch(text, item);
}

function destination(value: unknown): Destination | undefined {
  if (!object(value) || value.version !== 1 || !identifier(value.project) ||
      !identifier(value.dataset) || typeof value.endpoint !== 'string' ||
      typeof value.knowledge_digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.knowledge_digest) ||
      !Array.isArray(value.items) || !value.items.length || !value.items.every(validItem) ||
      new Set(value.items.map(item => item.target)).size !== value.items.length) return;
  const withdrawn = value.withdrawn === undefined ? [] : value.withdrawn;
  const allowed = new Set(['version', 'project', 'knowledge_digest', 'endpoint', 'dataset', 'items', 'withdrawn']);
  if (Object.keys(value).some(key => !allowed.has(key)) || !Array.isArray(withdrawn) ||
      !withdrawn.every(identifier) || new Set(withdrawn).size !== withdrawn.length ||
      withdrawn.some(target => (value.items as ApprovedItem[]).some(item => item.target === target))) return;
  const url = new URL(value.endpoint);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== value.endpoint) return;
  return { project: value.project, endpoint: url.origin, dataset: value.dataset,
    knowledge_digest: value.knowledge_digest, items: value.items, withdrawn };
}

export const ruleId = (project: string, scope: string, role: string, language: string, target: string) =>
  'rule-' + digest([project, scope, role, language, target]).slice(0, 32);

export type Entry = {
  id: string; content_digest: string; title: string; questions: string[]; text: string; reference: string;
} & Omit<ApprovedItem, 'target' | 'title' | 'questions'>;

type Selection = Extract<Awaited<ReturnType<typeof runSelection>>, { internal: object }>;

function knowledgePackage(selection: Selection, config: PackageMetadata) {
  const { scope, role, language, product_version, revision, digest: knowledgeDigest } = selection.internal;
  const entries: Entry[] = [];
  const approved = new Map(config.items.map(item => [item.target, item]));
  for (const item of selection.ragItems ?? []) {
    const meta = approved.get(item.target);
    if (!meta) continue;
    const id = ruleId(config.project, scope, role, language, item.target);
    const { title, questions } = meta;
    if (!factsBoundToText(item.text, meta)) return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
    const reviewed = reviewedFields(meta);
    const relations = meta.relations?.map(target => ruleId(config.project, scope, role, language, target));
    const entry = { title, questions, text: item.text, ...reviewed, ...(relations ? { relations } : {}) };
    entries.push({ id, content_digest: entryDigest(entry), ...entry, reference: 'manual.md#' + id });
  }
  const withdrawn = config.withdrawn.map(target => ruleId(config.project, scope, role, language, target)).sort();
  if (!entries.length && !withdrawn.length) return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
  entries.sort((a, b) => a.id.localeCompare(b.id));
  const manual = entries.map(item => `<a id="${item.id}"></a>\n\n## ${item.title}\n\n${item.text}\n`).join('\n');
  const jsonl = entries.map(item => JSON.stringify(item)).join('\n') + (entries.length ? '\n' : '');
  const gaps = selection.internal.items.length !== entries.length || selection.status === 'partial';
  const manifest = { schema_version: 1, project: config.project, scope, role, language, product_version, purpose: 'rag',
    knowledge_revision: revision, knowledge_digest: knowledgeDigest, partial: gaps, withdrawn,
    files: { 'manual.md': sha(manual), 'entries.jsonl': sha(jsonl) },
    items: entries.map(({ id, content_digest, reference }) => ({ id, content_digest, reference })) };
  return { status: 'ready' as const, manifest, entries,
    files: { 'manual.md': manual, 'entries.jsonl': jsonl, 'manifest.json': JSON.stringify(manifest, null, 2) + '\n' } };
}

export async function prepareRelease(root: string) {
  const selection = await runSelection(root, { export: false, rag: true });
  if (!('internal' in selection) || !selection.internal || !selection.ragItems) {
    return blocked('RAG_SELECTION_NOT_AUTHORIZED');
  }
  try {
    const config = destination(await readSelectionJson(root, configFile));
    if (!config || config.knowledge_digest !== selection.internal.digest) return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
    const pack = knowledgePackage(selection, config);
    return pack.status === 'ready' ? { ...pack, config, seal: digest([pack.manifest, config]) } : pack;
  } catch {
    return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
  }
}

export type Release = Extract<Awaited<ReturnType<typeof prepareRelease>>, { status: 'ready' }>;

export async function saveRelease(root: string, release: Pick<Release, 'manifest' | 'files'>) {
  const parent = await canonicalProjectPath(root, exportRoot);
  await mkdir(parent, { recursive: true });
  const relativePath = exportRoot + '/rag-' + digest(release.manifest);
  const path = await canonicalProjectPath(root, relativePath);
  const stage = await mkdtemp(join(parent, '.rag-'));
  try {
    for (const [name, content] of Object.entries(release.files)) await writeFile(join(stage, name), content, { flag: 'wx' });
    try { await rename(stage, path); }
    catch (error) {
      const existing = await Promise.all(Object.entries(release.files).map(async ([name, content]) =>
        await readFile(await canonicalProjectPath(root, join(path, name)), 'utf8') === content));
      if (!existing.every(Boolean)) throw error;
    }
    return relativePath;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function exportRag(root: string) {
  try {
    await lstat(await canonicalProjectPath(root, configFile));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return exportKnowledge(root);
    return blocked('RAG_DISTRIBUTION_NOT_AUTHORIZED');
  }
  const release = await prepareRelease(root);
  if (release.status !== 'ready') return release;
  return exportPackage(root, release);
}

async function exportPackage(root: string, release: Pick<Release, 'manifest' | 'entries' | 'files'>) {
  const directory = await saveRelease(root, release);
  return { status: release.manifest.partial ? 'partial' : 'completed', directory, items: release.entries.length,
    knowledge_revision: release.manifest.knowledge_revision };
}

async function readExportMetadata(root: string): Promise<Omit<PackageMetadata, 'project'> & { project?: string } | undefined> {
  let raw: unknown;
  try {
    raw = await readSelectionJson(root, exportInput);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { items: [], withdrawn: [] };
    return;
  }
  if (!object(raw) || raw.version !== 1 || Object.keys(raw).some(key => !['version', 'project', 'items', 'withdrawn'].includes(key))) return;
  const project = raw.project;
  if (project !== undefined && !identifier(project)) return;
  const items = raw.items === undefined ? [] : raw.items;
  const withdrawn = raw.withdrawn === undefined ? [] : raw.withdrawn;
  if (!Array.isArray(items) || !items.every(validItem) || new Set(items.map(item => item.target)).size !== items.length ||
      !Array.isArray(withdrawn) || !withdrawn.every(identifier) || new Set(withdrawn).size !== withdrawn.length) return;
  return { project, items, withdrawn };
}

export async function exportKnowledge(root: string) {
  const selection = await runSelection(root, { export: false, rag: true });
  if (!('internal' in selection) || !selection.internal || !selection.ragItems || !identifier(selection.ragProject)) {
    return blocked('RAG_SELECTION_NOT_AUTHORIZED');
  }
  const metadata = await readExportMetadata(root);
  if (!metadata) return blocked('INVALID_KNOWLEDGE_EXPORT');
  const selected = new Set(selection.internal.items.map(item => item.target));
  if (metadata.withdrawn.some(id => selected.has(id))) return blocked('INVALID_KNOWLEDGE_EXPORT');
  const reviewed = new Map(metadata.items.map(item => [item.target, item]));
  const items = selection.ragItems.map(item => {
    const heading = /^ {0,3}#{1,6}[ \t]+(.+)$/m.exec(item.text)?.[1]?.trim();
    return reviewed.get(item.target) ??
      { target: item.target, title: safeMetadata(heading) ? heading : '已审核知识', questions: [] };
  });
  const pack = knowledgePackage(selection, { project: metadata.project ?? selection.ragProject, items, withdrawn: metadata.withdrawn });
  return pack.status === 'ready' ? exportPackage(root, pack) : pack;
}
