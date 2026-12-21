import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { canonicalPath, canonicalProjectPath } from '../core/paths.ts';
import type { EnvironmentCapability } from './environments.ts';

export interface RuntimePin {
  version: string;
  source: string;
  lock_text: string;
  sha256: string;
  official_skill_commit?: string;
  verification?: { adapter: 'product-docs-runtime-v1'; method: 'installed-package-probe'; result: 'passed'; runtimes: Record<string, string>; rendering: 'not_run'; host_loading: 'not_verified' };
}
export interface ProjectDependencyLock {
  schema_version: '1.0';
  capabilities: string[];
  dependencies: unknown[];
  runtime_locks?: Partial<Record<EnvironmentCapability, RuntimePin>>;
  [key: string]: unknown;
}
export const dependencyHash = (text: string) => createHash('sha256').update(text).digest('hex');
export function portableRuntimeLock(id: EnvironmentCapability, text: string) {
  // uv 的生成注释可能包含输入文件的本机绝对路径；共享锁只保留有执行意义的固定条目。
  return id === 'site' ? text.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#')).map(line => line.trimEnd()).join('\n') + '\n'
    : JSON.stringify(JSON.parse(text), null, 2) + '\n';
}
export async function dependencyFile(project: string, file: string) { return canonicalProjectPath(project, file); }
export async function optionalDependencyFile(project: string, file: string) {
  try { return await readFile(await dependencyFile(project, file), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** 共享锁只含可移交的版本与锁内容，实际目录、归属和许可使用声明留在本机。 */
export function assertRuntimePin(id: EnvironmentCapability, pin: RuntimePin) {
  if (!pin || typeof pin.lock_text !== 'string' || pin.lock_text.length > 2_000_000 || dependencyHash(pin.lock_text) !== pin.sha256) throw new Error('共享依赖锁完整性无效');
  if (id === 'site') {
    if (!['1.6.0', '1.6.1'].includes(pin.version) || pin.source !== 'https://pypi.org/simple'
      || !new RegExp(`^mkdocs==${pin.version.replaceAll('.', '\\.')}[ \\\\]*$`, 'm').test(pin.lock_text)) throw new Error('共享网页版本锁不受支持');
    // 只接受固定版本、环境标记与哈希；不接受额外索引、可编辑安装或任意下载地址。
    for (const line of pin.lock_text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))) {
      if (!/^(?:[a-zA-Z0-9_.-]+==[a-zA-Z0-9_.+!-]+(?:\s*;\s*[a-zA-Z0-9_ .<>=!()'"-]+)?\s*(?:\\)?|--hash=sha256:[0-9a-f]{64}\s*(?:\\)?)$/.test(line)) throw new Error('共享网页锁含未支持的安装指令');
    }
  } else {
    if (!['4.0.548', '4.0.549'].includes(pin.version) || pin.source !== 'https://registry.npmjs.org'
      || (pin.official_skill_commit !== undefined && pin.official_skill_commit !== '95b307d6c8b2de01548b5c8f8a1e396c18c83bbd')) throw new Error('共享视频版本锁不受支持');
    const lock = JSON.parse(pin.lock_text);
    const expected = { '@remotion/bundler': pin.version, '@remotion/renderer': pin.version, remotion: pin.version, react: '19.0.0', 'react-dom': '19.0.0' };
    if (lock.lockfileVersion !== 3 || JSON.stringify(Object.entries(lock.packages?.['']?.dependencies ?? {}).sort()) !== JSON.stringify(Object.entries(expected).sort())) throw new Error('共享视频锁的运行包组合不匹配');
    for (const [name, value] of Object.entries(lock.packages ?? {}) as Array<[string, { resolved?: string; integrity?: string; link?: boolean }]>) {
      if (!name) continue;
      const url = new URL(value.resolved ?? 'about:blank');
      if (value.link || url.protocol !== 'https:' || !['registry.npmjs.org', 'registry.npmmirror.com'].includes(url.hostname) || url.username || url.password
        || !/^sha(?:256|512)-[A-Za-z0-9+/=]+$/.test(value.integrity ?? '')) throw new Error('共享视频锁含未核对的下载来源');
    }
  }
}
export function parseProjectDependencyLock(raw: string | null): ProjectDependencyLock {
  if (raw === null) return { schema_version: '1.0', capabilities: [], dependencies: [] };
  const value = JSON.parse(raw) as ProjectDependencyLock;
  if (value.schema_version !== '1.0' || !Array.isArray(value.capabilities) || value.capabilities.some(c => typeof c !== 'string')
    || !Array.isArray(value.dependencies) || value.runtime_locks !== undefined && (!value.runtime_locks || typeof value.runtime_locks !== 'object' || Array.isArray(value.runtime_locks))) throw new Error('项目共享依赖锁格式不受支持');
  for (const [id, pin] of Object.entries(value.runtime_locks ?? {})) {
    if (id !== 'site' && id !== 'remotion') throw new Error('共享运行能力不受支持');
    assertRuntimePin(id, pin);
  }
  return value;
}
export async function readProjectDependencyLock(project: string) {
  const raw = await optionalDependencyFile(project, 'product-docs.lock.json');
  return { raw, value: parseProjectDependencyLock(raw) };
}
export async function writeDependencyFile(project: string, file: string, text: string, expected: string | null) {
  const path = await dependencyFile(project, file), temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFileExclusive(temporary, text);
    if (await optionalDependencyFile(project, file) !== expected) throw new Error('共享依赖记录被其他写入者修改，停止覆盖');
    await rename(temporary, await dependencyFile(project, file));
  } finally { await rm(temporary, { force: true }); }
}
async function writeFileExclusive(path: string, text: string) {
  const file = await open(path, 'wx');
  try { await file.writeFile(text); } finally { await file.close(); }
}
/** 项目安装器与所有运行能力共用写锁；只有显式恢复可以核实并清理已退出进程的锁。 */
async function withDependencyWriteLock<T>(project: string, operation: () => Promise<T>, recover: boolean): Promise<T> {
  const root = await canonicalPath(project);
  await mkdir(root, { recursive: true });
  const file = await dependencyFile(root, '.product-docs/dependencies/project-write.lock');
  await mkdir(dirname(file), { recursive: true });
  const previous = await optionalDependencyFile(root, '.product-docs/dependencies/project-write.lock');
  if (previous !== null && recover) {
    let pid: number;
    try { pid = JSON.parse(previous).pid; } catch { throw new Error('项目依赖写锁归属未知，请先核实'); }
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('项目依赖写锁归属未知，请先核实');
    try { process.kill(pid, 0); throw new Error('项目依赖写入进程仍在运行'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    if (await optionalDependencyFile(root, '.product-docs/dependencies/project-write.lock') !== previous) throw new Error('项目依赖写锁已变化');
    await rm(file);
  }
  let lock;
  try { lock = await open(await dependencyFile(root, '.product-docs/dependencies/project-write.lock'), 'wx'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('项目依赖正在写入，或存在需显式恢复的写锁'); throw error; }
  const owner = JSON.stringify({ pid: process.pid, writer_id: randomUUID() });
  try {
    await lock.writeFile(owner);
    if (!recover && await optionalDependencyFile(root, '.product-docs/dependencies/project-recovery.lock') !== null) throw new Error('项目依赖正在恢复');
    return await operation();
  }
  finally {
    await lock.close();
    if (await optionalDependencyFile(root, '.product-docs/dependencies/project-write.lock') === owner) await rm(await dependencyFile(root, '.product-docs/dependencies/project-write.lock'));
  }
}
export async function withProjectDependencyLock<T>(project: string, operation: () => Promise<T>, recover = false): Promise<T> {
  const root = await canonicalPath(project);
  const gate = '.product-docs/dependencies/project-recovery.lock';
  if (!recover) {
    if (await optionalDependencyFile(root, gate) !== null) throw new Error('项目依赖正在恢复，或恢复锁尚待核实');
    return withDependencyWriteLock(root, operation, false);
  }
  const file = await dependencyFile(root, gate);
  await mkdir(dirname(file), { recursive: true });
  let recovery;
  try { recovery = await open(file, 'wx'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('项目依赖恢复锁已存在，请等待或核实中断现场'); throw error; }
  const owner = JSON.stringify({ pid: process.pid, writer_id: randomUUID() });
  try { await recovery.writeFile(owner); return await withDependencyWriteLock(root, operation, true); }
  finally {
    await recovery.close();
    if (await optionalDependencyFile(root, gate) === owner) await rm(await dependencyFile(root, gate));
  }
}
