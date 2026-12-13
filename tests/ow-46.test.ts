import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { captureLocalSource } from '../src/adapters/sources/local.ts';

test('文件已打开但预算到期时，来源扫描返回可处理的取消原因', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ow46 扫描预算 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'source.txt');
  await writeFile(path, '采购范围');
  const probe = await open(path, 'r');
  const handlePrototype = Object.getPrototypeOf(probe) as typeof probe;
  await probe.close();
  const controller = new AbortController();
  const budget = new DOMException('固定扫描预算到期', 'TimeoutError');
  const originalStat = handlePrototype.stat;
  t.mock.method(handlePrototype, 'stat', async function (this: typeof probe) {
    const result = await originalStat.call(this);
    controller.abort(budget);
    return result;
  });

  await assert.rejects(captureLocalSource(root, undefined, { signal: controller.signal }), error => error === budget);
});
