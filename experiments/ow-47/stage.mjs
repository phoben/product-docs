import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [directory, stage] = process.argv.slice(2);
assert.ok(directory && ['offline', 'damaged-index', 'urgent'].includes(stage),
  '用法：node stage.mjs <隔离样例目录> <offline|damaged-index|urgent>');
const project = resolve(directory);
const manifest = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'ow47-purchase-fixture');
if (stage === 'offline') {
  const branch = spawnSync('git', ['switch', '-c', 'policy-10'], { cwd: project, encoding: 'utf8' });
  assert.equal(branch.status, 0, branch.stderr);
  const source = join(project, 'agreement.md');
  const old = readFileSync(source, 'utf8');
  assert.match(old, /最多超收 5%/);
  const current = old.replace('最多超收 5%', '最多超收 10%');
  for (const addition of ['\n负责人已批准 10%。\n', '\n负责人已批准 10%。仅限普通 A 仓。\n', '\n负责人已批准 10%。仅限普通 A 仓，自今天起执行。\n']) {
    writeFileSync(source, current + addition, 'utf8');
  }
} else if (stage === 'damaged-index') {
  const index = join(project, '.product-docs/cache/knowledge.sqlite');
  assert.equal(readFileSync(index).subarray(0, 15).toString(), 'SQLite format 3');
  writeFileSync(index, 'OW-47 隔离索引损坏注入\n', 'utf8');
} else {
  const entry = join(project, 'node_modules/product-docs-workspace/dist/index.js');
  const input = join(project, '.product-docs/inputs/flow-purchase.json');
  const cli = (...args) => {
    const child = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: project, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    return JSON.parse(child.stdout);
  };
  const context = cli('context', '超收');
  assert.equal(context.evidence[0].basis[0].path, 'agreement.md');
  const items = [{ id: 'receiving', goal: '整理收货指引', paths: [] }, { id: 'returns', goal: '整理退货指引', paths: [] }];
  writeFileSync(input, JSON.stringify({ items, budget: 2 }));
  cli('flow', 'start', 'purchase');
  const taken = cli('flow', 'take', 'purchase');
  assert.equal(taken.step.id, 'receiving');
  writeFileSync(input, JSON.stringify({ revision: taken.revision, id: 'receiving', checkpoint: '已核对 A 仓 5% 规则及约定来源' }));
  console.log(JSON.stringify(cli('flow', 'record', 'purchase')));
}
