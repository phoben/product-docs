import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, access, rm, cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareRuntimeCapability, manageRuntimeCapability, activeRuntimeProject } from '../src/dependencies/runtime.ts';
import { buildSite } from '../src/adapters/renderers/site.ts';
import { initialize, uninstall, doctor } from '../src/core/install.ts';

test('固定的本地运行环境失效时自动换回校验通过的同锁代际并完成原网页构建', {
  skip: process.env.RUN_RUNTIME_LIFECYCLE_TEST !== '1' ? '设置 RUN_RUNTIME_LIFECYCLE_TEST=1 后执行真实 uv/MkDocs 准备' : false,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs recovery real '));
  try {
    const first = await prepareRuntimeCapability(root, 'site');
    const second = await manageRuntimeCapability(root, 'site', 'repair');
    const sharedPath = join(root, 'product-docs.lock.json');
    const shared = await readFile(sharedPath, 'utf8');
    const note = join(second.current!.project_root, 'local-change.txt');
    await writeFile(note, '用户保留的内容');
    const driftedLock = join(second.current!.project_root, '.product-docs/tools/site-requirements.txt');
    const drifted = (await readFile(driftedLock, 'utf8')).replace('mkdocs==1.6.1', 'mkdocs==1.6.0');
    await writeFile(driftedLock, drifted);
    const page = await buildSite(root, resolve('examples/minimal'));
    assert.equal(page.publication.renderer, 'mkdocs-1.6.1');
    assert.deepEqual(page.recovery, { status: 'recovered', attempts: 1, reason: 'runtime_drift' });
    const validPage = await readFile(join(page.output, 'index.html'), 'utf8');
    assert.match(validPage, /申请管理/);
    assert.equal((await manageRuntimeCapability(root, 'site', 'inspect')).current?.generation, first.environment.current?.generation);
    assert.equal(await readFile(note, 'utf8'), '用户保留的内容');
    assert.equal(await readFile(driftedLock, 'utf8'), drifted);
    assert.equal(await readFile(sharedPath, 'utf8'), shared);

    const pointerPath = join(root, '.product-docs/dependencies/environments/site/current.json');
    const pointer = await readFile(pointerPath, 'utf8');
    const journal = join(root, '.product-docs/dependencies/runtime-journal.json');
    await writeFile(journal, JSON.stringify({ schema_version: '1.0', capability: 'site', before_lock: shared, before_pointer: pointer }));
    const resumed = await buildSite(root, resolve('examples/minimal'));
    assert.deepEqual(resumed.recovery, { status: 'recovered', attempts: 1, reason: 'interrupted_runtime_transaction' });
    const htmlContent = (html: string) => html.replace(/^Build Date UTC : .*$/m, '');
    assert.equal(htmlContent(await readFile(join(resumed.output, 'index.html'), 'utf8')), htmlContent(validPage));
    await assert.rejects(access(journal), { code: 'ENOENT' });

    await writeFile(join(first.environment.current!.project_root, 'local-change.txt'), '另一份保留内容');
    await assert.rejects(buildSite(root, resolve('examples/minimal')), /当前构建受阻/);
    assert.equal(await readFile(pointerPath, 'utf8'), pointer);
    assert.equal(await readFile(sharedPath, 'utf8'), shared);
    assert.equal(await readFile(join(page.output, 'index.html'), 'utf8'), validPage);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('真实建站环境两代准备、回退及接管保护，卸载后不暗用旧目录', { skip: process.env.RUN_RUNTIME_LIFECYCLE_TEST !== '1' ? '设置 RUN_RUNTIME_LIFECYCLE_TEST=1 后执行真实 uv/MkDocs 准备' : false }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs runtime real '));
  const teammate = await mkdtemp(join(tmpdir(), 'pdocs teammate '));
  try {
    await initialize(root, { host: 'codex' });
    const first = await prepareRuntimeCapability(root, 'site');
    const shared = await readFile(join(root, 'product-docs.lock.json'), 'utf8');
    assert.equal(JSON.parse(shared).runtime_locks.site.version, '1.6.1');
    assert.ok(!shared.includes(root));
    await initialize(root, { host: 'claude' });
    assert.equal((await doctor(root)).status, 'completed');
    assert.equal(await readFile(join(root, 'product-docs.lock.json'), 'utf8'), shared);
    const pointer = await readFile(join(root, '.product-docs/dependencies/environments/site/current.json'), 'utf8');
    const desired = JSON.parse(shared);
    desired.runtime_locks.site.version = '1.6.0';
    desired.runtime_locks.site.lock_text = desired.runtime_locks.site.lock_text.replace('mkdocs==1.6.1', 'mkdocs==1.6.0');
    const { dependencyHash } = await import('../src/dependencies/project-lock.ts');
    desired.runtime_locks.site.sha256 = dependencyHash(desired.runtime_locks.site.lock_text);
    delete desired.runtime_locks.site.verification;
    const desiredText = JSON.stringify(desired, null, 2);
    await writeFile(join(root, 'product-docs.lock.json'), desiredText);
    await writeFile(join(root, '.product-docs/dependencies/runtime-journal.json'), JSON.stringify({ schema_version: '1.0', capability: 'site', before_lock: desiredText, before_pointer: pointer }));
    await manageRuntimeCapability(root, 'site', 'recover');
    assert.equal(await readFile(join(root, 'product-docs.lock.json'), 'utf8'), desiredText, '尚未切换环境时恢复应保留团队指定的目标版本');
    await assert.rejects(activeRuntimeProject(root, 'site'), /共享锁不一致/);
    await writeFile(join(root, 'product-docs.lock.json'), shared);
    await cp(join(root, 'product-docs.lock.json'), join(teammate, 'product-docs.lock.json'));
    await initialize(teammate, { host: 'claude' });
    await prepareRuntimeCapability(teammate, 'site');
    assert.equal(await readFile(join(teammate, 'product-docs.lock.json'), 'utf8'), shared);
    assert.equal((await buildSite(teammate, resolve('examples/minimal'))).publication.renderer, 'mkdocs-1.6.1');
    assert.equal(first.environment.current?.ownership, 'managed');
    const firstRoot = first.environment.current!.project_root;
    const page = await buildSite(root, resolve('examples/minimal'));
    assert.match(await readFile(join(page.output, 'index.html'), 'utf8'), /申请管理/);
    assert.equal((await manageRuntimeCapability(root, 'site', 'inspect')).status, 'ready');
    const interrupted = join(root, '.product-docs/dependencies/environments/site/transaction.json');
    await writeFile(interrupted, '{}');
    await assert.rejects(prepareRuntimeCapability(root, 'site'), /未恢复事务/);
    await rm(interrupted);
    const unchanged = await manageRuntimeCapability(root, 'site', 'upgrade');
    assert.equal(unchanged.current?.generation, first.environment.current!.generation);
    const repaired = await manageRuntimeCapability(root, 'site', 'repair');
    assert.notEqual(repaired.current?.generation, first.environment.current!.generation);
    const secondRoot = repaired.current!.project_root;
    const rolled = await manageRuntimeCapability(root, 'site', 'rollback');
    assert.equal(rolled.current?.project_root, firstRoot);
    await buildSite(root, resolve('examples/minimal'));
    await writeFile(join(firstRoot, 'user-note.txt'), '用户接管，卸载应保留');
    assert.equal((await manageRuntimeCapability(root, 'site', 'inspect')).status, 'blocked');
    await assert.rejects(manageRuntimeCapability(root, 'site', 'upgrade'), /变化|完整|接管/);
    const fresh = await manageRuntimeCapability(root, 'site', 'repair');
    assert.equal(await readFile(join(firstRoot, 'user-note.txt'), 'utf8'), '用户接管，卸载应保留');
    const uninstalled = await manageRuntimeCapability(root, 'site', 'uninstall');
    assert.equal(uninstalled.current, null);
    await access(join(firstRoot, 'user-note.txt'));
    await assert.rejects(access(secondRoot));
    await assert.rejects(access(fresh.current!.project_root));
    await assert.rejects(activeRuntimeProject(root, 'site'), /已卸载/);
    await uninstall(root);
    assert.equal(await readFile(join(root, 'product-docs.lock.json'), 'utf8'), shared);
  } finally { await rm(root, { recursive: true, force: true }); await rm(teammate, { recursive: true, force: true }); }
});
