import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [directory, archivePath, archiveSha, sources] = process.argv.slice(2);
assert.ok(directory && archivePath && /^[a-f0-9]{64}$/u.test(archiveSha ?? '') && sources && process.platform === 'win32',
  '用法：node scripts/prepare-ku-10-p01.mjs 新目录 候选.tgz SHA256 冻结源码目录');
const root = resolve(directory);
const archive = resolve(archivePath);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sha = file => hash(readFileSync(file));
assert.equal(sha(archive), archiveSha);
const specimenFile = new URL('../docs/validation/KU-10-P01冻结素材.json', import.meta.url);
const specimen = JSON.parse(readFileSync(specimenFile, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const child = 'gpt-6.1-terra';
const main = 'gpt-6.2-sol';
const order = ['01-direct', '02-pair', '03-pair', '04-direct', '05-direct', '06-pair'];
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|ORCA_|ANTHROPIC_|CODEX_)/iu.test(name)));
const exec = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 90_000 });
const entry = join(root, 'node_modules/product-docs-workspace/dist/index.js');
function cli(dir, ...args) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'],
    { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  assert.ifError(result.error);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  return JSON.parse(result.stdout);
}
const material = new Map();
for (const item of specimen.files) {
  const source = readFileSync(join(resolve(sources), item.path));
  assert.equal(hash(source), item.sha256);
  const lines = source.toString('utf8').split('\n');
  const ranges = specimen.reference_ranges.filter(([file]) => file === item.path);
  assert.ok(ranges.every(([, start, end]) => start > 0 && end <= lines.length));
  const excerpt = lines.slice(0, Math.max(...ranges.map(entry => entry[2])))
    .map((line, i) => ranges.some(([, start, end]) => start <= i + 1 && i + 1 <= end) ? line : '').join('\n') + '\n';
  assert.ok(Buffer.byteLength(excerpt) < 60_000);
  material.set(item.path, excerpt);
}
const plan = {
  source_commit: 'bca7df0040c58316a0912858afac24c1564dce87', archive_sha256: archiveSha,
  specimen_sha256: sha(specimenFile), source_version: specimen.public_source_commit,
  order, models: { main, child, effort: 'medium' }, account: 'existing_chatgpt',
  max_main: 6, max_child: 3, seconds_per_role: 120, main_reserve: 40_000, child_reserve: 100_000,
  startup_reserve_limit: 540_000, first_pair_then_review: true, provider_token_hard_limit: false,
  price_difference_verified: false, model_launch_enabled: false,
  projection: '仅提供固定摘录行，省略行用空行保留行号，文件末尾的试次标记仅用于本地交付登记。',
  projected_sources: [...material].map(([path, text]) => ({ path, excerpt_sha256: hash(text), bytes: Buffer.byteLength(text) })),
};

mkdirSync(root);
write(join(root, 'package.json'), { name: 'ku10-p01-offline', private: true });
exec(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  'install', '--ignore-scripts', '--omit=dev', '--no-fund', archive]);
write(join(root, 'plan.json'), plan);
const trials = order.map(name => prepareProject(name));
write(join(root, 'trials.json'), trials);

// 独立副本只跑确定性替身，真实试次的预算不因预检占用。
const rehearsal = prepareProject('offline-handoff');
const dir = join(root, rehearsal.trial);
const dist = dirname(entry);
const { runMaintenanceVerification } = await import(pathToFileURL(join(dist, 'core/maintenance/verification.js')).href);
const checked = await runMaintenanceVerification(dir, rehearsal.batch, rehearsal.request, async (handoff, readOriginal) => {
  assert.equal(handoff.model, child);
  assert.equal(handoff.effort, 'medium');
  assert.deepEqual([...handoff.materials].sort(), [...material.keys()].sort());
  const citations = [];
  for (const [path, line] of specimen.reference_ranges) {
    const original = await readOriginal(path, 'after');
    assert.ok(original?.startsWith(material.get(path)));
    assert.equal(original.split('\n')[line - 1], material.get(path).split('\n')[line - 1]);
    citations.push({ path, version: 'after', line });
  }
  return { status: 'completed', call: { host: 'codex', model: child, effort: 'medium', session_id: 'P01-offline-fixture' },
    output: { summary: '离线候选夹具，演练按订单行归并、取消排除和单位换算。',
      conditions: ['更新库存的发票才进收货累计'], exceptions: ['取消单据排除'], citations,
      tests: [], pending: ['仅验证回执与引用，未执行原生调查或业务运行'] } };
});
assert.equal(checked.status, 'submitted');
const handoff = cli(dir, 'maintenance', 'verification', 'handoff', checked.receipt_id);
assert.equal(handoff.status, 'submitted');
assert.equal(handoff.evidence.applicability, 'current');
assert.equal(handoff.evidence.publication.status, 'unpublished');
assert.equal(handoff.evidence.sources.length, 4);
const status = cli(dir, 'maintenance', 'closeout', 'status', rehearsal.batch);
assert.equal(status.delivery.published_count, 0);
assert.equal(status.presentation.status, 'generated');
assert.equal(cli(dir, 'maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
const revoked = cli(dir, 'maintenance', 'verification', 'handoff', checked.receipt_id);
assert.equal(revoked.code, 'authorization_revoked');
write(join(root, 'offline-result.json'), { candidate: checked.status, sources: handoff.evidence.sources.length,
  applicability: handoff.evidence.applicability, publication: handoff.evidence.publication.status,
  summary_status: status.presentation.status, native_display_observed: false,
  pending: handoff.evidence.pending, revoked_code: revoked.code, model_turns: 0 });
console.log(JSON.stringify({ trial_count: trials.length, plan_sha256: sha(join(root, 'plan.json')), model_turns: 0 }));

function prepareProject(name) {
  const dir = join(root, name);
  const inputs = join(dir, '.product-docs/inputs');
  mkdirSync(inputs, { recursive: true });
  const paths = [...material.keys()];
  const put = (name, value) => write(join(inputs, name + '.json'), value);
  const git = (...args) => exec('git', ['-c', 'user.name=P01 Fixture', '-c', 'user.email=p01@example.invalid',
    '-c', 'core.autocrlf=false', ...args], dir);
  writeFileSync(join(dir, '.gitignore'), '.product-docs/\n');
  for (const [path, excerpt] of material) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), excerpt + '# P01 合成任务状态：待交付\n');
  }
  git('init', '-qb', 'main');
  git('add', '.');
  git('commit', '-qm', '固定 P01 公开源码摘录');
  put('maintenance-authorization', { base_revision: 0, scopes: [{ scope_id: 'p01', materials: paths }],
    models: [child, main], model_efforts: { [child]: 'medium', [main]: 'medium' },
    actions: ['read', 'dispatch', 'claim', 'submit'], budget_limit: 1 });
  assert.equal(cli(dir, 'maintenance', 'authorization', 'grant', '--yes').status, 'active');
  const run = cli(dir, 'run', 'create');
  put('task-delivery', { mode: 'change', paths });
  assert.equal(cli(dir, 'context', specimen.question, '--task-id', 'delivery').checkpoint, 0);
  put('maintenance-closeout', { project_id: 'ku10-p01', run_id: run.run_id, model: child, effort: 'medium',
    items: [{ scope_id: 'p01', paths, units: 1 }] });
  assert.equal(cli(dir, 'maintenance', 'closeout', 'prepare', 'delivery').status, 'prepared');
  for (const [path, excerpt] of material) writeFileSync(join(dir, path), excerpt + '# P01 合成任务状态：交付复核\n');
  put('task-delivery.finish', { checkpoint: 0, status: 'completed', summary: 'P01 公开摘录已固定',
    files: Object.fromEntries(paths.map(path => [path, sha(join(dir, path))])),
    checks: paths.map(path => ({ path, expected: '摘录与固定公开文件对应，业务测试未执行',
      actual: '摘录与固定公开文件对应，业务测试未执行' })) });
  assert.equal(cli(dir, 'finish', 'delivery', '--attempt', 'finish').status, 'completed');
  const result = cli(dir, 'maintenance', 'closeout', 'finish', 'delivery');
  assert.equal(result.status, 'completed');
  const item = result.batch.items[0];
  assert.equal(item.status, 'processing');
  assert.equal(item.request.effort, 'medium');
  assert.equal(result.presentation.status, 'generated');
  const ready = cli(dir, 'maintenance', 'verification', 'status', result.batch.id, item.request.id);
  assert.equal(ready.status, 'ready');
  return { trial: name, batch: result.batch.id, request: item.request.id, state: ready.status,
    product_summary: result.presentation.summary, display: 'not_observed', paid_model_turns: 0 };
}
