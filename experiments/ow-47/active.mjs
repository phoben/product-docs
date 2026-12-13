import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const [directory] = process.argv.slice(2);
assert.ok(directory, '用法：node active.mjs <已接入采购样例>');
const root = resolve(directory);
const at = file => join(root, file);
assert.equal(JSON.parse(await readFile(at('package.json'), 'utf8')).name, 'ow47-purchase-fixture');
const entry = at('node_modules/product-docs-workspace/dist/index.js');
const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [entry, ...args, '--json'], { cwd: root, timeout: 15000 })).stdout);
const inputs = at('.product-docs/inputs/artifacts');
await mkdir(inputs, { recursive: true });
await writeFile(at('guide.md'), '# 收货挂图\n\n普通 A 仓按累计最多超收 5%。\n');
await writeFile(join(inputs, 'guide.json'), JSON.stringify({ items: [{ key: 'guide', title: '收货挂图', path: 'guide.md',
  stage: 'formal', register: true, references: [{ id: 'claim_eb128569-8afa-4d77-8fea-d6f47126a08f' }] }] }));
const registered = await cli('artifact', 'plan', 'guide');
assert.equal(registered.items[0].status, 'registered');
assert.deepEqual((await cli('impact', '--artifacts')).reminders, []);

const guard = at('.product-docs/follow-up-no-model.mjs');
await writeFile(guard, `import child from 'node:child_process';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
const denied = () => { throw new Error('监听进程尝试连接网络或启动其他程序'); };
globalThis.fetch = denied;
net.Socket.prototype.connect = denied;
const { execFile } = child;
child.execFile = (file, ...args) => file === 'git' ? execFile(file, ...args) : denied();
child.execFile[promisify.custom] = (file, ...args) => file === 'git' ? promisify(execFile)(file, ...args) : denied();
child.exec = child.spawn = child.fork = child.execSync = child.execFileSync = child.spawnSync = denied;
syncBuiltinESMExports();
`);
const watcher = spawn(process.execPath, ['--import', pathToFileURL(guard).href, entry, 'watch', '--json'],
  { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
const closed = once(watcher, 'close');
const rows = createInterface({ input: watcher.stdout })[Symbol.asyncIterator]();
let ready, observed;
const edits = 12;
const stop = setTimeout(() => watcher.kill(), 15000);
try {
  ready = JSON.parse((await rows.next()).value);
  assert.equal(ready.status, 'listening');
  const old = await readFile(at('agreement.md'), 'utf8');
  assert.match(old, /最多超收 5%/);
  for (let index = 1; index <= edits; index++) {
    const suffix = index === edits ? '\n采购负责人已批准普通 A 仓按 10% 执行。\n' : `\n修订过程保存 ${index}。\n`;
    await writeFile(at('agreement.md'), old.replace('最多超收 5%', '最多超收 10%') + suffix);
    await delay(105);
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    observed = await cli('watch', 'status');
    if (observed.batch_count && observed.sequence === observed.merged_sequence) break;
    await delay(100);
  }
  assert.ok(observed.batch_count > 0 && observed.batch_count < edits);
  assert.equal(observed.sequence, observed.merged_sequence);
  assert.equal(observed.status, 'listening');
} finally {
  watcher.stdin.end();
  const [code] = await closed;
  clearTimeout(stop);
  assert.equal(code, 0);
}
console.log(JSON.stringify({ edits, batches: observed.batch_count, sequence: observed.sequence,
  artifactId: registered.items[0].receipt.id, quiet: ready.quiet_ms, localWatcherExited: true }));
