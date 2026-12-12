import { mkdir, lstat, readFile, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { checkoutRemote } from '../adapters/sources/git.ts';
import { createSnapshotRun, persistentSourceIdentity } from './runs.ts';

export async function createRemoteRun(project: string, url: string, ref: string, options: { intent?: string; scope?: string[]; includeDirectories?: string[] } = {}) {
  const root = await realpath(project);
  let current = root;
  for (const part of ['.product-docs', 'sources', 'checkouts']) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('远程来源缓存不能经过符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const checkout = await checkoutRemote(url, ref, current, { includeDirectories: options.includeDirectories });
  const registry = join(root, '.product-docs/sources', 'remote-' + createHash('sha256').update(url).digest('hex') + '.json');
  try { if ((await lstat(registry)).isSymbolicLink()) throw new Error('远程来源身份不能是符号链接'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  let previous: { source_id: string; origin: string } | undefined;
  try {
    previous = JSON.parse(await readFile(registry, 'utf8'));
    if (previous?.origin !== url || !/^source_[0-9a-f-]{36}$/.test(previous.source_id)) throw new Error('远程来源身份记录无效');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const proposed = await persistentSourceIdentity(root, `remote:${url}`, previous?.source_id ?? `source_${randomUUID()}`);
  try { await writeFile(registry, JSON.stringify({ source_id: proposed, origin: url }), { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const identity = JSON.parse(await readFile(registry, 'utf8'));
  if (identity.origin !== url || !/^source_[0-9a-f-]{36}$/.test(identity.source_id)) throw new Error('远程来源身份记录无效');
  if (identity.source_id !== proposed) throw new Error('远程来源缓存身份与持久身份不一致，请保留现场核对');
  checkout.snapshot.source_id = identity.source_id;
  checkout.snapshot.origin_uri = url;
  return createSnapshotRun(root, [checkout.snapshot], options);
}
