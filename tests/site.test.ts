import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSite } from '../src/adapters/renderers/site.ts';
import { serveSite } from '../src/adapters/renderers/serve.ts';
import { chromium } from 'playwright';
import { activeRuntimeProject } from '../src/dependencies/runtime.ts';
import { sitePython } from '../src/dependencies/site.ts';

test('站点构建仅导出正文和被引用素材，并可通过本地预览读取', async context => {
  const python = sitePython(await activeRuntimeProject(process.cwd(), 'site'));
  try { await access(python); } catch { context.skip('先运行 pdocs deps prepare site 准备 MkDocs'); return; }
  const result = await buildSite(process.cwd(), resolve('examples/minimal'));
  const preview = await serveSite(result.output);
  try {
    assert.equal((await fetch(preview.url)).status, 200);
    assert.match(await (await fetch(preview.url)).text(), /申请管理/);
    assert.equal((await fetch(preview.url + '/media/illustration.svg')).status, 200);
    assert.equal((await fetch(preview.url + '/media/assets.json')).status, 404);
    assert.equal((await fetch(preview.url + '/manifest.json')).status, 404);
    assert.ok(result.publication.input_hashes['README.md']);
    assert.ok(!result.publication.input_ids.some(id => id.startsWith('evidence_')));
    assert.equal((await fetch(preview.url + '/THIRD-PARTY-NOTICES.txt')).status, 200);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const external: string[] = [];
      await page.route('**/*', async route => {
        if (new URL(route.request().url()).origin !== new URL(preview.url).origin) { external.push(route.request().url()); await route.abort(); }
        else await route.continue();
      });
      await page.goto(preview.url, {waitUntil:'networkidle'});
      assert.equal(await page.getByRole('link', {name:'README.md', exact:true}).count(), 0);
      assert.equal(await page.evaluate(async () => { const image = new Image(); image.src = '/media/illustration.svg'; await image.decode(); return image.naturalWidth > 0; }), true);
      assert.deepEqual(external, []);
    } finally { await browser.close(); }
  } finally { await new Promise<void>(resolve => preview.server.close(() => resolve())); }
});

test('静态服务不允许读取站点根目录以外文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-serve-'));
  try {
    await writeFile(join(root, 'index.html'), '站点');
    const preview = await serveSite(root);
    try {
      assert.equal(await (await fetch(preview.url)).text(), '站点');
      assert.equal((await fetch(preview.url + '/%2e%2e%2fpackage.json')).status, 404);
    } finally { await new Promise<void>(resolve => preview.server.close(() => resolve())); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
