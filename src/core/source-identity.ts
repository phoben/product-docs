import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const execute = promisify(execFile);
export interface SourceIdentityContext { sourceRoot: string; kind: 'git' | 'directory'; commonDirectory?: string; scope?: string }
const validId = (id: unknown): id is string => typeof id === 'string' && /^source_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

/** 登记写入很短，等待合法并发写入结束；超时仍保留未知锁供核实。 */
export async function identityWriteLock(path: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    await assertNoSymbolicPath(path, true);
    try { return await open(path, 'wx'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt === 49) throw new Error('来源身份登记忙或存在中断锁，请核实后重试');
      await delay(20);
    }
  }
  throw new Error('来源身份登记未取得锁');
}

export async function assertNoSymbolicPath(path: string, allowMissing = false) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('来源身份路径不能经过符号链接'); }
    catch (error) { if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  }
}

export async function sourceIdentityContext(source: string): Promise<SourceIdentityContext> {
  await assertNoSymbolicPath(source);
  const sourceRoot = await realpath(source);
  let top: string, common: string;
  try {
    top = (await execute('git', ['-C', sourceRoot, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' })).stdout.trim();
    common = (await execute('git', ['-C', sourceRoot, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' })).stdout.trim();
  } catch { return { sourceRoot, kind: 'directory' }; }
  await assertNoSymbolicPath(top);
  await assertNoSymbolicPath(resolve(sourceRoot, common));
  const repositoryRoot = await realpath(top), commonDirectory = await realpath(resolve(sourceRoot, common));
  await assertNoSymbolicPath(join(repositoryRoot, '.git'));
  const scope = relative(repositoryRoot, sourceRoot);
  if (scope === '..' || scope.startsWith('..' + sep) || isAbsolute(scope)) throw new Error('Git 来源范围不在仓库内');
  return { sourceRoot, kind: 'git', commonDirectory, scope: scope.split(sep).join('/') || '.' };
}

/** 共同 Git 目录仅保存逻辑范围到编号的缓存，不共享任务或来源内容。 */
export async function sharedGitSourceIdentity(context: SourceIdentityContext, proposed?: string) {
  if (context.kind !== 'git' || !context.commonDirectory || !context.scope || proposed && !validId(proposed)) throw new Error('Git 来源身份上下文无效');
  const path = join(context.commonDirectory, '.product-docs/source-identities.json');
  const lockPath = path + '.lock';
  await assertNoSymbolicPath(path, true); await assertNoSymbolicPath(lockPath, true);
  await mkdir(dirname(path), { recursive: true });
  const lock = await identityWriteLock(lockPath);
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, writer_id: randomUUID() }));
    let original: string | null = null;
    let record: { schema_version: '1.0'; scopes: Record<string, string> } = { schema_version: '1.0', scopes: {} };
    try {
      original = await readFile(path, 'utf8'); record = JSON.parse(original);
      if (record.schema_version !== '1.0' || !record.scopes || typeof record.scopes !== 'object' || Array.isArray(record.scopes)
        || Object.values(record.scopes).some(id => !validId(id))) throw new Error('共同 Git 来源身份缓存无效');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (Object.hasOwn(record.scopes, context.scope)) {
      const existing = record.scopes[context.scope];
      if (proposed && proposed !== existing) throw new Error('既有来源身份与共同工作树登记冲突，保留原编号并先处理迁移');
      return existing;
    }
    const id = proposed ?? `source_${randomUUID()}`;
    Object.defineProperty(record.scopes, context.scope, { value: id, enumerable: true, writable: true, configurable: true });
    await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    let current: string | null = null;
    try { current = await readFile(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (current !== original) throw new Error('共同来源身份缓存发生变化，停止覆盖');
    await assertNoSymbolicPath(path, true);
    await rename(temporary, path);
    return id;
  } finally { await rm(temporary, { force: true }); await lock.close(); await rm(lockPath); }
}
