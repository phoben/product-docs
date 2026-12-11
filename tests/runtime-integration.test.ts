import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, access, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareRuntimeCapability, manageRuntimeCapability, activeRuntimeProject } from '../src/dependencies/runtime.ts';
import { buildSite } from '../src/adapters/renderers/site.ts';

test('真实建站环境两代准备、回退及接管保护，卸载后不暗用旧目录', { skip: process.env.RUN_RUNTIME_LIFECYCLE_TEST !== '1' ? '设置 RUN_RUNTIME_LIFECYCLE_TEST=1 后执行真实 uv/MkDocs 准备' : false }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs runtime real '));
  try {
    const first = await prepareRuntimeCapability(root, 'site');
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
  } finally { await rm(root, { recursive: true, force: true }); }
});
