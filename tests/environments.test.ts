import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, access, readdir } from 'node:fs/promises';
import { join, resolve, parse } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { adoptExternalEnvironment, inspectEnvironment, prepareEnvironment, recoverEnvironment, repairEnvironment, rollbackEnvironment, uninstallEnvironment, fingerprintEnvironment, externalEnvironmentLocation, type PrepareEnvironmentOptions } from '../src/dependencies/environments.ts';

const execute = promisify(execFile);
const lockHash = (version: string) => version.repeat(64).slice(0, 64);
function plan(version: string): PrepareEnvironmentOptions {
  return {
    version, lock_hash: lockHash(version),
    build: async root => { await execute(process.execPath, ['-e', "require('node:fs').writeFileSync('tool.json',JSON.stringify({version:process.argv[1]}))", version], { cwd: root }); },
    probe: async root => {
      try { const installed = JSON.parse(await readFile(join(root, 'tool.json'), 'utf8')); return { status: 'ready', version: installed.version }; }
      catch { return { status: 'blocked', version: 'unknown' }; }
    },
  };
}

test('环境按最终目录创建，成功才切换指针，兼容版本复用且旧代可回退', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs 环境 '));
  try {
    assert.equal((await inspectEnvironment(root, 'site')).registered, false);
    await assert.rejects(access(join(root, '.product-docs')));
    const first = await prepareEnvironment(root, 'site', plan('1'));
    assert.equal(first.status, 'prepared');
    assert.equal((await inspectEnvironment(root, 'site', { probe: plan('1').probe })).status, 'ready');
    const reused = await prepareEnvironment(root, 'site', { ...plan('1'), build: async () => { throw new Error('复用不应执行安装'); } });
    assert.equal(reused.status, 'reused');
    assert.equal(reused.current?.project_root, first.current?.project_root);
    const second = await prepareEnvironment(root, 'site', plan('2'));
    assert.notEqual(second.current?.project_root, first.current?.project_root);
    assert.equal(JSON.parse(await readFile(join(first.current!.project_root, 'tool.json'), 'utf8')).version, '1');
    const rollback = await rollbackEnvironment(root, 'site', { probe: plan('1').probe });
    assert.equal(rollback.current?.generation, first.current?.generation);
    assert.equal(rollback.current?.version, '1');
    const stateText = await readFile(join(root, '.product-docs/dependencies/environments/site/current.json'), 'utf8');
    assert.ok(!stateText.includes(root.replaceAll('\\', '\\\\')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('准备期间人工改动指针会阻止切换，恢复也不会覆盖该修改', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-pointer-cas-'));
  try {
    const first = await prepareEnvironment(root, 'site', plan('1'));
    const pointer = join(root, '.product-docs/dependencies/environments/site/current.json');
    await assert.rejects(prepareEnvironment(root, 'site', { ...plan('2'), build: async directory => {
      await plan('2').build(directory);
      const state = JSON.parse(await readFile(pointer, 'utf8')); state.revision = 99;
      await writeFile(pointer, JSON.stringify(state));
    } }), /人工修改|其他写入者/);
    assert.equal(JSON.parse(await readFile(pointer, 'utf8')).revision, 99);
    assert.equal((await inspectEnvironment(root, 'site')).current?.generation, first.current?.generation);
    await assert.rejects(recoverEnvironment(root, 'site'), /用户修改/);
    assert.equal(JSON.parse(await readFile(pointer, 'utf8')).revision, 99);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('准备进程失败和实际版本不符都保留原来的可用环境', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-failure-'));
  try {
    const first = await prepareEnvironment(root, 'site', plan('1'));
    await assert.rejects(prepareEnvironment(root, 'site', { ...plan('2'), build: async directory => {
      await execute(process.execPath, ['-e', "require('node:fs').writeFileSync('partial.txt','未完成安装');process.exit(7)"], { cwd: directory });
    } }));
    assert.equal((await inspectEnvironment(root, 'site')).current?.generation, first.current?.generation);
    await assert.rejects(prepareEnvironment(root, 'site', { ...plan('2'), probe: plan('1').probe, build: plan('1').build }), /版本探测/);
    assert.equal((await inspectEnvironment(root, 'site', { probe: plan('1').probe })).status, 'ready');
    const removed = await uninstallEnvironment(root, 'site');
    assert.equal(removed.removed.length, 1);
    assert.equal(removed.retained.length, 2);
    assert.ok(removed.retained.every(item => item.reason.includes('未在当前或历史指针登记')));
    const missing = await inspectEnvironment(root, 'site');
    assert.equal(missing.registered, true);
    assert.equal(missing.current, null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('用户接管会停止覆盖，修复新建代而保留原稿，卸载保留接管目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-user-'));
  try {
    const original = await prepareEnvironment(root, 'site', plan('1'));
    await writeFile(join(original.current!.project_root, 'tool.json'), '{"version":"用户版本"}');
    assert.equal((await inspectEnvironment(root, 'site')).status, 'blocked');
    await assert.rejects(prepareEnvironment(root, 'site', plan('2')), /用户修改/);
    const repaired = await repairEnvironment(root, 'site', plan('1'));
    assert.equal(repaired.status, 'repaired');
    assert.notEqual(repaired.current?.generation, original.current?.generation);
    assert.equal(JSON.parse(await readFile(join(original.current!.project_root, 'tool.json'), 'utf8')).version, '用户版本');
    await assert.rejects(rollbackEnvironment(root, 'site', { probe: plan('1').probe }), /用户修改/);
    const removed = await uninstallEnvironment(root, 'site');
    assert.ok(removed.retained.some(item => item.generation === original.current?.generation));
    assert.ok(removed.removed.includes(repaired.current!.generation));
    await access(join(original.current!.project_root, 'tool.json'));
    await assert.rejects(access(repaired.current!.project_root));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('兼容外部环境只读引用，不伪造完整性或在升级卸载时删除它', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-external-'));
  try {
    const legacy = join(root, 'legacy'); await mkdir(legacy); await plan('1').build(legacy);
    const external = await adoptExternalEnvironment(root, 'site', { root: legacy, version: '1', probe: plan('1').probe });
    assert.equal(external.current?.ownership, 'external');
    assert.equal(external.current?.fingerprint, null);
    assert.equal((await inspectEnvironment(root, 'site', { probe: plan('1').probe })).integrity, 'unknown');
    const reused = await prepareEnvironment(root, 'site', { ...plan('1'), build: async () => { throw new Error('不应修改兼容外部环境'); } });
    assert.equal(reused.status, 'reused_external');
    await prepareEnvironment(root, 'site', plan('2'));
    const rollback = await rollbackEnvironment(root, 'site', { probe: plan('1').probe });
    assert.equal(rollback.current?.ownership, 'external');
    const removed = await uninstallEnvironment(root, 'site');
    assert.ok(removed.retained_external.includes('legacy'));
    assert.equal(JSON.parse(await readFile(join(legacy, 'tool.json'), 'utf8')).version, '1');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('内部借用链接只校验链接本身，删除环境不会跟随并删除借用目标', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-link-'));
  try {
    const external = join(root, 'borrowed'); await mkdir(external); await writeFile(join(external, 'python'), '借用的运行时');
    const prepared = await prepareEnvironment(root, 'site', { ...plan('1'), build: async directory => {
      await plan('1').build(directory);
      await symlink(external, join(directory, 'python-link'), process.platform === 'win32' ? 'junction' : 'dir');
    } });
    await writeFile(join(external, 'python'), '外部更新');
    assert.equal((await inspectEnvironment(root, 'site')).status, 'installed');
    await uninstallEnvironment(root, 'site');
    assert.equal(await readFile(join(external, 'python'), 'utf8'), '外部更新');
    await assert.rejects(access(prepared.current!.project_root));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('明确派生缓存不算接管，prepared元数据及其他jobs目录仍受指纹保护', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-cache-'));
  try {
    const current = await prepareEnvironment(root, 'remotion', { ...plan('1'), build: async directory => {
      await plan('1').build(directory);
      await mkdir(join(directory, '.product-docs/tools/remotion'), { recursive: true });
      await writeFile(join(directory, '.product-docs/tools/remotion/prepared.json'), '{"version":"1"}');
    } });
    const directory = current.current!.project_root;
    await mkdir(join(directory, '.product-docs/tools/remotion/jobs/task'), { recursive: true });
    await writeFile(join(directory, '.product-docs/tools/remotion/jobs/task/output.mp4'), '运行成品');
    assert.equal((await inspectEnvironment(root, 'remotion')).status, 'installed');
    await writeFile(join(directory, '.product-docs/tools/remotion/prepared.json'), '{"version":"用户修改"}');
    assert.equal((await inspectEnvironment(root, 'remotion')).status, 'blocked');
    await writeFile(join(directory, '.product-docs/tools/remotion/prepared.json'), '{"version":"1"}');
    await mkdir(join(directory, 'jobs')); await writeFile(join(directory, 'jobs/user.txt'), '用户文件');
    assert.equal((await inspectEnvironment(root, 'remotion')).status, 'blocked');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('准备进程异常退出后显式恢复指针，不抢活锁或删除未确认候选', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-crash-'));
  try {
    const first = await prepareEnvironment(root, 'site', plan('1'));
    const module = pathToFileURL(resolve('src/dependencies/environments.ts')).href;
    const script = `import {prepareEnvironment} from ${JSON.stringify(module)}; await prepareEnvironment(${JSON.stringify(root)},'site',{version:'2',lock_hash:'${'2'.repeat(64)}',build:async root=>{process.exit(23)},probe:async()=>({status:'ready',version:'2'})});`;
    await assert.rejects(execute(process.execPath, ['--input-type=module', '-e', script]), error => (error as { code: number }).code === 23);
    assert.equal((await inspectEnvironment(root, 'site')).current?.generation, first.current?.generation);
    assert.equal((await recoverEnvironment(root, 'site')).status, 'recovered');
    const second = await prepareEnvironment(root, 'site', plan('2'));
    const removed = await uninstallEnvironment(root, 'site');
    assert.ok(removed.removed.includes(second.current!.generation));
    assert.equal(removed.retained.length, 1);
    assert.match(removed.retained[0].reason, /归属/);
    const capability = join(root, '.product-docs/dependencies/environments/site');
    await writeFile(join(capability, 'write.lock'), JSON.stringify({ pid: process.pid }));
    await assert.rejects(recoverEnvironment(root, 'site'), /仍在运行/);
    await access(join(capability, 'write.lock'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('环境祖先或指针被替换为链接时停止，不写外部目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-outside-'));
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-env-borrowed-'));
  try {
    await symlink(outside, join(root, '.product-docs'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(prepareEnvironment(root, 'site', plan('1')), /符号链接/);
    assert.deepEqual(await readdir(outside), []);
    await rm(join(root, '.product-docs'));
    await prepareEnvironment(root, 'site', plan('1'));
    const pointer = join(root, '.product-docs/dependencies/environments/site/current.json');
    await rm(pointer); await writeFile(join(outside, 'pointer.json'), '{}');
    await symlink(join(outside, 'pointer.json'), pointer, 'file');
    await assert.rejects(inspectEnvironment(root, 'site'), /符号链接/);
    assert.equal(await readFile(join(outside, 'pointer.json'), 'utf8'), '{}');
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('篡改目录标记为外部归属不能绕过卸载保护', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-marker-external-'));
  try {
    const prepared = await prepareEnvironment(root, 'site', plan('1'));
    const markerPath = join(prepared.current!.project_root, '.pdocs-environment.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    marker.reference.ownership = 'external';
    await writeFile(markerPath, JSON.stringify(marker));
    const removed = await uninstallEnvironment(root, 'site');
    assert.deepEqual(removed.removed, []);
    assert.equal(removed.retained[0].generation, prepared.current!.generation);
    assert.equal(JSON.parse(await readFile(join(prepared.current!.project_root, 'tool.json'), 'utf8')).version, '1');
    assert.equal(JSON.parse(await readFile(markerPath, 'utf8')).reference.ownership, 'external');
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function forgeUnregisteredGeneration(root: string, template: Awaited<ReturnType<typeof prepareEnvironment>>['current']) {
  const generation = `gen_${randomUUID()}`;
  const path = `.product-docs/dependencies/environments/site/${generation}`;
  const directory = join(root, path);
  await mkdir(directory);
  await writeFile(join(directory, 'user.txt'), '用户目录，未授权由工具卸载');
  const { project_root: _location, ...original } = template!;
  const reference = { ...original, generation, path, fingerprint: await fingerprintEnvironment(directory, 'site') };
  await writeFile(join(directory, '.pdocs-environment.json'), JSON.stringify({ schema_version: '1.0', capability: 'site', generation, status: 'ready', reference }));
  return { directory, reference };
}

test('目录标记引用另一个未登记代际时不会取得该目录的删除权', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-marker-reference-'));
  try {
    const prepared = await prepareEnvironment(root, 'site', plan('1'));
    const fake = await forgeUnregisteredGeneration(root, prepared.current);
    const markerPath = join(prepared.current!.project_root, '.pdocs-environment.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8')); marker.reference = fake.reference;
    await writeFile(markerPath, JSON.stringify(marker));
    const removed = await uninstallEnvironment(root, 'site');
    assert.deepEqual(removed.removed, []);
    assert.equal(removed.retained.length, 2);
    assert.equal(await readFile(join(fake.directory, 'user.txt'), 'utf8'), '用户目录，未授权由工具卸载');
    assert.equal(JSON.parse(await readFile(join(prepared.current!.project_root, 'tool.json'), 'utf8')).version, '1');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('伪造完整自有标记仍不能删除未在当前或历史指针登记的目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-marker-forged-'));
  try {
    const prepared = await prepareEnvironment(root, 'site', plan('1'));
    const fake = await forgeUnregisteredGeneration(root, prepared.current);
    const removed = await uninstallEnvironment(root, 'site');
    assert.deepEqual(removed.removed, [prepared.current!.generation]);
    assert.equal(removed.retained.length, 1);
    assert.equal(removed.retained[0].generation, fake.reference.generation);
    assert.equal(await readFile(join(fake.directory, 'user.txt'), 'utf8'), '用户目录，未授权由工具卸载');
    await assert.rejects(access(prepared.current!.project_root));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Windows跨盘外部位置明确存为本机绝对引用，同盘继续使用相对位置', () => {
  assert.deepEqual(externalEnvironmentLocation('D:\\project', 'E:\\shared\\python', 'win32'), { path: 'E:\\shared\\python', location: { kind: 'absolute', path: 'E:\\shared\\python' } });
  assert.deepEqual(externalEnvironmentLocation('D:\\project', 'D:\\project\\legacy', 'win32'), { path: 'legacy' });
});

test('真实不同盘符外部环境可复用、回退且卸载不删除它', { skip: process.platform !== 'win32' }, async context => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-cross-volume-'));
  const alternate = resolve('.product-docs/cross-volume-environment-tests');
  let external: string | undefined;
  try {
    if (parse(root).root.toLowerCase() === parse(alternate).root.toLowerCase()) { context.skip('当前工作区和系统临时目录位于同一盘符'); return; }
    await mkdir(alternate, { recursive: true }); external = await mkdtemp(join(alternate, 'external-'));
    await plan('1').build(external);
    const borrowed = await adoptExternalEnvironment(root, 'site', { root: external, version: '1', probe: plan('1').probe });
    assert.equal(borrowed.current?.location?.kind, 'absolute');
    assert.equal((await inspectEnvironment(root, 'site', { probe: plan('1').probe })).status, 'ready');
    await prepareEnvironment(root, 'site', plan('2'));
    assert.equal((await rollbackEnvironment(root, 'site', { probe: plan('1').probe })).current?.ownership, 'external');
    await uninstallEnvironment(root, 'site');
    assert.equal(JSON.parse(await readFile(join(external, 'tool.json'), 'utf8')).version, '1');
  } finally { await rm(root, { recursive: true, force: true }); if (external) await rm(external, { recursive: true, force: true }); }
});

async function removableEnvironment(root: string) {
  return prepareEnvironment(root, 'site', { ...plan('1'), build: async directory => {
    await plan('1').build(directory);
    await Promise.all(Array.from({ length: 64 }, (_value, index) => writeFile(join(directory, `a-${String(index).padStart(3, '0')}.txt`), `原始文件${index}`)));
  } });
}
async function interruptRemoval(root: string, generationRoot: string, phase: 'detached' | 'partial') {
  const module = pathToFileURL(resolve('src/dependencies/environments.ts')).href;
  const capability = join(root, '.product-docs/dependencies/environments/site');
  const script = `import {uninstallEnvironment} from ${JSON.stringify(module)};
import {watch,readFileSync,existsSync,realpathSync} from 'node:fs';
const root=${JSON.stringify(root)},directory=${JSON.stringify(generationRoot)},capability=${JSON.stringify(capability)},phase=${JSON.stringify(phase)};
const watcher=watch(realpathSync.native(phase==='partial'?directory:capability),{recursive:phase==='partial'},()=>{
  if(phase==='partial'&&!existsSync(directory+'/a-000.txt'))process.exit(45);
  if(phase==='detached')try{const state=JSON.parse(readFileSync(capability+'/current.json','utf8'));if(state.current===null&&state.pending_removal?.length&&!existsSync(capability+'/transaction.json')&&existsSync(directory+'/a-000.txt'))process.exit(44);}catch{}
});
await uninstallEnvironment(root,'site');watcher.close();process.exit(99);`;
  await assert.rejects(execute(process.execPath, ['--input-type=module', '-e', script]), error => (error as { code: number }).code === (phase === 'partial' ? 45 : 44));
}

test('断开环境指针后进程退出，已登记清理队列仍可恢复完成', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-detach-crash-'));
  try {
    const prepared = await removableEnvironment(root);
    await interruptRemoval(root, prepared.current!.project_root, 'detached');
    const interrupted = await inspectEnvironment(root, 'site');
    assert.equal(interrupted.current, null); assert.equal(interrupted.cleanup_pending, true);
    assert.equal(interrupted.transaction_pending, false);
    await access(join(prepared.current!.project_root, 'a-000.txt'));
    const recovered = await recoverEnvironment(root, 'site');
    assert.equal(recovered.status, 'completed');
    assert.deepEqual(recovered.removed, [prepared.current!.generation]);
    assert.equal((await inspectEnvironment(root, 'site')).cleanup_pending, false);
    await assert.rejects(access(prepared.current!.project_root));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('删到部分文件后硬退出，不依赖已删标记也能按原始清单继续卸载', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-partial-crash-'));
  try {
    const prepared = await removableEnvironment(root), directory = prepared.current!.project_root;
    await interruptRemoval(root, directory, 'partial');
    await assert.rejects(access(join(directory, 'a-000.txt')));
    assert.ok((await readdir(directory)).some(file => file.startsWith('a-')));
    const recovered = await recoverEnvironment(root, 'site');
    assert.equal(recovered.status, 'completed');
    assert.deepEqual(recovered.removed, [prepared.current!.generation]);
    await assert.rejects(access(directory));
    assert.equal((await inspectEnvironment(root, 'site')).pending_removal.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('部分清理后新增或改动用户文件会停止续删，旧清理队列不阻塞新的可用代', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-cleanup-takeover-'));
  try {
    const prepared = await removableEnvironment(root), directory = prepared.current!.project_root;
    await interruptRemoval(root, directory, 'partial');
    await writeFile(join(directory, 'user-note.txt'), '用户新增资料');
    const added = await recoverEnvironment(root, 'site');
    assert.equal(added.status, 'blocked'); assert.match(added.retained[0].reason, /新增或被修改/);
    assert.equal(await readFile(join(directory, 'user-note.txt'), 'utf8'), '用户新增资料');
    await rm(join(directory, 'user-note.txt'));
    const remaining = (await readdir(directory)).find(file => file.startsWith('a-'))!;
    await writeFile(join(directory, remaining), '用户修改的原文件');
    const changed = await uninstallEnvironment(root, 'site');
    assert.equal(changed.status, 'blocked'); assert.match(changed.retained[0].reason, /新增或被修改/);
    assert.equal(await readFile(join(directory, remaining), 'utf8'), '用户修改的原文件');
    const fresh = await prepareEnvironment(root, 'site', plan('2'));
    assert.equal(fresh.current?.version, '2');
    const available = await inspectEnvironment(root, 'site', { probe: plan('2').probe });
    assert.equal(available.status, 'ready'); assert.equal(available.cleanup_pending, true); assert.equal(available.transaction_pending, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('未知拥有者的空写锁不会被自动抢占，并有明确核实提示', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-empty-lock-'));
  try {
    await prepareEnvironment(root, 'site', plan('1'));
    const lock = join(root, '.product-docs/dependencies/environments/site/write.lock');
    await writeFile(lock, '');
    await assert.rejects(recoverEnvironment(root, 'site'), /没有拥有者记录.*手工核实/);
    assert.equal(await readFile(lock, 'utf8'), '');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('待清理旧代改为外部只读引用后，连续恢复与卸载都不会重新取得删除权', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-cleanup-external-optout-'));
  try {
    const prepared = await removableEnvironment(root), directory = prepared.current!.project_root;
    await interruptRemoval(root, directory, 'partial');
    await writeFile(join(directory, 'keep-user-note.txt'), '用户已接管待清理目录');
    assert.equal((await recoverEnvironment(root, 'site')).status, 'blocked');
    const borrowed = await adoptExternalEnvironment(root, 'site', { root: directory, version: '1', probe: plan('1').probe });
    assert.equal(borrowed.current?.ownership, 'external');
    const recovered = await recoverEnvironment(root, 'site');
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.current?.ownership, 'external');
    assert.equal(recovered.pending_removal.length, 0);
    assert.ok(recovered.retained.some(item => item.generation === prepared.current!.generation));
    assert.equal((await recoverEnvironment(root, 'site')).status, 'completed');
    const first = await uninstallEnvironment(root, 'site');
    assert.deepEqual(first.removed, []);
    assert.equal((await uninstallEnvironment(root, 'site')).removed.length, 0);
    assert.equal((await recoverEnvironment(root, 'site')).removed.length, 0);
    assert.equal(JSON.parse(await readFile(join(directory, 'tool.json'), 'utf8')).version, '1');
    assert.equal(await readFile(join(directory, 'keep-user-note.txt'), 'utf8'), '用户已接管待清理目录');
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('同版本外部环境缺少新组合条件时另建隔离代，诊断保留实际探测原因', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-external-upgrade-'));
  const external = await mkdtemp(join(tmpdir(), 'pdocs-env-borrowed-'));
  try {
    await plan('1').build(external);
    await adoptExternalEnvironment(root, 'site', {root:external,version:'1',probe:plan('1').probe});
    const next = {...plan('1'), lock_hash:'a'.repeat(64),
      build: async (directory: string) => {await plan('1').build(directory);await writeFile(join(directory,'extra.json'),'组合依赖');},
      probe: async (directory: string) => {
        try {await access(join(directory,'extra.json'));return {status:'ready' as const,version:'1'};}
        catch {return {status:'blocked' as const,version:'1',details:{missing:['extra.json']}};}
      }};
    const blocked = await inspectEnvironment(root,'site',{probe:next.probe});
    assert.equal(blocked.status,'blocked');
    assert.deepEqual('probe_result' in blocked ? blocked.probe_result?.details : undefined,{missing:['extra.json']});
    const upgraded = await prepareEnvironment(root,'site',next);
    assert.equal(upgraded.current?.ownership,'managed');
    await assert.rejects(access(join(external,'extra.json')));
    assert.equal(JSON.parse(await readFile(join(external,'tool.json'),'utf8')).version,'1');
  } finally {await rm(root,{recursive:true,force:true});await rm(external,{recursive:true,force:true});}
});


test('探测回调未返回结果不能被当成已就绪', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-env-probe-empty-'));
  try {
    await prepareEnvironment(root,'site',plan('1'));
    const result=await inspectEnvironment(root,'site',{probe:async()=>undefined as never});
    assert.equal(result.status,'blocked');
  } finally {await rm(root,{recursive:true,force:true});}
});
