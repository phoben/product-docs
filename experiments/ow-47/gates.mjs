import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [directory, mode, target, archive, npmCli] = process.argv.slice(2);
assert.ok(directory && ['unattached', 'saved-draft', 'dual'].includes(mode),
  '用法：node gates.mjs <采购样例目录> <unattached|saved-draft|dual> [隔离配置目录或第二工作树] [候选包 npm-cli.js]');
const root = resolve(directory);
const at = file => join(root, file);
const pkg = JSON.parse(readFileSync(at('package.json'), 'utf8'));
assert.equal(pkg.name, 'ow47-purchase-fixture');
const entry = at('node_modules/product-docs-workspace/dist/index.js');
function run(cwd, file, args, env = process.env) {
  const child = spawnSync(file, args, { cwd, env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr + child.stdout);
  return child.stdout.trim();
}
const cli = (cwd, ...args) => JSON.parse(run(cwd, process.execPath, [entry, ...args, '--json']));
const git = (cwd, ...args) => run(cwd, 'git', args);
const commit = (cwd, message) => git(cwd, '-c', 'user.name=OW-47', '-c', 'user.email=ow47@example.invalid', 'commit', '-qm', message);

if (mode === 'unattached') {
  assert.ok(target);
  const profile = resolve(target);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: profile };
  const result = JSON.parse(run(root, process.execPath, [entry, 'discovery', 'status', '--host', 'claude', '--json'], env));
  assert.equal(result.registered, true);
  const before = JSON.parse(run(root, process.execPath, [entry, 'onboard', '超收', '--host', 'claude', '--json'], env));
  assert.equal(before.code, 'PROJECT_AUTHORIZATION_REQUIRED');
  copyFileSync(join(profile, 'CLAUDE.md'), at('CLAUDE.md'));
} else if (mode === 'saved-draft') {
  const source = readFileSync(at('return.md'));
  const feature = 'feature_' + randomUUID();
  const evidence = 'evidence_' + randomUUID();
  const common = { schema_version: '2.0', revision: 1, lifecycle: 'active' };
  const draft = { schema_version: '2.0', project_id: 'project_' + randomUUID(), base_digest: null,
    domains: [{ namespace: 'purchase', version: '1.0', requires: { core: '1.0' }, predicates: [] }], inventory: [],
    records: [
      { ...common, kind: 'feature', id: feature, name: '退货追溯保留订单行和入库批次', domain: 'purchase', related_ids: [evidence] },
      { ...common, kind: 'evidence', id: evidence, name: '采购退货交接原件', source_id: 'purchase-handoff',
        source_version: git(root, 'rev-parse', 'HEAD'), path: 'return.md', locator: '已确认收货单要保留订单行和入库批次',
        sha256: createHash('sha256').update(source).digest('hex'), supports: [], collected_at: new Date().toISOString(), method: 'file' },
    ] };
  assert.match(source.toString(), /订单取消后能否退货尚无已批准规则/);
  writeFileSync(at('return-draft.json'), JSON.stringify(draft, null, 2));
} else {
  assert.ok(target && archive && npmCli);
  const peer = resolve(target);
  cli(root, 'onboard', '超收', '--host', 'claude', '--yes');
  git(root, 'add', 'AGENTS.md', 'CLAUDE.md', 'product-docs.config.json', 'product-docs.lock.json', 'docs', 'package.json', 'package-lock.json');
  commit(root, '固定主工作树知识与项目规则');
  git(root, 'worktree', 'add', '-b', 'policy-peer', peer);
  run(peer, process.execPath, [resolve(npmCli), 'install', '--prefix', peer, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev', resolve(archive)]);
  const initial = cli(peer, 'review', 'status');
  assert.ok(['current', 'pending'].includes(initial.status));
  const agreement = readFileSync(at('agreement.md'), 'utf8');
  const peerAgreement = join(peer, 'agreement.md');
  writeFileSync(peerAgreement, agreement.replace('最多超收 5%', '最多超收 7%'));
  git(peer, 'add', 'agreement.md');
  commit(peer, '另一工作树提交 7% 样例规则');
  const main = git(root, 'rev-parse', 'HEAD');
  const branch = git(peer, 'rev-parse', 'HEAD');
  assert.notEqual(main, branch);
  const before = cli(root, 'context', '超收');
  const after = cli(peer, 'context', '超收');
  assert.equal(before.source_review.length, 0);
  assert.ok(after.source_review.some(row => row.path === 'agreement.md' && row.code === 'EVIDENCE_CHANGED'));
  console.log(JSON.stringify({ main, branch, mainSourceReview: before.source_review, peerSourceReview: after.source_review }));
}
