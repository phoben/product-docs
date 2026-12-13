import { createHash } from 'node:crypto';
import { object, type Diagnostic } from '../../schema/knowledge.ts';
import { mergeBlocks } from '../update.ts';
import { readOptional, validSubmissionId, writeOnce } from './transaction.ts';

export type DocumentPin = {
  id: string;
  generated_digest: string;
  markdown_digest: string;
  draft_path: string | null;
  draft_digest: string | null;
};
type DocumentReview = {
  id: string;
  base: string | null;
  current: string | null;
  proposed: string;
  merged: string | null;
  conflicts: string[];
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const contentPath = (sha256: string) => 'docs/knowledge/content/' + sha256 + '.md';
const relativeMarkdown = (path: unknown): path is string =>
  typeof path === 'string' && path.endsWith('.md') && !/[:\\\x00-\x1f]/.test(path) &&
  path.split('/').every(part => part && part !== '.' && part !== '..');

async function content(root: string, sha256: string) {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Markdown 内容摘要格式不合法');
  const text = await readOptional(root, contentPath(sha256));
  if (text === undefined || hash(text) !== sha256) throw new Error('Markdown 内容缺失或与已采纳摘要不符');
  return text;
}

export async function readDocuments(root: string, pins: DocumentPin[]) {
  return Promise.all(pins.map(async ({ id, markdown_digest, generated_digest }) => {
    if (generated_digest !== markdown_digest) await content(root, generated_digest);
    return { id, markdown_digest, markdown: await content(root, markdown_digest) };
  }));
}

export async function publishMarkdown(root: string, blobs: Map<string, string>) {
  for (const [sha256, text] of blobs) {
    if (!await writeOnce(root, contentPath(sha256), text)) await content(root, sha256);
  }
}

export async function prepareMarkdown(root: string, requested: unknown, prior: DocumentPin[]) {
  const pins = new Map(prior.map(pin => [pin.id, pin]));
  const reviewed: DocumentReview[] = [];
  const blobs = new Map<string, string>();
  const diagnostics: Diagnostic[] = [];
  const report = (target: string, location: string, message: string) =>
    diagnostics.push({ code: 'INVALID_DOCUMENT', target, location, message });
  if (requested === undefined) requested = [];
  if (!Array.isArray(requested)) {
    report('project', '/documents', '正文变更必须是数组');
    return { pins: prior, reviewed, blobs, diagnostics };
  }
  const ids = new Set<string>();
  for (const [index, item] of requested.entries()) {
    const location = '/documents/' + index;
    if (!object(item) || !validSubmissionId(item.id) || ids.has(item.id) ||
        (item.draft_path !== null && !relativeMarkdown(item.draft_path)) || typeof item.proposed !== 'string') {
      report('project', location, '正文编号、Markdown 草稿相对路径或建议稿不合法');
      continue;
    }
    const { id, draft_path, proposed } = item;
    ids.add(id);
    const previous = pins.get(id);
    if (previous?.draft_path && previous.draft_path !== draft_path) {
      report(id, location, '请保留此正文原有的人工稿路径');
      continue;
    }
    const draft = draft_path === null ? undefined : await readOptional(root, draft_path);
    const draft_digest = draft === undefined ? null : hash(draft);
    let base: string | null = null;
    let current: string | null = draft ?? null;
    let merged: string | null = current;
    let conflicts: string[];
    try {
      const adopted = previous ? await content(root, previous.markdown_digest) : null;
      if (previous) base = await content(root, previous.generated_digest);
      if (draft_path !== null && draft === undefined) conflicts = ['missing_draft'];
      else if (!previous && draft_path === null) {
        mergeBlocks(proposed, proposed, proposed);
        merged = proposed;
        conflicts = [];
      } else {
        if (draft_path === null || draft_digest === previous?.draft_digest) current = adopted;
        const result = mergeBlocks(base, current ?? '', proposed);
        merged = result.text;
        conflicts = result.conflicts;
      }
    } catch {
      conflicts = ['invalid_baseline_or_blocks'];
    }
    reviewed.push({ id, base, current, proposed, merged, conflicts });
    if (conflicts.length || merged === null) continue;
    const generated_digest = hash(proposed), markdown_digest = hash(merged);
    blobs.set(generated_digest, proposed);
    blobs.set(markdown_digest, merged);
    pins.set(id, { id, generated_digest, markdown_digest, draft_path, draft_digest });
  }
  try { await readDocuments(root, prior.filter(pin => !ids.has(pin.id))); }
  catch {
    diagnostics.push({ code: 'MARKDOWN_MISMATCH', target: 'project', location: '/documents', message: '未变更的已采纳正文缺失或摘要不符' });
  }
  return { pins: [...pins.values()], reviewed, blobs, diagnostics };
}
