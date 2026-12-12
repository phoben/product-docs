import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertNoSymbolicPath } from '../source-identity.ts';

export const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
export const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
export const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const safeRelative = (path: string) => path !== '' && !/[:\\\0]|(^|\/)(?:\.{1,2})?(\/|$)/.test(path);
export interface Finding {
  code: string;
  path: string;
  message: string;
  blocking: boolean;
}
export type Report = (code: string, path: string, message: string, blocking?: boolean) => void;
interface File {
  kind: 'file' | 'directory' | 'unreadable';
  path: string;
  sha256?: string;
  bytes?: number;
  mode?: number;
}
export interface Scope { path: string; label: string }

export function readableText(raw: Buffer) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
}

export async function readOriginal(path: string) {
  await assertNoSymbolicPath(path, true);
  try {
    if (!(await lstat(path)).isFile()) throw new Error('预检只读取普通文件');
    return await readFile(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

export async function inventory(scopes: Scope[], excluded: ReadonlySet<string>, omitEmpty: string[] = []) {
  const files = new Map<string, File>();
  const locations = new Map<string, string>();
  async function visit(path: string, label: string) {
    if (files.has(label) || excluded.has(label)
      || /^\.product-docs\/dependencies\/environments\/(?:site|remotion)\/gen_[0-9a-f-]{36}$/.test(label)) return;
    try {
      await assertNoSymbolicPath(path);
      const info = await lstat(path);
      if (info.isDirectory()) {
        files.set(label, { kind: 'directory', path: label, mode: info.mode & 0o777 });
        for (const name of (await readdir(path)).sort()) await visit(join(path, name), label + '/' + name);
      } else if (info.isFile()) {
        const hash = createHash('sha256');
        let bytes = 0;
        for await (const chunk of createReadStream(path)) { hash.update(chunk); bytes += chunk.length; }
        files.set(label, { kind: 'file', path: label, sha256: hash.digest('hex'), bytes, mode: info.mode & 0o777 });
        locations.set(label, path);
      } else {
        files.set(label, { kind: 'unreadable', path: label });
      }
    } catch (error) {
      if (!missing(error)) files.set(label, { kind: 'unreadable', path: label });
    }
  }
  for (const scope of scopes) await visit(scope.path, scope.label);
  // 迁移日志和自有写锁可以创建工作目录，其余内容仍参与逐项比较。
  for (const directory of omitEmpty) {
    if (files.get(directory)?.kind === 'directory' && ![...files.keys()].some(label => label.startsWith(directory + '/'))) files.delete(directory);
  }
  const entries = [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {
    entries, files, sha256: digest(JSON.stringify(entries)), sourcePath: (label: string) => locations.get(label),
    async text(label: string) {
      const path = locations.get(label);
      if (!path) return null;
      const raw = await readOriginal(path);
      if (raw === null || digest(raw) !== files.get(label)?.sha256) throw new Error('预检期间文件发生变化');
      return readableText(raw);
    },
  };
}
export type Inventory = Awaited<ReturnType<typeof inventory>>;

export async function inventoryText(original: Inventory, path: string, report: Report) {
  try {
    return await original.text(path);
  } catch {
    report('unreadable_asset', path, '文件不是可读取的 UTF-8 原件，或在预检期间发生了变化');
    return null;
  }
}

export async function jsonObject(original: Inventory, path: string, report: Report) {
  const raw = await inventoryText(original, path, report);
  if (raw === null) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!object(value)) throw new Error('预期 JSON 对象');
    return value;
  } catch {
    report('unknown_format', path, '文件无法作为有效的旧版 JSON 对象读取');
    return undefined;
  }
}
