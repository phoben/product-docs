import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { buildVideo, type Storyboard } from '../src/adapters/renderers/video.ts';
import { serveSite } from '../src/adapters/renderers/serve.ts';

const storyboard: Storyboard = { schema_version: '1.0', title: '员工提交申请', audience: ['role_00000000-0000-4000-8000-000000000001'], scenes: [{ step_id: 'step_00000000-0000-4000-8000-000000000001', text_ref: { file: 'README.md', block_id: 'submit_step' }, asset_id: '', duration_seconds: 1 }] };
test('用真实已核验画面生成字幕视频，并实际加载播放', async () => {
  const assets = JSON.parse(await readFile('examples/generated-web/media/assets.json', 'utf8'));
  const input = structuredClone(storyboard); input.scenes[0].asset_id = assets.items[0].id;
  const result = await buildVideo(process.cwd(), 'examples/generated-web', input);
  const preview = await serveSite(result.output);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(preview.url + '/publication.json');
    await page.setContent(`<video muted src="${preview.url}/training.webm"></video>`);
    const played = await page.locator('video').evaluate(async (video: HTMLVideoElement) => {
      await video.play();
      await new Promise(resolve => setTimeout(resolve, 400));
      return { width: video.videoWidth, time: video.currentTime, error: video.error?.message };
    });
    assert.equal(played.width, 1280);
    assert.ok(played.time > 0);
    assert.equal(played.error, undefined);
    const captions = await readFile(result.output + '/captions.vtt', 'utf8');
    assert.match(captions, /WEBVTT/);
    assert.match(captions, /采购办公用品/);
    assert.doesNotMatch(captions, /!\[|media\/asset_|\.png/);
    assert.ok(result.publication.input_ids.includes(input.scenes[0].asset_id));
  } finally { await browser.close(); await new Promise<void>(resolve => preview.server.close(() => resolve())); }
});
test('缺失依据或素材未经核验不能生成操作视频', async () => {
  await assert.rejects(buildVideo(process.cwd(), 'examples/minimal', storyboard), /步骤、正文或素材不存在/);
});
