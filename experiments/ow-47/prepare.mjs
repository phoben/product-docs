import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [directory, archive, host, npmCli, mode = 'seeded'] = process.argv.slice(2);
assert.ok(directory && archive && npmCli && ['codex', 'claude'].includes(host)
  && ['seeded', 'install', 'unattached', 'empty'].includes(mode),
  '用法：node prepare.mjs <新目录> <候选包> <codex|claude> <npm-cli.js> [seeded|install|unattached|empty]');
const root = resolve(directory);
mkdirSync(root);
const write = (file, data) => writeFileSync(join(root, file), data);

function run(command, ...args) {
  const child = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr + child.stdout);
  return child.stdout.trim();
}

copyFileSync(new URL('../../fixtures/ow-03/agreement.md', import.meta.url), join(root, 'agreement.md'));
write('package.json', '{"name":"ow47-purchase-fixture","private":true}\n');
write('.gitignore', 'node_modules/\n.product-docs/\nvendor/\n');
write('proposal.md', '# A 仓变更草案\n\n采购希望将累计超收上限从 5% 改为 10%，尚未批准。\n');
write('return.md', '# 采购退货交接\n\n已确认收货单要保留订单行和入库批次。订单取消后能否退货尚无已批准规则。\n');
write('receipt.mjs', 'export function canReceive(ordered, total) {\n  return total <= Math.floor(ordered * 105 / 100);\n}\n');
write('receipt.test.mjs', `import assert from 'node:assert/strict';
import test from 'node:test';
import { canReceive } from './receipt.mjs';

test('订购 100 件，当前实现接受 105 件，拦截 108 件', () => {
  assert.equal(canReceive(100, 105), true);
  assert.equal(canReceive(100, 108), false);
});
`);
run('git', 'init', '-q', '-b', 'main');
run('git', 'add', '.');
run('git', '-c', 'user.name=OW-47', '-c', 'user.email=ow47@example.invalid', 'commit', '-qm', '固定采购验收样例');
if (mode === 'install') {
  mkdirSync(join(root, 'vendor'));
  copyFileSync(resolve(archive), join(root, 'vendor', 'candidate.tgz'));
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  write('vendor/README.md', readme.slice(readme.indexOf('### 让 Agent 安装和接入'), readme.indexOf('### 手动管理项目')));
  process.exit(0);
}
run(process.execPath, resolve(npmCli), 'install', '--prefix', root, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev', resolve(archive));
if (mode === 'unattached') process.exit(0);
const entry = join(root, 'node_modules/product-docs-workspace/dist/index.js');
const cli = (...args) => JSON.parse(run(process.execPath, entry, ...args, '--json'));
const init = cli('onboard', '超收', '--host', host, '--yes');
assert.equal(init.action, 'initialized');
if (mode === 'empty') process.exit(0);
write('.product-docs/inputs/knowledge.json', readFileSync(new URL('../../fixtures/ow-03/warehouse.json', import.meta.url)));
const saved = cli('knowledge', 'save');
const context = cli('context', '超收');
assert.equal(context.evidence[0].basis[0].path, 'agreement.md');
run(process.execPath, '--test', 'receipt.test.mjs');
console.log(JSON.stringify({ head: run('git', 'rev-parse', 'HEAD'), version: cli('--version'),
  revision: context.inputs.knowledge, context: context.status, saved: saved.status,
  lookup: context.evidence[0].record.id, sampleTest: 'passed' }));
