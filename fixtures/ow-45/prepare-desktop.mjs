import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const copy = process.argv[2];
assert.ok(copy, '请传入验收专用的隔离副本目录。');
const git = (...args) => execFileSync('git', ['-C', copy, ...args], { encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), '9506d8be5204f72fc89eae5f5e238d357f90442f');
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', '副本已有产品源码变动。');

const probe = await readFile(join(copy, 'src/main/export-check.ts'), 'utf8');
const start = "    await waitForText(window, '219')";
assert.ok(probe.includes(start), '未找到固定版本的原验收入口。');
const setup = probe.slice(0, probe.indexOf(start))
  .replace('import { registerWindowIpc }', `import { registerScanStandIn } from './ipc/scan-stand-in'
import { applyProjectGroupLayout, createProjectGroup } from './services/usage/group-store'
import { assignSelected } from './services/usage/assignment-store'
import { writeFileSync } from 'node:fs'
import { registerWindowIpc }`)
  .replace('{ ...claudeFinal, occurredAt },', '{ ...claudeFinal, occurredAt: new Date(Date.parse(occurredAt) - 86400000).toISOString() },')
  .replace('    registerWindowIpc()', `    ensureProject(ledger, 'second-project', '第二个样本项目')
    const groupId = createProjectGroup(ledger, '验收样本分组')
    applyProjectGroupLayout(ledger, { groups: [
      { groupId: 'default', projectIds: [] },
      { groupId, projectIds: [sampleProjectId, 'second-project'] },
    ] })
    assignSelected(ledger, { identities: [codexEvent], projectId: sampleProjectId, repoIdsToRemember: [] })
    assignSelected(ledger, { identities: [claudeFinal], projectId: 'second-project', repoIdsToRemember: [] })
    registerWindowIpc()
    registerScanStandIn()`)
  .replace("    await window.loadFile(path.resolve('out/renderer/index.html'))", `    window.showInactive()
    await window.loadFile(path.resolve('out/renderer/index.html'))`);
const validation = await readFile(new URL('./desktop-observations.ts.txt', import.meta.url), 'utf8');
const config = await readFile(join(copy, 'vite.export-check.config.ts'), 'utf8');
const cleanup = probe.slice(probe.lastIndexOf('  } catch (error) {'));
await writeFile(join(copy, 'src/main/ow-45-probe.ts'), setup + validation + cleanup);
await writeFile(join(copy, 'vite.ow-45.config.ts'), config.replace('src/main/export-check.ts', 'src/main/ow-45-probe.ts'));
