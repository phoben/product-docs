import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const lockModule = new URL('../src/core/knowledge/write-once-lock.ts', import.meta.url);

async function withTemp(t: { after: (fn: () => Promise<void>) => void }, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

function runLockScript(root: string, script: string, timeout?: number) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: root, encoding: 'utf8', timeout,
  });
}

test('Windows 释放间隙的瞬时 EPERM 可以收敛并重新取得空锁', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await withTemp(t, '写锁释放间隙-');
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const { realpath } = fs;
    let tripped = false;
    fs.realpath = async path => {
      if (!tripped && String(path).endsWith('receipt.json.write-lock')) {
        tripped = true;
        throw Object.assign(new Error('releasing'), { code: 'EPERM' });
      }
      return realpath(path);
    };
    syncBuiltinESMExports();
    await fs.mkdir('receipt.json.write-lock');
    await fs.mkdir('claim');
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    const result = await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
    console.log(JSON.stringify({ result, tripped, leftover: await fs.readdir('.') }));
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.result, 'acquired');
  assert.equal(output.tripped, true);
  assert.equal(output.leftover.includes('receipt.json.write-lock'), false);
});

test('Windows 释放间隙的瞬时 realpath EBADF 可以收敛并重新取得空锁', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await withTemp(t, '写锁EBADF间隙-');
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { realpath } = fs;
    let tripped = false;
    fs.realpath = async path => {
      if (!tripped && String(path).endsWith('receipt.json.write-lock')) {
        tripped = true;
        throw Object.assign(new Error("EBADF: bad file descriptor, realpath '" + path + "'"), {
          code: 'EBADF', syscall: 'realpath', path: String(path),
        });
      }
      return realpath(path);
    };
    syncBuiltinESMExports();
    await fs.mkdir('receipt.json.write-lock');
    await fs.mkdir('claim');
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    const result = await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
    console.log(JSON.stringify({ result, tripped, leftover: await fs.readdir('.') }));
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.result, 'acquired');
  assert.equal(output.tripped, true);
  assert.equal(output.leftover.includes('receipt.json.write-lock'), false);
});

test('Windows 目标锁路径上持续 realpath EBADF 时停止覆盖', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await withTemp(t, '写锁EBADF持续-');
  await mkdir(join(root, 'receipt.json.write-lock'));
  await mkdir(join(root, 'claim'));
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { realpath } = fs;
    fs.realpath = async path => {
      if (String(path).endsWith('receipt.json.write-lock')) {
        throw Object.assign(new Error("EBADF: bad file descriptor, realpath '" + path + "'"), {
          code: 'EBADF', syscall: 'realpath', path: String(path),
        });
      }
      return realpath(path);
    };
    syncBuiltinESMExports();
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
      console.log(JSON.stringify({ status: 'acquired' }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', code: error.code, syscall: error.syscall, message: error.message }));
    }
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.equal(output.code, 'EBADF');
  assert.equal(output.syscall, 'realpath');
  assert.deepEqual(await readdir(join(root, 'receipt.json.write-lock')), []);
});

test('无关路径的 realpath EBADF 仍立即停止', async t => {
  const root = await withTemp(t, '写锁EBADF无关路径-');
  await mkdir(join(root, 'receipt.json.write-lock'));
  await mkdir(join(root, 'claim'));
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { resolve } from 'node:path';
    const { realpath } = fs;
    let tripped = false;
    fs.realpath = async path => {
      if (!tripped && resolve(String(path)) === resolve(process.cwd())) {
        tripped = true;
        throw Object.assign(new Error("EBADF: bad file descriptor, realpath '" + path + "'"), {
          code: 'EBADF', syscall: 'realpath', path: String(path),
        });
      }
      return realpath(path);
    };
    syncBuiltinESMExports();
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
      console.log(JSON.stringify({ status: 'acquired', tripped }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', tripped, code: error.code, syscall: error.syscall, message: error.message }));
    }
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.equal(output.tripped, true);
  assert.equal(output.code, 'EBADF');
  assert.deepEqual(await readdir(join(root, 'receipt.json.write-lock')), []);
});

test('Windows 目标锁路径上的非 realpath EBADF 仍停止', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await withTemp(t, '写锁EBADF非realpath-');
  await mkdir(join(root, 'receipt.json.write-lock'));
  await mkdir(join(root, 'claim'));
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { lstat } = fs;
    let tripped = false;
    fs.lstat = async path => {
      if (!tripped && String(path).endsWith('receipt.json.write-lock')) {
        tripped = true;
        throw Object.assign(new Error("EBADF: bad file descriptor, lstat '" + path + "'"), {
          code: 'EBADF', syscall: 'lstat', path: String(path),
        });
      }
      return lstat(path);
    };
    syncBuiltinESMExports();
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
      console.log(JSON.stringify({ status: 'acquired', tripped }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', tripped, code: error.code, syscall: error.syscall }));
    }
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.equal(output.tripped, true);
  assert.equal(output.code, 'EBADF');
  assert.equal(output.syscall, 'lstat');
  assert.deepEqual(await readdir(join(root, 'receipt.json.write-lock')), []);
});

test('非 Windows 遇到目标锁路径 realpath EBADF 时停止', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await withTemp(t, '写锁EBADF非Windows-');
  await mkdir(join(root, 'receipt.json.write-lock'));
  await mkdir(join(root, 'claim'));
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { realpath } = fs;
    let tripped = false;
    fs.realpath = async path => {
      if (!tripped && String(path).endsWith('receipt.json.write-lock')) {
        tripped = true;
        throw Object.assign(new Error("EBADF: bad file descriptor, realpath '" + path + "'"), {
          code: 'EBADF', syscall: 'realpath', path: String(path),
        });
      }
      return realpath(path);
    };
    syncBuiltinESMExports();
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
      console.log(JSON.stringify({ status: 'acquired', tripped }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', tripped, code: error.code, syscall: error.syscall }));
    }
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.equal(output.tripped, true);
  assert.equal(output.code, 'EBADF');
});

test('锁路径越出项目时停止覆盖', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await withTemp(t, '写锁越界-');
  const outside = await mkdtemp(join(tmpdir(), '写锁项目外-'));
  t.after(() => rm(outside, { force: true, recursive: true }));
  await symlink(outside, join(root, 'receipt.json.write-lock'), 'junction');
  await mkdir(join(root, 'claim'));
  const script = `
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
      console.log(JSON.stringify({ status: 'acquired' }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', message: error.message }));
    }
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.match(output.message, /符号链接|项目内/);
});

test('锁归属未知时停止覆盖', async t => {
  const root = await withTemp(t, '写锁未知归属-');
  await mkdir(join(root, 'receipt.json.write-lock'));
  await writeFile(join(root, 'receipt.json.write-lock', 'not-an-owner'), '');
  await mkdir(join(root, 'claim'));
  const script = `
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
      console.log(JSON.stringify({ status: 'acquired' }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', message: error.message }));
    }
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.match(output.message, /归属未知/);
  assert.deepEqual(await readdir(join(root, 'receipt.json.write-lock')), ['not-an-owner']);
});

test('Windows 释放归属文件时的瞬时 unlink EPERM 可以收敛', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await withTemp(t, '写锁归属unlink间隙-');
  await mkdir(join(root, 'claim'));
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { unlink } = fs;
    let tripped = false;
    fs.unlink = async path => {
      if (!tripped && String(path).includes('receipt.json.write-lock') && String(path).includes('owner-')) {
        tripped = true;
        throw Object.assign(new Error("EPERM: operation not permitted, unlink '" + path + "'"), {
          code: 'EPERM', syscall: 'unlink', path: String(path),
        });
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    const result = await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'released');
    console.log(JSON.stringify({ result, tripped, leftover: await fs.readdir('.') }));
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.result, 'released');
  assert.equal(output.tripped, true);
  assert.equal(output.leftover.includes('receipt.json.write-lock'), false);
});

test('Windows 释放归属文件时持续 unlink EPERM 仍停止', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await withTemp(t, '写锁归属unlink持续-');
  await mkdir(join(root, 'claim'));
  const owner = 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { unlink } = fs;
    fs.unlink = async path => {
      if (String(path).includes('receipt.json.write-lock') && String(path).includes('owner-')) {
        throw Object.assign(new Error("EPERM: operation not permitted, unlink '" + path + "'"), {
          code: 'EPERM', syscall: 'unlink', path: String(path),
        });
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', ${JSON.stringify(owner)}, async () => 'released');
      console.log(JSON.stringify({ status: 'released' }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', code: error.code, syscall: error.syscall, message: error.message }));
    }
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.equal(output.code, 'EPERM');
  assert.equal(output.syscall, 'unlink');
  assert.deepEqual(await readdir(join(root, 'receipt.json.write-lock')), [owner]);
});

test('非 Windows 遇到归属文件 unlink EPERM 时立即停止', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await withTemp(t, '写锁归属unlink非Windows-');
  await mkdir(join(root, 'claim'));
  const owner = 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { unlink } = fs;
    let tripped = false;
    fs.unlink = async path => {
      if (!tripped && String(path).includes('receipt.json.write-lock') && String(path).includes('owner-')) {
        tripped = true;
        throw Object.assign(new Error("EPERM: operation not permitted, unlink '" + path + "'"), {
          code: 'EPERM', syscall: 'unlink', path: String(path),
        });
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', ${JSON.stringify(owner)}, async () => 'released');
      console.log(JSON.stringify({ status: 'released', tripped }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', tripped, code: error.code, syscall: error.syscall }));
    }
  `;
  const ran = runLockScript(root, script);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.equal(output.tripped, true);
  assert.equal(output.code, 'EPERM');
});

test('存活进程持锁时不抢占', async t => {
  const root = await withTemp(t, '写锁存活持有-');
  const owner = 'owner-' + process.pid + '-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await mkdir(join(root, 'receipt.json.write-lock'));
  await writeFile(join(root, 'receipt.json.write-lock', owner), '');
  await mkdir(join(root, 'claim'));
  const script = `
    const { withWriteOnceLock } = await import(${JSON.stringify(lockModule.href)});
    try {
      await withWriteOnceLock(process.cwd(), 'receipt.json', 'claim', 'owner-' + process.pid + '-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', async () => 'acquired');
      console.log(JSON.stringify({ status: 'acquired' }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', message: error.message }));
    }
  `;
  const ran = runLockScript(root, script, 15000);
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.match(output.message, /正在提交/);
  assert.deepEqual(await readdir(join(root, 'receipt.json.write-lock')), [owner]);
});
