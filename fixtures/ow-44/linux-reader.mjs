// 在 Ubuntu 下打开实际独立作品和项目视频。报告只写回本轮本机目录。
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [directory, siteUrl] = process.argv.slice(2);
assert.ok(directory && siteUrl, '请传入运行目录及独立网页的环回地址');
const root = resolve(directory);
const paths = JSON.parse(await readFile(join(root, 'paths.json'), 'utf8'));
const playwright = join(dirname(paths.pdf.uninstalledEntry), 'node_modules/playwright/index.mjs');
const { chromium } = await import(pathToFileURL(playwright).href);
const browser = await chromium.launch({ headless: true });
const report = { chromium: browser.version(), markdown: {}, site: [] };
try {
  const page = await browser.newPage();
  for (const variant of ['操作手册', '系统说明', '培训讲稿']) {
    const file = join(paths.markdown.cwd, '验收预览', 'v2' + variant, 'index.html');
    await page.goto(pathToFileURL(file).href);
    assert.match(await page.locator('body').innerText(), /提交后进入待审核。审核通过后，才会增加库存。/);
    const sizes = await page.locator('img').evaluateAll(images => images.map(i => [i.naturalWidth, i.naturalHeight]));
    assert.deepEqual(sizes, [[780, 380]]);
    report.markdown[variant] = sizes;
  }
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(siteUrl);
    await page.locator('#query').fill('超收');
    await page.locator('#search-results a').first().waitFor();
    for (const term of ['仅主管可见红样', '仅财务可见蓝样']) {
      await page.locator('#query').fill(term);
      await page.waitForFunction(() => document.getElementById('search-status').textContent === '没有找到匹配章节');
      assert.equal(await page.locator('#search-results a').count(), 0);
    }
    const size = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
      local: performance.getEntriesByType('resource').every(entry => new URL(entry.name).origin === location.origin),
    }));
    assert.equal(size.scroll, size.viewport);
    assert.ok(size.local);
    report.site.push({ width, ...size });
  }
  for (const [label, file] of [['independent', paths.video.file], ['connected', paths.project?.video?.path]]) {
    if (!file) continue;
    await page.goto(pathToFileURL(file).href);
    const video = page.locator('video');
    await video.evaluate(async player => {
      player.muted = true;
      player.currentTime = 0;
      await player.play();
    });
    await page.waitForFunction(() => document.querySelector('video').ended, undefined, { timeout: 24_000 });
    const detail = await video.evaluate(player => {
      const { totalVideoFrames, droppedVideoFrames } = player.getVideoPlaybackQuality();
      return { duration: player.duration, ended: player.ended, dimensions: [player.videoWidth, player.videoHeight],
        frames: totalVideoFrames, dropped: droppedVideoFrames };
    });
    assert.equal(detail.duration, 14);
    assert.deepEqual(detail.dimensions, [1280, 720]);
    assert.ok(detail.ended && detail.frames > 0);
    report[label] = detail;
  }
  await writeFile(join(root, 'linux-reader.json'), JSON.stringify(report, null, 2));
  console.log(report);
} finally {
  await browser.close();
}
