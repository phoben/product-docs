import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { recordPublication, packOffline, type RendererResult } from '../src/core/publications.ts';
import { validatePackage } from '../src/schema/index.ts';
import { planImpact } from '../src/core/impact.ts';
import { applyUpdate, recordGeneratedBaselines } from '../src/core/update.ts';
import { watch, readFileSync, writeFileSync } from 'node:fs';
import { windowsShortPath } from './helpers/short-path.ts';

async function fixture(t: any) {
  const project = await mkdtemp(join(tmpdir(), 'pdocs publications '));
  t.after(() => rm(project, { recursive: true, force: true }));
  const root = join(project, 'package');
  await cp(new URL('../examples/minimal/', import.meta.url), root, { recursive: true });
  const audience = ['role_00000000-0000-4000-8000-000000000001'];
  const make = async (name: string, format = 'pdf', inputs = ['submit_result']): Promise<RendererResult> => {
    const output = join(project, 'build/product-docs', format, name);
    await mkdir(output, { recursive: true });
    const filename = format === 'html' ? 'index.html' : format === 'video' ? 'training.webm' : 'manual.pdf';
    await writeFile(join(output, filename), format === 'html' ? '<link rel="stylesheet" href="assets/site.css"><img src="assets/step.png"><p>提交申请</p>' : 'fixture artifact');
    const source = await readFile(join(root, 'README.md'));
    return { status: 'completed', output, audience,
      publication: { format, renderer: format === 'html' ? 'mkdocs-1.6.1' : 'test-renderer-1.0', template_version: 'test-1.0', documentation_version: 'draft-1', input_ids: inputs,
        input_files: ['README.md'], input_hashes: { 'README.md': createHash('sha256').update(source).digest('hex') }, output_files: [filename] } };
  };
  return { project, root, audience, make };
}

test('成品登记保存实际引用和项目相对输出，资料包搬迁后仍可校验', async t => {
  const { project, root, audience, make } = await fixture(t);
  const result = await recordPublication(root, project, await make('one'), audience);
  assert.equal(result.publication.output_base, 'project');
  assert.equal(result.publication.outputs[0], 'build/product-docs/pdf/one/manual.pdf');
  assert.deepEqual(result.publication.input_ids, ['submit_result']);
  assert.match(result.publication.input_hashes['README.md'], /^[a-f0-9]{64}$/);
  assert.equal((await validatePackage(root)).valid, true);
  const moved = join(project, 'moved-package');
  await cp(root, moved, { recursive: true });
  await rm(join(project, 'build'), { recursive: true });
  assert.equal((await validatePackage(moved)).valid, true);
});

test('登记后影响分析只关联实际使用变化正文的成品', async t => {
  const { project, root, audience, make } = await fixture(t);
  const affected = await recordPublication(root, project, await make('affected'), audience);
  const unrelated = await recordPublication(root, project, await make('unrelated', 'pdf', ['precondition']), audience);
  const checked = await validatePackage(root);
  const impact = planImpact({ source_id: 'source_00000000-0000-4000-8000-000000000001', from: 'fixture-v1', to: 'fixture-v2',
    changes: [{ kind: 'modified', path: 'README.md', precision: 'file' }], diagnostics: [] }, checked.entities);
  assert.ok(impact.candidates.some(item => item.id === affected.id));
  assert.equal(impact.candidates.some(item => item.id === unrelated.id), false);
});

test('实际短路径成品可登记到长路径项目，离线新目录和记录均使用物理路径', { skip: process.platform !== 'win32' }, async t => {
  const { project, audience, make } = await fixture(t);
  const short = await windowsShortPath(project);
  if (!short) { t.skip('当前卷或系统没有可用 FSO.ShortPath 8.3 别名'); return; }
  const raw = await make('alias');
  const canonicalProject = await realpath(project);
  const shortArtifact = await windowsShortPath(raw.output);
  if (!shortArtifact) { t.skip('当前成品目录没有实际短路径'); return; }
  raw.output = shortArtifact;
  const registered = await recordPublication(join(short, 'package'), canonicalProject, raw, audience);
  assert.equal(registered.output, join(canonicalProject, 'build/product-docs/pdf/alias'));
  assert.deepEqual(registered.publication.outputs, ['build/product-docs/pdf/alias/manual.pdf']);
  const history = JSON.parse(await readFile(join(short, 'package/provenance/publications', registered.id + '.json'), 'utf8'));
  assert.equal(history.output_root, 'build/product-docs/pdf/alias');
  const packed = await packOffline([raw], join(short, 'build/product-docs/offline/new-delivery'));
  assert.equal(packed.output, join(canonicalProject, 'build/product-docs/offline/new-delivery'));
  assert.equal(await readFile(join(packed.output, '1-pdf/manual.pdf'), 'utf8'), 'fixture artifact');
});

test('资料已变、未知受众与登记后格式失败都不会留下坏记录', async t => {
  const { project, root, audience, make } = await fixture(t);
  const raw = await make('rollback');
  const before = await readdir(join(root, 'publications'));
  raw.publication.renderer = '';
  await assert.rejects(recordPublication(root, project, raw, audience), /校验失败/);
  assert.deepEqual(await readdir(join(root, 'publications')), before);
  assert.equal((await validatePackage(root)).valid, true);
  raw.publication.renderer = 'test-renderer';
  await assert.rejects(recordPublication(root, project, raw, ['missing-role']), /受众/);
  await writeFile(join(root, 'README.md'), '# changed');
  await assert.rejects(recordPublication(root, project, raw, audience), /资料包已存在问题|输入已变化/);
});

test('离线包保留网页相对资源和PDF，排除内部依据及构建清单', async t => {
  const { project, make } = await fixture(t);
  const html = await make('site', 'html');
  await mkdir(join(html.output, 'assets'));
  await writeFile(join(html.output, 'assets/site.css'), 'p{color:black}');
  await writeFile(join(html.output, 'assets/step.png'), 'public image fixture');
  await writeFile(join(html.output, 'publication.json'), '{"internal":"source/path"}');
  await mkdir(join(html.output, 'provenance'));
  await writeFile(join(html.output, 'provenance/source.json'), 'private source');
  const pdf = await make('pdf');
  const result = await packOffline([html, pdf], join(project, 'build/product-docs/offline/delivery'));
  assert.match(await readFile(join(result.output, '1-html/index.html'), 'utf8'), /assets\/site.css/);
  assert.equal(await readFile(join(result.output, '1-html/assets/site.css'), 'utf8'), 'p{color:black}');
  assert.equal(await readFile(join(result.output, '2-pdf/manual.pdf'), 'utf8'), 'fixture artifact');
  assert.equal((await readdir(join(result.output, '1-html'))).includes('provenance'), false);
  assert.equal((await readdir(join(result.output, '1-html'))).includes('publication.json'), false);
  assert.match(result.manifest.scope, /未执行自动角色权限裁剪/);
  assert.deepEqual(result.manifest.publications[0].audience, html.audience);
  await assert.rejects(packOffline([html], result.output), /已存在/);
});

test('成品与资料登记目录的符号链接和篡改输出哈希被拒绝', async t => {
  const { project, root, audience, make } = await fixture(t);
  const raw = await make('hash');
  raw.publication.output_hashes = { 'manual.pdf': '0'.repeat(64) };
  await assert.rejects(recordPublication(root, project, raw, audience), /哈希/);
  raw.publication.output_hashes = undefined;
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-pub-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await rm(join(root, 'provenance'), { recursive: true });
  await symlink(outside, join(root, 'provenance'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(recordPublication(root, project, raw, audience), /符号链接/);
  await rm(join(root, 'provenance'));
  await symlink(outside, join(raw.output, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  raw.publication.format = 'html';
  await assert.rejects(packOffline([raw], join(project, 'build/product-docs/offline/bad')), /符号链接/);
});

test('真实更新与成品登记并发时共享维护锁，不留下旧输入的current登记', async t => {
  const { project, root, audience, make } = await fixture(t);
  const base = await readFile(join(root, 'README.md'), 'utf8');
  await recordGeneratedBaselines(root, [{ path: 'README.md', text: base }]);
  const raw = await make('race');
  const request = { baseRevision: 0, scopeId: 'feature_00000000-0000-4000-8000-000000000001',
    changeId: 'publication-race', target: { 'source_00000000-0000-4000-8000-000000000001': 'fixture-v1' },
    files: [{ path: 'README.md', base, proposed: base.replace('预期提交后进入', '预期提交后立即进入') }] };
  const [registered, updated] = await Promise.allSettled([
    recordPublication(root, project, raw, audience), applyUpdate(root, request),
  ]);
  assert.ok(registered.status === 'fulfilled' || updated.status === 'fulfilled');
  const checked = await validatePackage(root);
  assert.equal(checked.valid, true, JSON.stringify(checked.diagnostics));
  const currentHash = createHash('sha256').update(await readFile(join(root, 'README.md'))).digest('hex');
  for (const entity of checked.entities.values()) {
    if (entity.kind !== 'publication' || entity.value.freshness !== 'current' || !entity.value.input_hashes) continue;
    assert.equal((entity.value.input_hashes as Record<string, string>)['README.md'], currentHash);
  }
  if (registered.status === 'fulfilled') {
    if (updated.status !== 'fulfilled') await applyUpdate(root, request);
    const metadata = JSON.parse(await readFile(registered.value.file, 'utf8'));
    assert.equal(metadata.freshness, 'stale');
  } else {
    assert.match(String(registered.reason), /维护写锁|输入已变化/);
    assert.equal((await readdir(join(root, 'publications'))).length, 1);
  }
  await assert.rejects(readFile(join(root, '.publication.lock')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  await assert.rejects(readFile(join(root, 'maintenance.json.lock')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('登记准备后输入或修订被外部编辑时最后CAS撤销本次记录并保留用户变更', async t => {
  for (const mode of ['input', 'revision']) {
    const { project, root, audience, make } = await fixture(t);
    const raw = await make('cas-' + mode);
    const current = await readdir(join(root, 'publications'));
    const history = join(root, 'provenance/publications');
    await mkdir(history, { recursive: true });
    const beforeInput = await readFile(join(root, 'README.md'), 'utf8');
    let changed = false;
    const watcher = watch(await realpath(history), (_event, filename) => {
      if (!changed && filename?.toString().endsWith('.json')) {
        changed = true;
        if (mode === 'input') writeFileSync(join(root, 'README.md'), beforeInput.replace('预期提交后进入', '人工编辑后进入'));
        else {
          const path = join(root, 'maintenance.json');
          const state = JSON.parse(readFileSync(path, 'utf8'));
          state.revision++;
          writeFileSync(path, JSON.stringify(state, null, 2));
        }
      }
    });
    try {
      await assert.rejects(recordPublication(root, project, raw, audience), mode === 'input' ? /输入已变化/ : /维护修订或进度/);
    } finally { watcher.close(); }
    assert.equal(changed, true);
    assert.deepEqual(await readdir(join(root, 'publications')), current);
    assert.deepEqual(await readdir(history), []);
    if (mode === 'input') assert.match(await readFile(join(root, 'README.md'), 'utf8'), /人工编辑后进入/);
    else assert.equal(JSON.parse(await readFile(join(root, 'maintenance.json'), 'utf8')).revision, 1);
    await assert.rejects(readFile(join(root, 'maintenance.json.lock')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  }
});
