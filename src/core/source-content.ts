import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalSnapshot } from '../adapters/sources/local.ts';
import { digest } from '../adapters/sources/selection.ts';
import type { SnapshotFile } from '../adapters/sources/selection.ts';
import { assertNoSymbolicPath } from './source-identity.ts';

type ContentPart = { content?: string; content_ref?: string };

export async function sourceContentStore(project: string) {
  const directory = join(await realpath(project), '.product-docs', 'source-content');
  const readCache = new Map<string, string | undefined>();
  const saved = new Set<string>();

  async function read(ref: string) {
    if (!/^[0-9a-f]{64}$/.test(ref)) return;
    if (readCache.has(ref)) return readCache.get(ref);
    let value: string | undefined;
    const file = join(directory, ref);
    try {
      await assertNoSymbolicPath(file);
      const info = await lstat(file);
      if (info.isFile() && info.size <= 1024 * 1024) {
        const bytes = await readFile(file);
        if (digest(bytes) === ref) value = bytes.toString('utf8');
      }
    } catch { /* 保留引用，调用者显式标记内容不可用。 */ }
    readCache.set(ref, value);
    return value;
  }

  async function persist<T extends ContentPart>(part: T): Promise<T> {
    if (typeof part.content !== 'string') return part;
    const { content, ...metadata } = part;
    const ref = digest(content);
    if (!saved.has(ref) && await read(ref) === undefined) {
      const file = join(directory, ref);
      await assertNoSymbolicPath(file, true);
      await mkdir(directory, { recursive: true });
      const temporary = file + '.' + randomUUID() + '.tmp';
      await writeFile(temporary, content, { flag: 'wx' });
      try { await rename(temporary, file); }
      catch (error) {
        readCache.delete(ref);
        if (await read(ref) === undefined) throw error;
      }
      finally { await rm(temporary, { force: true }); }
    }
    saved.add(ref);
    return { ...metadata, content_ref: ref } as T;
  }

  async function restore<T extends ContentPart>(part: T, expectedLength: number, expectedHash?: string): Promise<T> {
    if (!part.content_ref) return part;
    const text = expectedHash && part.content_ref !== expectedHash ? undefined : await read(part.content_ref);
    const { content: _content, ...metadata } = part;
    return (text !== undefined && Buffer.byteLength(text) === expectedLength ? { ...metadata, content: text } : metadata) as T;
  }

  async function persistFile(file: SnapshotFile) {
    const part = await persist(file);
    return part.segments ? { ...part, segments: await Promise.all(part.segments.map(persist)) } : part;
  }

  return {
    async persist(snapshot: LocalSnapshot): Promise<LocalSnapshot> {
      // 历史快照可能含替换字符，保留其原有内联编码和版本算法。
      if (snapshot.rules_version !== '3') return snapshot;
      const files = [];
      for (const file of snapshot.files) files.push(await persistFile(file));
      const staged = [];
      for (const item of snapshot.staged ?? []) staged.push(item.file ? { ...item, file: await persistFile(item.file) } : item);
      return { ...snapshot, files, ...(snapshot.staged ? { staged } : {}) };
    },
    async restore(snapshot: LocalSnapshot) {
      const missing: string[] = [];
      async function restoreFile(file: SnapshotFile) {
        const part = await restore(file, file.size, file.hash);
        const segments = file.segments && await Promise.all(file.segments.map(segment => restore(segment, segment.end - segment.start)));
        if (segments ? segments.some(segment => segment.content === undefined) : part.content === undefined) missing.push(file.path);
        return segments ? { ...part, segments } : part;
      }
      const files = [];
      for (const file of snapshot.files) files.push(await restoreFile(file));
      const staged = [];
      for (const item of snapshot.staged ?? []) staged.push(item.file ? { ...item, file: await restoreFile(item.file) } : item);
      return { snapshot: { ...snapshot, files, ...(snapshot.staged ? { staged } : {}) }, missing: [...new Set(missing)].sort() };
    },
  };
}
