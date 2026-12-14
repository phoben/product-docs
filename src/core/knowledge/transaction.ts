import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, rmdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { digest, object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { moveWithoutReplacing } from './move-without-replacing.ts';
import { withWriteOnceLock } from './write-once-lock.ts';

export const validSubmissionId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(id);

export async function readOptional(root: string, path: string) {
  try { return await readFile(await canonicalProjectPath(root, path), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// 读者只通过正式文件名访问完全写入的内容。并发写者不能替换同名结果。
export async function writeOnce(root: string, path: string, contents: string, beforeCommit?: () => Promise<void>) {
  const file = await canonicalProjectPath(root, path);
  await mkdir(dirname(file), { recursive: true });
  try { await lstat(file); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const id = randomUUID();
  const owner = 'owner-' + process.pid + '-' + id;
  const temporary = await canonicalProjectPath(root, path + '.' + id + '.tmp');
  const staging = await canonicalProjectPath(root, path + '.' + id + '.claim');
  await mkdir(staging);
  try {
    const output = await open(temporary, 'wx');
    try {
      await output.writeFile(contents);
      await output.sync();
    } finally { await output.close(); }
    // 共用旧候选的锁，同时用提交原语防止更早、不识别该锁的写入者与我们竞争。
    return await withWriteOnceLock(root, path, staging, owner, async (ownerPath, delegate) => {
      const target = await canonicalProjectPath(root, path);
      if (beforeCommit) {
        try { await lstat(target); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        await beforeCommit();
      }
      try {
        await link(temporary, target);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return false;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'ENOTSUP')) {
          return await moveWithoutReplacing(await canonicalProjectPath(root, temporary), target, ownerPath, delegate);
        }
        throw error;
      }
    });
  } finally {
    await unlink(temporary).catch(() => undefined);
    await unlink(staging + '/' + owner).catch(() => undefined);
    await rmdir(staging).catch(() => undefined);
  }
}

export function writeJsonOnce(root: string, path: string, value: unknown, beforeCommit?: () => Promise<void>) {
  return writeOnce(root, path, JSON.stringify(value, null, 2) + '\n', beforeCommit);
}

export type Journal = {
  version: 1;
  worktree: string;
  request: Record<string, unknown>;
  revision: number;
  revision_digest: string;
  source_sequence?: number | null;
  review: Record<string, unknown>;
};

const journalPath = (id: string) => '.product-docs/knowledge-transactions/' + id + '.json';
const decisionPath = (id: string) => '.product-docs/knowledge-transactions/' + id + '.decision';

export async function worktreePin(root: string) {
  return digest(await canonicalProjectPath(root, '.'));
}

export async function readJournal(root: string, id: string) {
  const text = await readOptional(root, journalPath(id));
  if (text === undefined) return;
  const raw: unknown = JSON.parse(text);
  if (!object(raw) || !object(raw.body) || raw.body.version !== 1 || raw.digest !== digest(raw.body) ||
      !object(raw.body.request) || raw.body.request.submission_id !== id || !object(raw.body.review) ||
      typeof raw.body.revision !== 'number' || !Number.isSafeInteger(raw.body.revision) || raw.body.revision < 1 ||
      typeof raw.body.revision_digest !== 'string' || !/^[0-9a-f]{64}$/.test(raw.body.revision_digest) ||
      (raw.body.source_sequence !== undefined && raw.body.source_sequence !== null &&
        (typeof raw.body.source_sequence !== 'number' || !Number.isSafeInteger(raw.body.source_sequence) || raw.body.source_sequence < 0)) ||
      raw.body.worktree !== await worktreePin(root)) {
    throw new Error('候选日志已损坏、版本不受支持或属于其他工作树');
  }
  return raw.body as Journal;
}

export async function writeJournal(root: string, id: string, body: Journal) {
  return writeJsonOnce(root, journalPath(id), { body, digest: digest(body) });
}

export async function readDecision(root: string, id: string) {
  const value = await readOptional(root, decisionPath(id));
  if (value !== undefined && value !== 'publish\n' && value !== 'discard\n') {
    throw new Error('候选恢复决定已损坏');
  }
  return value?.trim();
}

export async function decide(root: string, id: string, action: 'publish' | 'discard') {
  await writeOnce(root, decisionPath(id), action + '\n');
  return await readDecision(root, id);
}
