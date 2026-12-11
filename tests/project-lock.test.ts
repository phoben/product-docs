import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { assertRuntimePin, dependencyHash, parseProjectDependencyLock, readProjectDependencyLock, withProjectDependencyLock } from '../src/dependencies/project-lock.ts';
import { initialize, uninstall, doctor } from '../src/core/install.ts';
import { manageRuntimeCapability } from '../src/dependencies/runtime.ts';

test('共享锁保留完整性与版本组合，拒绝损坏和未核对的下载来源', async () => {
  const site = await readFile('third-party/locks/site.txt', 'utf8');
  const video = await readFile('third-party/locks/remotion-package-lock.json', 'utf8');
  const pin = { version: '1.6.1', source: 'https://pypi.org/simple', lock_text: site, sha256: dependencyHash(site) };
  assertRuntimePin('site', pin);
  assert.throws(() => assertRuntimePin('site', { ...pin, lock_text: site + '\n' }), /完整性/);
  assert.throws(() => assertRuntimePin('site', { ...pin, lock_text: site + '\n--index-url https://example.com', sha256: dependencyHash(site + '\n--index-url https://example.com') }), /指令/);
  const remotion = { version: '4.0.549', source: 'https://registry.npmjs.org', lock_text: video, sha256: dependencyHash(video), official_skill_commit: '95b307d6c8b2de01548b5c8f8a1e396c18c83bbd' };
  assertRuntimePin('remotion', remotion);
  const changed = video.replaceAll('https://registry.npmmirror.com/', 'https://example.com/').replaceAll('https://registry.npmjs.org/', 'https://example.com/');
  assert.throws(() => assertRuntimePin('remotion', { ...remotion, lock_text: changed, sha256: dependencyHash(changed) }), /来源/);
  assert.throws(() => parseProjectDependencyLock('{"schema_version":"2.0"}'), /格式/);
});

test('已准备项目共享锁可被两宿主重复初始化和升级保留，卸载不删除共享数据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs shared hosts '));
  try {
    await initialize(root, { host: 'codex' });
    const contents = JSON.stringify({ schema_version: '1.0', capabilities: ['site'], dependencies: [], 团队说明: '固定版本组合，保留该说明' }, null, 2) + '\n';
    await writeFile(join(root, 'product-docs.lock.json'), contents);
    await initialize(root, { host: 'claude' });
    await initialize(root, { host: 'codex' });
    assert.equal((await doctor(root)).status, 'completed');
    assert.equal(await readFile(join(root, 'product-docs.lock.json'), 'utf8'), contents);
    await uninstall(root);
    assert.equal(await readFile(join(root, 'product-docs.lock.json'), 'utf8'), contents);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('项目安装与依赖能力共享写锁，未知锁不抢占，显式恢复保留人工锁修改', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs shared recover '));
  try {
    await initialize(root);
    await withProjectDependencyLock(root, async () => {
      await assert.rejects(initialize(root, { host: 'claude' }), /写入|写锁/);
      await assert.rejects(manageRuntimeCapability(root, 'site', 'uninstall'), /写入|写锁/);
    });
    const local = join(root, '.product-docs/dependencies');
    await writeFile(join(local, 'project-write.lock'), '');
    await assert.rejects(manageRuntimeCapability(root, 'site', 'recover'), /归属未知/);
    await rm(join(local, 'project-write.lock'));
    const before = (await readProjectDependencyLock(root)).raw;
    await writeFile(join(local, 'runtime-journal.json'), JSON.stringify({ schema_version: '1.0', capability: 'site', before_lock: before, before_pointer: null }));
    const edited = JSON.stringify({ schema_version: '1.0', capabilities: [], dependencies: [], 人工说明: '保留' });
    await writeFile(join(root, 'product-docs.lock.json'), edited);
    await assert.rejects(manageRuntimeCapability(root, 'site', 'recover'), /人工修改/);
    assert.equal(await readFile(join(root, 'product-docs.lock.json'), 'utf8'), edited);
    assert.ok(await readFile(join(local, 'runtime-journal.json'), 'utf8'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('进程硬退出后只能显式恢复共享事务，链接路径不向外写入', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs shared crash '));
  const outside = await mkdtemp(join(tmpdir(), 'pdocs shared outside '));
  try {
    await initialize(root);
    const base = (await readProjectDependencyLock(root)).raw;
const script = `import {withProjectDependencyLock,writeDependencyFile} from ${JSON.stringify(new URL('../src/dependencies/project-lock.ts', import.meta.url).href)};
await withProjectDependencyLock(${JSON.stringify(root)},async()=>{await writeDependencyFile(${JSON.stringify(root)},'.product-docs/dependencies/runtime-journal.json',${JSON.stringify(JSON.stringify({ schema_version: '1.0', capability: 'site', before_lock: base, before_pointer: null }))},null);process.exit(29)});`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: resolve('.'), encoding: 'utf8' });
    assert.equal(child.status, 29, child.stderr);
    await assert.rejects(initialize(root), /写锁/);
    await manageRuntimeCapability(root, 'site', 'recover');
    assert.equal((await readProjectDependencyLock(root)).raw, base);
    await initialize(root, { host: 'claude' });
    await rm(join(root, 'product-docs.lock.json'));
    await writeFile(join(outside, 'lock.json'), base!);
    await symlink(join(outside, 'lock.json'), join(root, 'product-docs.lock.json'));
    await assert.rejects(manageRuntimeCapability(root, 'site', 'uninstall'), /符号链接/);
    assert.equal(await readFile(join(outside, 'lock.json'), 'utf8'), base);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('恢复互斥阻止第二个恢复者和普通安装进入同一清理窗口', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs shared mutex '));
  try {
    await initialize(root);
    await withProjectDependencyLock(root, async () => {
      await assert.rejects(manageRuntimeCapability(root, 'site', 'recover'), /恢复锁/);
      await assert.rejects(initialize(root), /正在恢复/);
    }, true);
    const results = await Promise.allSettled([manageRuntimeCapability(root, 'site', 'recover'), manageRuntimeCapability(root, 'site', 'recover')]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected').length, 1);
    await initialize(root);
  } finally { await rm(root, { recursive: true, force: true }); }
});
