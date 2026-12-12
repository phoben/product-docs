// 通过 ego-browser nodejs 导入后调用，URL 由本机离线服务提供。
export async function verify(siteUrl, publisherUrl, space = 'OW-36 离线手册验收') {
  const assert = (pass, detail) => { if (!pass) throw new Error(JSON.stringify(detail)); };
  const task = await taskSpace(space);
  const page = task.page('p1');
  console.log({ space: task.spaceId });
  await page.cdp('Network.enable');
  await page.cdp('Network.setCacheDisabled', { cacheDisabled: true });
  const observations = [];

  async function open(url, width, index) {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.goto(url);
    await page.waitForFunction(async path => {
      await document.fonts.ready;
      return performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname.endsWith(path)) &&
        Array.from(document.images).every(image => image.complete);
    }, index);
    const result = await page.evaluate(() => ({
      width: innerWidth,
      viewport: document.documentElement.clientWidth,
      rootWidth: document.documentElement.scrollWidth,
      font: getComputedStyle(document.body).fontFamily,
      requests: performance.getEntriesByType('resource').map(entry => ({
        sameOrigin: new URL(entry.name).origin === location.origin,
        path: new URL(entry.name).pathname.replace(/\/images\/[a-f0-9]+/, '/images/<sha256>'),
        code: entry.responseStatus,
      })),
      images: [...document.images].map(image => ({ label: image.alt, natural: [image.naturalWidth, image.naturalHeight],
        visible: image.getBoundingClientRect().right <= innerWidth + 1 })),
      contentFits: [...document.querySelectorAll('main, aside, section, figure, p')]
        .every(element => element.scrollWidth <= element.clientWidth + 1),
    }));
    assert(result.width === width && result.rootWidth === result.viewport && result.contentFits, result);
    assert(result.font.includes('system-ui'), result);
    assert(result.images.length > 0 && result.images.every(image => image.visible && image.natural.every(size => size > 0)), result);
    assert(result.requests.every(r => r.sameOrigin && r.code === 200), result);
    const requests = result.requests.map(r => r.path);
    assert(['/site.css', '/search.js', '/search-index.json'].every(asset => requests.includes(asset)) &&
      result.images.length === requests.filter(path => path.startsWith('/images/')).length, result);
    observations.push(result);
  }

  await open(siteUrl, 1280, 'search-index.json');
  await page.keyboard.press('Tab');
  assert(await page.evaluate(() => document.activeElement.getAttribute('href') === '#content'), '首个 Tab 应聚焦跳转链接');
  await page.keyboard.press('Tab');
  assert(await page.evaluate(() => document.activeElement.id === 'query'), '第二个 Tab 应聚焦章节搜索');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#section-1' && document.activeElement.id === 'section-1');
  await page.fill('#query', '核对采购单');
  await page.waitForSelector('#search-results a[href="#section-1"]');
  await page.press('#query', 'Enter');
  await page.waitForFunction(() => document.activeElement.id === 'section-1');
  observations.push({ path: 'Tab → 目录 → Enter；中文搜索 → Enter', section: 'section-1' });

  await open(siteUrl, 390, 'search-index.json');
  await page.fill('#query', 'submit   receipt');
  await page.waitForSelector('#search-results a[href="#section-2"]');
  await page.keyboard.press('Tab');
  assert(await page.evaluate(() => document.activeElement.getAttribute('href') === '#section-2'), '英文搜索的结果链接可以用 Tab 到达');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#section-2' && document.activeElement.id === 'section-2');
  await page.fill('#query', '仅主管可见');
  await page.waitForFunction(() => document.getElementById('search-status').textContent === '没有找到匹配章节');
  observations.push({ path: '英文搜索 → Tab → Enter；主管专属词无结果', section: 'section-2' });

  await open(publisherUrl, 390, 'search-index.json');
  await page.fill('#query', '超收');
  await page.waitForSelector('#search-results a[href="#section-1"]');
  await page.press('#query', 'Enter');
  await page.waitForFunction(() => document.activeElement.textContent.includes('最多超收 5%'));
  observations.push({ path: '交付归档中搜索超收', section: 'section-1' });
  console.log(JSON.stringify(observations, null, 2));
}
