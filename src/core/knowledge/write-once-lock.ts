import { lstat, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { resolve } from 'node:path';
import { canonicalProjectPath } from '../paths.ts';

const ownerPattern = /^owner-([1-9]\d*)-[0-9a-f-]{36}$/;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const windowsReleaseGap = (code?: string) =>
  process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '');

function belongsToTargetLock(failed: string, lock: string) {
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const target = normalize(lock);
  const actual = normalize(resolve(failed));
  return actual === target || actual.endsWith('/' + target) || actual.includes('/' + target + '/');
}

function windowsLockRealpathEbadf(error: unknown, lock: string) {
  const failure = error as NodeJS.ErrnoException;
  return process.platform === 'win32' && failure.code === 'EBADF' && failure.syscall === 'realpath' &&
    typeof failure.path === 'string' && belongsToTargetLock(failure.path, lock);
}

async function canonicalLockPath(root: string, lock: string, candidate = lock) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      // 每次仍走完整项目路径检查；只对目标锁路径上的瞬时 realpath EBADF 重试。
      return await canonicalProjectPath(root, candidate);
    } catch (error) {
      if (!windowsLockRealpathEbadf(error, lock) || attempt === 7) throw error;
      await setTimeout(25);
    }
  }
  throw Object.assign(new Error('只写一次的文件锁路径无法确认，停止覆盖'), { code: 'EBADF' });
}

async function lockMissing(root: string, lock: string) {
  try {
    await lstat(await canonicalLockPath(root, lock));
    return false;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    if (windowsReleaseGap(errorCode(error))) return false;
    throw error;
  }
}

async function removeEmpty(root: string, lock: string) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await rmdir(await canonicalLockPath(root, lock));
      return;
    } catch (error) {
      const code = errorCode(error);
      if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code ?? '')) return;
      if (!windowsReleaseGap(code)) throw error;
      await setTimeout(25);
      if (await lockMissing(root, lock)) return;
    }
  }
  if (await lockMissing(root, lock)) return;
  throw Object.assign(new Error('只写一次的文件锁释放未完成，停止覆盖'), { code: 'EPERM' });
}

async function removeOwner(root: string, lock: string, owner: string) {
  // Windows 释放归属文件时，unlink 或确认该路径可能瞬时 EPERM；只在本锁归属上短重试。
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await unlink(await canonicalLockPath(root, lock, lock + '/' + owner));
      break;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') break;
      if (!windowsReleaseGap(code) || attempt === 7) throw error;
      await setTimeout(25);
    }
  }
  await removeEmpty(root, lock);
}

async function recoverOwner(root: string, lock: string, owners: string[]) {
  if (!owners.length) {
    await removeEmpty(root, lock);
    return;
  }
  const match = owners.length === 1 && ownerPattern.exec(owners[0]);
  const pid = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) throw new Error('只写一次的文件锁归属未知，停止覆盖');
  try { process.kill(pid, 0); }
  catch (error) {
    if (errorCode(error) === 'ESRCH') await removeOwner(root, lock, owners[0]);
    else if (errorCode(error) !== 'EPERM') throw error;
  }
}

async function readOwners(root: string, lock: string) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try { return await readdir(await canonicalLockPath(root, lock)); }
    catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') return;
      if (!windowsReleaseGap(code)) throw error;
      await setTimeout(25);
      if (await lockMissing(root, lock)) return;
    }
  }
  if (await lockMissing(root, lock)) return;
  throw Object.assign(new Error('只写一次的文件锁状态无法确认，停止覆盖'), { code: 'EPERM' });
}

export async function withWriteOnceLock<T>(
  root: string, path: string, staging: string, owner: string,
  operation: (ownerPath: string, delegate: (pid: number) => void) => Promise<T>,
): Promise<T> {
  const lock = path + '.write-lock';
  const marker = await open(await canonicalProjectPath(root, staging + '/' + owner), 'wx');
  await marker.close();
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      // 带归属标记的非空目录整体发布，进程中断时不会留下一个无法确认归属的活跃锁。
      await rename(await canonicalProjectPath(root, staging), await canonicalLockPath(root, lock));
    } catch (error) {
      // 校验锁路径与打开目录之间，另一进程可能已经释放；在下一次循环重新竞争。
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY', 'ENOENT'].includes(errorCode(error) ?? '')) throw error;
      const owners = await readOwners(root, lock);
      if (owners) await recoverOwner(root, lock, owners);
      await setTimeout(25);
      continue;
    }
    let delegatedOwner: string | undefined;
    try {
      return await operation(await canonicalLockPath(root, lock, lock + '/' + owner), pid => {
        delegatedOwner = owner.replace(/^owner-\d+-/, `owner-${pid}-`);
      });
    } finally {
      if (delegatedOwner) await removeOwner(root, lock, delegatedOwner);
      await removeOwner(root, lock, owner);
    }
  }
  throw new Error('只写一次的文件正在提交，请按原请求重试');
}
