import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { activeRuntimeProject, manageRuntimeCapability } from '../src/dependencies/runtime.ts';

test('非法运行环境操作在准备文件或执行工具前被拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-runtime-args-'));
  try {
    await assert.rejects(manageRuntimeCapability(root, 'site', 'upgarde' as never), /操作无效/);
    await assert.rejects(manageRuntimeCapability(root, 'unknown' as never, 'prepare'), /操作无效/);
    await assert.rejects(access(join(root, '.product-docs')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('卸载解除能力选择后保留旧外部目录，构建不能悄悄回退到它', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-runtime-selector-'));
  try {
    await mkdir(join(root, '.product-docs/tools/site'), { recursive: true });
    await writeFile(join(root, '.product-docs/tools/site/user-note.txt'), '已有外部目录');
    assert.equal(await activeRuntimeProject(root, 'site'), await realpath(root));
    await manageRuntimeCapability(root, 'site', 'uninstall');
    await assert.rejects(activeRuntimeProject(root, 'site'), /已卸载/);
    assert.equal(await readFile(join(root, '.product-docs/tools/site/user-note.txt'), 'utf8'), '已有外部目录');
  } finally { await rm(root, { recursive: true, force: true }); }
});
