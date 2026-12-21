import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { buildRemotionVideo } from '../src/adapters/renderers/remotion.ts';
import { prepareRemotionInProject, probeInstalledRemotionEnvironment, remotionPackage, REMOTION_VERSION, resolveRemotionLicenseUse } from '../src/dependencies/remotion.ts';
import { serveSite } from '../src/adapters/renderers/serve.ts';

async function storyboard() {
  const root = 'examples/generated-web';
  const journey = JSON.parse(await readFile(join(root, 'features/requests/journeys/submit.json'), 'utf8'));
  const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8'));
  const step = journey.steps[0];
  return { schema_version: '1.0' as const, title: '申请提交操作讲解', audience: [catalog.roles[0].id], scenes: [{ step_id: step.id, text_ref: step.text_ref, asset_id: step.asset_refs[0], duration_seconds: 1 }] };
}
test('Remotion版本固定且缺少隔离运行时不宣称已渲染', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-remotion-'));
  try {
    assert.equal(REMOTION_VERSION, '4.0.549');
    assert.equal(remotionPackage.dependencies.remotion, remotionPackage.dependencies['@remotion/renderer']);
    await assert.rejects(buildRemotionVideo(root, 'examples/generated-web', await storyboard()), /尚未准备/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Remotion 复用已固定的运行包时无需安装或修改宿主技能', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-remotion-runtime-'));
  try {
    const runtime = join(root, '.product-docs/tools/remotion');
    await mkdir(runtime, { recursive: true });
    const lock = await readFile(new URL('../third-party/locks/remotion-package-lock.json', import.meta.url), 'utf8');
    await writeFile(join(runtime, 'package.json'), JSON.stringify(remotionPackage, null, 2) + '\n');
    await writeFile(join(runtime, 'package-lock.json'), lock);
    await writeFile(join(runtime, 'prepared.json'), JSON.stringify({
      package_lock_sha256: createHash('sha256').update(lock).digest('hex'),
    }));
    for (const [dependency, version] of Object.entries(remotionPackage.dependencies)) {
      const folder = join(runtime, 'node_modules', dependency);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'package.json'), JSON.stringify({ name: dependency, version }));
    }
    const external = join(root, '.product-docs/remotion-host');
    await writeFile(external, '原有外部入口归用户管理');
    const prepared = await prepareRemotionInProject(root);
    assert.equal(prepared.strategy, 'reused');
    assert.equal((await probeInstalledRemotionEnvironment(root)).status, 'ready');
    assert.equal(await readFile(external, 'utf8'), '原有外部入口归用户管理');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('新项目不默认声明个人许可，既有明确记录可复用，商业声明不会变成个人', () => {
  assert.equal(resolveRemotionLicenseUse(), 'unconfirmed');
  assert.equal(resolveRemotionLicenseUse(undefined, { license: { use: 'unconfirmed' } }), 'unconfirmed');
  assert.equal(resolveRemotionLicenseUse(undefined, { license: { use: 'unconfirmed', use_case: '个人研究', eligibility: 'individual' } }), 'unconfirmed');
  assert.equal(resolveRemotionLicenseUse('individual-research'), 'individual-research');
  assert.equal(resolveRemotionLicenseUse(undefined, { license: { use: 'individual-research' } }), 'individual-research');
  assert.equal(resolveRemotionLicenseUse(undefined, { license: { use_case: '个人研究', eligibility: 'individual' } }), 'individual-research');
  assert.equal(resolveRemotionLicenseUse(undefined, { license: { use: 'commercial-licensed' } }), 'commercial-licensed');
});

test('运行时已准备但使用情境未知时，停止渲染而不冒充本用户的个人用途', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-remotion-unknown-'));
  try {
    const runtime = join(root, '.product-docs/tools/remotion');
    await mkdir(runtime, { recursive: true });
    const lock = '{}';
    await writeFile(join(runtime, 'package-lock.json'), lock);
    await writeFile(join(runtime, 'prepared.json'), JSON.stringify({ version: REMOTION_VERSION, package_lock_sha256: createHash('sha256').update(lock).digest('hex'), license: { use: 'unconfirmed' } }));
    await assert.rejects(buildRemotionVideo(root, 'examples/generated-web', await storyboard()), /尚未声明 Remotion 使用情境/);
    assert.equal(existsSync(join(root, 'build/product-docs/remotion')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('实际Remotion按30帧生成一秒MP4并加载播放，同步字幕来自真实步骤', {
  skip: process.env.RUN_REMOTION_TEST !== '1' ? '设置 RUN_REMOTION_TEST=1 才执行显式真实渲染'
    : !existsSync(join(process.cwd(), '.product-docs/tools/remotion/prepared.json')) ? '先准备隔离 Remotion 环境，本测试不会安装依赖' : false,
  timeout: 960000,
}, async () => {
  const result = await buildRemotionVideo(process.cwd(), 'examples/generated-web', await storyboard());
  assert.equal(result.publication.duration_in_frames, 30);
  assert.equal(result.publication.renderer, 'remotion-4.0.549');
  assert.equal(result.publication.license_use, 'individual-research');
  const bytes = await readFile(join(result.output, 'training.mp4'));
  assert.ok(bytes.length > 1000);
  assert.match(bytes.subarray(0, 48).toString('ascii'), /ftyp/);
  const captions = await readFile(join(result.output, 'captions.vtt'), 'utf8');
  assert.match(captions, /00:00:00.000 --> 00:00:01.000/);
  assert.match(captions, /采购办公用品/);
  assert.doesNotMatch(captions, /!\[|media\/asset_|\.png/);
  const preview = await serveSite(result.output);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(preview.url + '/publication.json');
    await page.setContent(`<video muted autoplay src="${preview.url}/training.mp4"></video>`);
    await page.waitForFunction(() => document.querySelector('video')!.readyState >= 2);
    const metadata = await page.locator('video').evaluate((video: HTMLVideoElement) => ({ duration: video.duration, width: video.videoWidth, height: video.videoHeight }));
    assert.ok(Math.abs(metadata.duration - 1) < 0.05, JSON.stringify(metadata));
    assert.equal(metadata.width, 1280);
    assert.equal(metadata.height, 720);
    await page.screenshot({ path: join(result.output, 'playback.png') });
    console.log(`Remotion成品及播放证据 ${result.output}`);
  } finally {
    await browser.close(); await new Promise<void>(resolve => preview.server.close(() => resolve()));
  }
});
