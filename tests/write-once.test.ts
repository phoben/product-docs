import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const transaction = new URL('../src/core/knowledge/transaction.ts', import.meta.url);

test('旧 CLI 在新版发布前抢先写入时，旧结果不能被覆盖', async t => {
  const root = await mkdtemp(join(tmpdir(), '混合版本 写入测试-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const script = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { link, rename } = fs;
    const file = 'receipt.json';
    async function oldWriter(target) {
      if (!target.endsWith(file)) return;
      await fs.writeFile('legacy.tmp', '旧 CLI 的有效收据', { flag: 'wx' });
      await link('legacy.tmp', target);
    }
    fs.rename = async (source, target) => {
      await oldWriter(target);
      await rename(source, target);
    };
    fs.link = async (source, target) => {
      await oldWriter(target);
      await link(source, target);
    };
    syncBuiltinESMExports();
    const { writeOnce } = await import(${JSON.stringify(transaction.href)});
    console.log(JSON.stringify(await writeOnce(process.cwd(), file, '新版收据')));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(root, 'receipt.json'), 'utf8'), '旧 CLI 的有效收据');
  assert.equal(JSON.parse(result.stdout), false);
});

test('Windows 拒绝硬链接且旧 CLI 在系统移动前发布时，新版返回未提交', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), '混合版本 降级路径-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const script = `
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const { execFile } = cp;
    const { rename } = fs.promises;
    const file = 'receipt.json';
    function oldWriter(target) {
      fs.writeFileSync('legacy.tmp', '旧 CLI 的有效收据', { flag: 'wx' });
      fs.linkSync('legacy.tmp', target);
      fs.unlinkSync('legacy.tmp');
    }
    fs.promises.link = async () => { throw Object.assign(new Error('硬链接被拒绝'), { code: 'EPERM' }); };
    fs.promises.rename = async (source, target) => {
      if (target.endsWith(file)) oldWriter(target);
      await rename(source, target);
    };
    cp.execFile = (command, args, options, callback) => {
      const target = options?.env?.OW_ATOMIC_TARGET;
      if (target?.endsWith(file)) oldWriter(target);
      return execFile(command, args, options, callback);
    };
    syncBuiltinESMExports();
    const { writeOnce } = await import(${JSON.stringify(transaction.href)});
    console.log(JSON.stringify(await writeOnce(process.cwd(), file, '新版收据')));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(root, 'receipt.json'), 'utf8'), '旧 CLI 的有效收据');
  assert.equal(JSON.parse(result.stdout), false);
  assert.deepEqual(await readdir(root), ['receipt.json']);
});

test('Windows 系统移动提交后进程中断，旧 CLI 无法覆盖且新版重试保留收据', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), '系统移动中断-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const { execFile, spawnSync } = cp;
    fs.promises.link = async () => { throw Object.assign(new Error('硬链接被拒绝'), { code: 'EPERM' }); };
    cp.execFile = (command, args, options, callback) => {
      if (options?.env?.OW_ATOMIC_TARGET?.endsWith('receipt.json')) {
        const moved = spawnSync(command, args, options);
        assert.equal(moved.status, 0, String(moved.stderr));
        process.exit(86);
      }
      return execFile(command, args, options, callback);
    };
    syncBuiltinESMExports();
    const { writeOnce } = await import(${JSON.stringify(transaction.href)});
    await writeOnce(process.cwd(), 'receipt.json', '已提交的收据');
  `;
  const fault = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(fault.status, 86, fault.stderr);
  const target = join(root, 'receipt.json');
  const legacy = join(root, 'legacy.tmp');
  await writeFile(legacy, '旧 CLI 试图新增的收据');
  await assert.rejects(link(legacy, target), { code: 'EEXIST' });
  const { writeOnce } = await import('../src/core/knowledge/transaction.ts');
  assert.equal(await writeOnce(root, 'receipt.json', '重试内容'), false);
  assert.equal(await readFile(target, 'utf8'), '已提交的收据');
});

test('非 Windows 硬链接被拒时，停止发布并保持目录和原有收据', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), '禁止硬链接-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { link } = fs.promises;
    fs.promises.link = async () => {
      await fs.promises.writeFile('legacy.tmp', '旧结果');
      await link('legacy.tmp', 'receipt.json');
      await fs.promises.unlink('legacy.tmp');
      throw Object.assign(new Error('硬链接被拒绝'), { code: 'EPERM' });
    };
    syncBuiltinESMExports();
    const { writeOnce } = await import(${JSON.stringify(transaction.href)});
    await assert.rejects(writeOnce(process.cwd(), 'receipt.json', '新版收据'), { code: 'EPERM' });
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(root, 'receipt.json'), 'utf8'), '旧结果');
  assert.deepEqual(await readdir(root), ['receipt.json']);
});
