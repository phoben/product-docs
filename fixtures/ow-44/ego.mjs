// 在 ego-browser 中导入并调用。所有作品均来自本轮归档验收。
export async function verify(root, siteUrl, space) {
  const { readFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const assert = (await import('node:assert/strict')).default;
  const paths = JSON.parse(await readFile(join(root, 'paths.json'), 'utf8'));
  const task = await taskSpace(space ?? 'OW-44 独立制品读者复核');
  const page = task.page('p1');
  console.log({ space: task.spaceId });
  const report = {};
  for (const name of ['操作手册', '系统说明', '培训讲稿']) {
    const file = join(paths.markdown.cwd, '验收预览', 'v2' + name, 'index.html');
    await page.goto(pathToFileURL(file).href);
    await page.waitForFunction(() => [...document.images].every(image => image.complete && image.naturalWidth));
    const detail = await page.evaluate(() => ({
      body: document.body.innerText, images: [...document.images].map(i => [i.naturalWidth, i.naturalHeight]),
    }));
    assert.match(detail.body, /提交后进入待审核。审核通过后，才会增加库存。/);
    assert.deepEqual(detail.images, [[780, 380]]);
    report[name] = detail.images;
  }
  report.site = [];
  for (const width of [1280, 390]) {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.goto(siteUrl);
    await page.fill('#query', '超收');
    await page.waitForSelector('#search-results a');
    await page.fill('#query', '仅主管可见红样');
    await page.waitForFunction(() => document.getElementById('search-status').textContent === '没有找到匹配章节');
    const detail = await page.evaluate(() => ({
      width: innerWidth, viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
      images: [...document.images].map(i => [i.naturalWidth, i.naturalHeight]),
      offline: performance.getEntriesByType('resource').every(r => new URL(r.name).origin === location.origin),
    }));
    assert.equal(detail.width, width);
    assert.equal(detail.scroll, detail.viewport);
    assert.deepEqual(detail.images, [[780, 380]]);
    assert.ok(detail.offline);
    report.site.push(detail);
  }
  await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  for (const [label, file] of [['independent', paths.video.file], ['connected', paths.project?.video?.path]]) {
    if (!file) continue;
    await page.goto(pathToFileURL(file).href);
    await page.waitForSelector('video');
    await page.evaluate(async () => {
      const player = document.querySelector('video');
      player.muted = true;
      player.currentTime = 0;
      await player.play();
    });
    await page.waitForFunction(() => document.querySelector('video').ended, undefined, { timeout: 24000 });
    const result = await page.evaluate(() => {
      const v = document.querySelector('video');
      const quality = v.getVideoPlaybackQuality();
      return { duration: v.duration, ended: v.ended, dimensions: [v.videoWidth, v.videoHeight],
        frames: quality.totalVideoFrames, dropped: quality.droppedVideoFrames };
    });
    assert.equal(result.duration, 14);
    assert.deepEqual(result.dimensions, [1280, 720]);
    assert.ok(result.ended && result.frames > 0);
    report[label] = result;
  }
  await writeFile(join(root, 'ego-result.json'), JSON.stringify(report, null, 2));
  console.log(report);
}
