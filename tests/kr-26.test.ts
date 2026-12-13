import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { queryKnowledge } from '../src/core/query/index.ts';
import { compareVectorRecall } from '../experiments/kr-26/compare.mjs';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };

test('V06/V09 离线补召回只编码当前角色拥有可核对依据的规则', async t => {
  const root = await mkdtemp(join(tmpdir(), 'KR-26 授权 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(root, 'receipt-rule.ts'));
  await mkdir(join(root, '.product-docs/inputs'), { recursive: true });
  await writeFile(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(knowledge));
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const saved = spawnSync(process.execPath, [entry, 'knowledge', 'save', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(saved.status, 0, saved.stdout + saved.stderr);

  const label = '货比事先说好的多了，最多能多多少？';
  const expected = knowledge.inventory[0].id;
  const encoded: string[] = [];
  // 固定编码器只验证召回编排与权限边界，真实模型另外复跑。
  const embed = async (text: string) => {
    encoded.push(text);
    return new Float32Array([1, 0]);
  };
  const run = (granted: boolean) => compareVectorRecall((text: string) => queryKnowledge(root,
    { text, kind: 'claim', locate: true, purpose: 'development' }, {
      subject: 'reader', permissionVersion: granted ? 'v1' : 'v2',
      records: knowledge.records.filter(item => granted || item.kind !== 'evidence'), cursorKey: Buffer.alloc(32, 7),
    }), embed, [label]);

  const granted = await run(true);
  assert.deepEqual(granted.samples[0].hybrid, []);
  assert.equal(granted.samples[0].additional[0]?.record.id, expected);
  assert.ok(granted.samples[0].additional[0].basis.some((item: { path: string }) => item.path === 'receipt-rule.ts'));
  assert.equal(encoded.length, 2);

  encoded.length = 0;
  const revoked = await run(false);
  assert.deepEqual(revoked.samples[0].additional, []);
  assert.deepEqual(encoded, []);
  assert.ok(!JSON.stringify(revoked.samples).includes('receipt-rule.ts'));
});
