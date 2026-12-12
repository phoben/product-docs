import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const [entry, host, ...args] = process.argv.slice(2);
assert.ok(entry && ['codex', 'claude'].includes(host));
if (args.slice(0, 5).join(' ') === 'artifact decide shared-race approve handover') {
  const directory = join(process.cwd(), '.product-docs', 'ow48-concurrency');
  const other = host === 'codex' ? 'claude' : 'codex';
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, host + '.ready'), String(Date.now()), { flag: 'wx' });
  const deadline = Date.now() + 120000;
  while (!await access(join(directory, other + '.ready')).then(() => true, () => false)) {
    assert.ok(Date.now() < deadline, '另一宿主未到达同批批准入口');
    await setTimeout(40);
  }
  await writeFile(join(directory, host + '.start'), String(Date.now()), { flag: 'wx' });
  const result = spawnSync(process.execPath, [entry, ...args], { stdio: 'inherit' });
  await writeFile(join(directory, host + '.end'), String(Date.now()), { flag: 'wx' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else {
  const result = spawnSync(process.execPath, [entry, ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
