import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile, access, realpath, readdir } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const repository = fileURLToPath(new URL('../', import.meta.url));
const output = join(repository, 'build/product-docs/candidate', randomUUID());
const stage = join(output, 'package-source');
const consumer = join(output, '干净安装 with spaces');
const metadata = JSON.parse(await readFile(join(repository, 'package.json'), 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const options = { windowsHide: true, timeout: 300000, maxBuffer: 8 * 1024 * 1024 };

async function npmEntry() {
  const candidates = [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), resolve(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  if (process.env.npm_execpath) candidates.unshift(join(dirname(process.env.npm_execpath), 'npm-cli.js'));
  if (process.platform !== 'win32') for (const directory of (process.env.PATH ?? '').split(':')) {
    try { candidates.push(await realpath(join(directory, 'npm'))); } catch { /* 只选择实际可读的 npm 入口。 */ }
  }
  for (const file of candidates) {
    try { await access(file); if (file.endsWith('.js')) return file; } catch { /* 继续查找标准 Node.js 发行位置。 */ }
  }
  throw new Error('无法找到 npm JavaScript 入口');
}
async function run(command, args, cwd) { return execute(command, args, { ...options, cwd }); }

await mkdir(stage, { recursive: true });
await mkdir(consumer, { recursive: true });
for (const file of ['package.json', ...metadata.files]) await cp(join(repository, file), join(stage, file), { recursive: true, errorOnExist: true, force: false });
const traceability = join(stage, 'docs/需求与验收对照.md');
let localEvidenceLinks = 0, immutableSourceLinks = 0;
for (const match of (await readFile(traceability, 'utf8')).matchAll(/\]\(([^)]+)\)/g)) {
  const href = match[1];
  if (href.startsWith('https://github.com/phoben/product-docs/blob/')) {
    assert.match(href, /\/blob\/[0-9a-f]{40}\//, '源码证据须固定到提交，而不是可变分支');
    immutableSourceLinks++; continue;
  }
  if (/^(?:https?:|#)/.test(href)) continue;
  const file = resolve(dirname(traceability), decodeURIComponent(href.split('#')[0]));
  const nested = relative(stage, file);
  assert.ok(!isAbsolute(nested) && nested !== '..' && !nested.startsWith('../') && !nested.startsWith('..\\'), '随包证据不能依赖包外目录');
  await access(file); localEvidenceLinks++;
}
// CI 会在打包前重拍真实截图，示例分镜需引用该步骤当前的已核验素材，而非旧截图编号。
const storyboardPath = join(stage, 'examples/storyboard.json');
const storyboard = JSON.parse(await readFile(storyboardPath, 'utf8'));
const journey = JSON.parse(await readFile(join(stage, 'examples/generated-web/features/requests/journeys/submit.json'), 'utf8'));
const assets = JSON.parse(await readFile(join(stage, 'examples/generated-web/media/assets.json'), 'utf8')).items;
for (const scene of storyboard.scenes) {
  const step = journey.steps.find(step => step.id === scene.step_id);
  const candidates = assets.filter(asset => asset.verification === 'passed' && step?.asset_refs?.includes(asset.id) && asset.step_ids?.includes(scene.step_id));
  assert.equal(candidates.length, 1, '发行样例分镜必须能唯一映射到该步骤的已核验画面');
  scene.asset_id = candidates[0].id;
}
await writeFile(storyboardPath, JSON.stringify(storyboard, null, 2) + '\n');
// 随候选保存主程序的传递版本，避免 npm 安装 tar 包时重新解析出另一套组合。
await cp(join(repository, 'package-lock.json'), join(stage, 'npm-shrinkwrap.json'));
await writeFile(join(stage, 'package.json'), JSON.stringify({ ...metadata, files: [...metadata.files, 'npm-shrinkwrap.json'] }, null, 2) + '\n');
const npm = await npmEntry();
const packed = JSON.parse((await run(process.execPath, [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', output], stage)).stdout)[0];
assert.ok(packed.files.some(file => file.path === 'npm-shrinkwrap.json'));
assert.ok(!packed.files.some(file => /^(?:\.product-docs|node_modules|build)\//.test(file.path)));
const archive = join(output, packed.filename);
await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'product-docs-candidate-consumer', private: true, type: 'module' }, null, 2));
await run(process.execPath, [npm, 'install', '--omit=dev', '--ignore-scripts', '--no-fund', archive], consumer);
const installed = join(consumer, 'node_modules', metadata.name);
const cli = join(installed, 'dist/index.js');
const records = [];
async function pdocs(args, cwd = consumer) {
  const result = await run(process.execPath, [cli, ...args, '--json'], cwd);
  const value = JSON.parse(result.stdout);
  assert.ok(!['blocked', 'failed'].includes(value.status), result.stdout);
  records.push({ args, status: value.status ?? 'completed' });
  return value;
}
async function input(name, value, cwd = consumer) {
  await mkdir(join(cwd, '.product-docs/inputs'), { recursive: true });
  await writeFile(join(cwd, `.product-docs/inputs/${name}.json`), JSON.stringify(value, null, 2));
}
await writeFile(join(consumer, 'AGENTS.md'), '# 原有规则\n保留已有开发规则。\n');
await writeFile(join(consumer, 'CLAUDE.md'), '# 原有规则\n保留已有业务约定。\n');
// 从已安装候选包核对新任务桥接及指南交付，不伪装原生宿主事件。
const checkpointSource = join(consumer, 'checkpoint-source');
await mkdir(checkpointSource);
await writeFile(join(checkpointSource, 'app.js'), 'export const purpose = "候选任务检查点样例";\n');
await input('init', { hosts: ['codex', 'claude'], sources: ['checkpoint-source'], hooks: false });
const initialized = await pdocs(['init', '--yes']);
assert.deepEqual(initialized.registered_platforms, ['codex', 'claude']);
await access(join(consumer, '.product-docs/checkpoint-guide.md'));
const checkpointTask = await pdocs(['run', 'create']);
assert.deepEqual((await pdocs(['checkpoint', 'show'])).pending_runs, [checkpointTask.run_id]);
await cp(join(installed, 'examples/minimal'), checkpointTask.task.allowed_output, { recursive: true });
async function stampCheckpointDraft(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) await stampCheckpointDraft(file);
    else if (entry.name.endsWith('.json')) await writeFile(file, (await readFile(file, 'utf8'))
      .replaceAll('source_00000000-0000-4000-8000-000000000001', checkpointTask.source.source_id)
      .replaceAll('fixture-v1', checkpointTask.source.snapshot_id));
  }
}
await stampCheckpointDraft(checkpointTask.task.allowed_output);
await pdocs(['run', 'submit', checkpointTask.run_id]);
assert.deepEqual((await pdocs(['checkpoint', 'show'])).pending_runs, []);
await pdocs(['init', '--yes']);
// 仅验证安装包的配置事务，不启动原生宿主，不生成或修改任何真实信任记录。
for (const host of ['codex', 'claude']) {
  const sample = join(consumer, 'hook-fixture', host);
  await input('init', { hosts: [host], hooks: true }, sample);
  await pdocs(['init', '--yes'], sample);
  const hooks = await pdocs(['hooks', 'install'], sample);
  assert.equal(hooks.results[0].native_verification, 'not_verified');
  await pdocs(['hooks', 'install'], sample);
  await pdocs(['hooks', 'remove'], sample);
  await assert.rejects(access(join(sample, host === 'codex' ? '.codex/hooks.json' : '.claude/settings.json')));
}
await cp(join(installed, 'examples/generated-web'), join(consumer, 'docs/product'), { recursive: true });
await pdocs(['validate']);
const docs = join(consumer, 'docs/product');
const catalogBefore = await readFile(join(docs, 'catalog.json'));
const assetsBefore = await readFile(join(docs, 'media/assets.json'));
const assetIndex = JSON.parse(assetsBefore.toString('utf8')).items;
const mediaBefore = Object.fromEntries(await Promise.all(assetIndex.map(async asset => [asset.file, hash(await readFile(join(docs, asset.file)))])));
const manifest = JSON.parse(await readFile(join(docs, 'manifest.json'), 'utf8'));
const target = Object.fromEntries(manifest.sources.map(source => [source.source_id, source.version]));
const scopeId = JSON.parse(await readFile(join(docs, 'features/requests/feature.json'), 'utf8')).id;
const baseline = join(docs, 'provenance/baselines', Buffer.from('README.md').toString('hex') + '.baseline');
const humanNote = '\n人工补充（候选验收）：保留这段说明。\n';
await writeFile(join(docs, 'README.md'), (await readFile(join(docs, 'README.md'), 'utf8')) + humanNote);
const rounds = [];
for (const [index, from, to] of [
  [1, '员工填写申请并提交，成功后等待主管审批。', '员工填写申请并提交；提交成功后等待主管审批。'],
  [2, '员工填写申请并提交；提交成功后等待主管审批。', '员工填写申请并提交；提交成功后，由主管处理审批。'],
]) {
  const state = JSON.parse(await readFile(join(docs, 'maintenance.json'), 'utf8'));
  const base = await readFile(baseline, 'utf8');
  assert.ok(base.includes(from), '候选维护样例缺少预期的原有说明');
  const proposed = base.replace(from, to);
  await input('update', { baseRevision: state.revision, scopeId, changeId: `candidate-copyedit-${index}`, target, files: [{ path: 'README.md', base, proposed }] });
  const updated = await pdocs(['update']);
  await pdocs(['validate']);
  const current = await readFile(join(docs, 'README.md'), 'utf8');
  assert.ok(current.includes(humanNote) && current.includes(to));
  assert.equal(await readFile(baseline, 'utf8'), proposed);
  assert.deepEqual(await readFile(join(docs, 'catalog.json')), catalogBefore);
  assert.deepEqual(await readFile(join(docs, 'media/assets.json')), assetsBefore);
  for (const [file, expected] of Object.entries(mediaBefore)) assert.equal(hash(await readFile(join(docs, file))), expected);
  rounds.push({ round: index, update_id: updated.update_id, revision: updated.revision, body_sha256: hash(Buffer.from(current)), baseline_advanced: true, human_note_preserved: true, identities_and_assets_unchanged: true });
}
await pdocs(['deps', 'prepare', 'site']);
const shared = await readFile(join(consumer, 'product-docs.lock.json'), 'utf8');
await pdocs(['upgrade']);
assert.equal(await readFile(join(consumer, 'product-docs.lock.json'), 'utf8'), shared);
const products = [];
await cp(join(installed, 'examples/course.json'), join(consumer, '.product-docs/inputs/course.json'));
await cp(join(installed, 'examples/storyboard.json'), join(consumer, '.product-docs/inputs/storyboard.json'));
for (const [format, args, name] of [
  ['html', [], 'index.html'], ['pdf', [], 'manual.pdf'],
  ['pptx', [], 'training.pptx'],
  ['video', [], 'training.webm'],
]) {
  const result = await pdocs(['build', '--format', format, ...args]);
  const bytes = await readFile(join(result.output, name));
  assert.ok(bytes.length > 1000, `${format} 为空或异常`);
  products.push({ format, file: join(result.output, name), bytes: bytes.length, sha256: hash(bytes), renderer: result.publication.renderer });
}
await input('uninstall', { hosts: ['claude'] });
const partiallyRemoved = await pdocs(['uninstall', '--yes']);
assert.deepEqual(partiallyRemoved.registered_platforms, ['codex']);
await pdocs(['upgrade']);
await input('uninstall', { hosts: ['codex'] });
await pdocs(['uninstall', '--yes']);
assert.equal(await readFile(join(consumer, 'product-docs.lock.json'), 'utf8'), shared);
assert.match(await readFile(join(consumer, 'AGENTS.md'), 'utf8'), /保留已有开发规则/);
assert.match(await readFile(join(consumer, 'CLAUDE.md'), 'utf8'), /保留已有业务约定/);
await access(join(consumer, 'docs/product/manifest.json'));
const result = { schema_version: '1.0', status: 'passed', platform: process.platform, node: process.version, package: metadata.name,
  archive, archive_sha256: hash(await readFile(archive)), installed_cli: cli, shrinkwrap_included: true, task_checkpoints: { run_id: checkpointTask.run_id, created_pending: true, submitted_removed: true, installed_guide_present: true, native_host_started: false }, traceability_links: { local_checked: localEvidenceLinks, immutable_source_links: immutableSourceLinks }, example_storyboard_checked: true, maintenance_rounds: rounds, maintenance_scope: '固定同一来源版本的两轮纯文案维护，源码版本差异另由来源与更新验收覆盖', records, products,
  limitations: ['本检查不在 CI 中调用模型或模拟宿主信任审核', 'Remotion 可选组合由单独的真实运行检查验收'] };
await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
