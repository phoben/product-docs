import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { canonicalProjectPath } from '../paths.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import type { KnowledgeRecord } from '../../schema/knowledge.ts';
import { sourceLocation } from './answer.ts';

export async function reconcileSources(root: string, records: KnowledgeRecord[], sourceVersions?: Readonly<Record<string, string>>) {
  const files = new Map<string, Promise<{ sha?: string; absent?: boolean }>>();
  const changes = [];
  const invalid = new Set<string>();
  const observed = [];
  for (const record of records) {
    if (record.kind !== 'evidence') continue;
    const evidence = record as Evidence;
    let read = files.get(evidence.path);
    if (!read) {
      read = canonicalProjectPath(root, evidence.path).then(async path => {
        if (!(await lstat(path)).isFile()) return { absent: true };
        return { sha: createHash('sha256').update(await readFile(path)).digest('hex') };
      }).catch((error: NodeJS.ErrnoException) => ({ absent: error.code === 'ENOENT' || error.code === 'ENOTDIR' }));
      files.set(evidence.path, read);
    }
    const { sha, absent } = await read;
    const version = sourceVersions && Object.hasOwn(sourceVersions, evidence.source_id) ? sourceVersions[evidence.source_id] : undefined;
    observed.push([evidence.id, sha, version]);
    const code = sha === undefined ? 'EVIDENCE_UNAVAILABLE' : sha !== evidence.sha256 ? 'EVIDENCE_CHANGED'
      : version !== undefined && version !== evidence.source_version ? 'STALE_EVIDENCE' : undefined;
    if (absent || version !== undefined && version !== evidence.source_version) invalid.add(evidence.id);
    if (code) changes.push({ ...sourceLocation(evidence), code, ...(sha && sha !== evidence.sha256 ? { current_sha256: sha } : {}) });
  }
  return { changes, observed, invalid };
}
