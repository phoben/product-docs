import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalPath, canonicalProjectPath } from '../src/core/paths.ts';
import { safePublicationPath } from '../src/adapters/renderers/common.ts';
import { windowsShortPath } from './helpers/short-path.ts';

test('不存在的路径尾部使用最近真实祖先，外部路径仍被拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-paths-'));
  try {
    const expected = join(await realpath(root), 'missing/deep/file.md');
    assert.equal(await canonicalPath(join(root, 'missing/deep/file.md')), expected);
    assert.equal(await canonicalProjectPath(root, 'missing/deep/file.md'), expected);
    await assert.rejects(canonicalProjectPath(root, join(root, '..', 'outside/file')), /项目内/);
    await assert.rejects(safePublicationPath(root, 'docs/manual.pdf'), /build\/product-docs/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('真实8.3短路径与长路径可混用，不存在的输出返回物理路径', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs Long Alias Path '));
  try {
    await mkdir(join(root, 'build/product-docs'), { recursive: true });
    const short = await windowsShortPath(root);
    const shortOutput = await windowsShortPath(join(root, 'build/product-docs'));
    if (!short || !shortOutput) { t.skip('当前卷或系统没有可用 FSO.ShortPath 8.3 别名'); return; }
    const canonical = await realpath(root);
    assert.equal(await canonicalPath(short), canonical);
    assert.equal(await canonicalProjectPath(short, join(canonical, 'docs/product')), join(canonical, 'docs/product'));
    assert.equal(await safePublicationPath(canonical, join(shortOutput, 'new/output.pdf')), join(canonical, 'build/product-docs/new/output.pdf'));
    assert.equal(await safePublicationPath(short, join(canonical, 'build/product-docs/new/output.pdf')), join(canonical, 'build/product-docs/new/output.pdf'));
    await assert.rejects(safePublicationPath(short, join(canonical, '..', 'foreign/build/product-docs/file.pdf')), /项目内/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('先逐级拒绝符号链接，再规范化路径，不能以realpath隐藏内外链接', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-path-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-path-external-'));
  try {
    await mkdir(join(root, 'actual'));
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(join(root, 'actual'), join(root, 'inside-link'), type);
    await symlink(outside, join(root, 'outside-link'), type);
    await assert.rejects(canonicalProjectPath(root, 'inside-link/new.md'), /符号链接/);
    await assert.rejects(canonicalProjectPath(root, 'outside-link/new.md'), /符号链接/);
    await assert.rejects(canonicalPath(join(root, 'inside-link/new-project/new.md')), /符号链接/);
    await mkdir(join(root, 'build'));
    await symlink(join(root, 'actual'), join(root, 'build/product-docs'), type);
    await assert.rejects(safePublicationPath(root, 'build/product-docs/output.pdf'), /符号链接/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});
