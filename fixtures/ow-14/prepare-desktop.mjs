import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const copy = process.argv[2];
const version = '9506d8be5204f72fc89eae5f5e238d357f90442f';
assert.ok(copy, '请传入验收专用的隔离副本目录。');
const git = (...args) => execFileSync('git', ['-C', copy, ...args], { encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), version);
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', '副本已有产品源码变动。');

const probe = await readFile(join(copy, 'src/main/export-check.ts'), 'utf8');
const stop = probe.indexOf("    await waitForText(window, '219')");
assert.notEqual(stop, -1, '未找到固定版本的原验收入口。');
const setup = probe.slice(0, stop)
  .replace("import { registerWindowIpc }", "import { registerScanStandIn } from './ipc/scan-stand-in'\nimport { registerWindowIpc }")
  .replace('    registerWindowIpc()', '    registerWindowIpc()\n    registerScanStandIn()');
const cleanup = probe.slice(probe.lastIndexOf('  } catch (error) {'));
const validation = `
    const dateLabel = await window.webContents.executeJavaScript(\`(async () => {
      for (let i = 0; i < 40; i++) {
        const label = document.querySelector('.date-range-capsule-label')
        if (label?.getClientRects().length) return label.textContent?.trim()
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      return null
    })()\`)
    assert(dateLabel === '近 7 天', '首屏日期控件没有选中近 7 天')
    const shareOpened = await window.webContents.executeJavaScript(\`(async () => {
      document.querySelector('button[aria-label="分享当前范围"]')?.click()
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('[role="dialog"][aria-label="分享用量"]')) return true
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      return false
    })()\`)
    assert(shareOpened, '点击后未打开分享用量')
    await window.webContents.executeJavaScript(\`window.api.report.assign({
      eventIds: ['codex\\\\u0000codex-local\\\\u0000codex-response-1'],
      projectId: '\${sampleProjectId}', remember: false,
    })\`)
    const query = { projectId: sampleProjectId, groupId: null, toolId: null, model: null,
      startDay: today, endDay: today, today, timeZone: 'Asia/Shanghai' }
    await window.webContents.executeJavaScript('window.api.report.export(' + JSON.stringify(query) + ')')
    const file = await waitForFile(0)
    const sheets = readBook(file)
    assert(sheets.find(sheet => sheet.name === '汇总')?.rows[0]?.[0] === '样本项目', '汇总页标题不是样本项目')
    assert(sheetValue(sheets, '汇总', '总量') === 110, '样本项目总量不是 110')
    assert(detailRows(sheets).some(row => row[0] === '工具' && row[1] === 'Codex'), '缺少 Codex 明细')
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), default_date: dateLabel, share_dialog: shareOpened,
      export_scope: 'single-project', total: 110, file_bytes: statSync(file).size, sha256: hashFile(file) }))
    exitCode = 0
`;
const originalConfig = await readFile(join(copy, 'vite.export-check.config.ts'), 'utf8');
await writeFile(join(copy, 'src/main/ow-14-probe.ts'), setup + validation + cleanup, { flag: 'wx' });
await writeFile(join(copy, 'vite.ow-14.config.ts'), originalConfig.replace('src/main/export-check.ts', 'src/main/ow-14-probe.ts'), { flag: 'wx' });
