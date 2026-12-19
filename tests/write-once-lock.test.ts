import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const lockModule = new URL('../src/core/knowledge/write-once-lock.ts', import.meta.url);

async function withTemp(t: { after: (fn: () => Promise<void>) => void }, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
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
  const ran = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.result, 'acquired');
  assert.equal(output.tripped, true);
  assert.equal(output.leftover.includes('receipt.json.write-lock'), false);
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
  const ran = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.match(output.message, /归属未知/);
  assert.deepEqual(await readdir(join(root, 'receipt.json.write-lock')), ['not-an-owner']);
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
  const ran = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.match(output.message, /正在提交/);
  assert.deepEqual(await readdir(join(root, 'receipt.json.write-lock')), [owner]);
});
