import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile, access, realpath, readdir } from 'node:fs/promises';
import { delimiter, dirname, join, resolve, relative, isAbsolute } from 'node:path';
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
const npmVersion = (await run(process.execPath, [npm, '--version'], stage)).stdout.trim();
const packed = JSON.parse((await run(process.execPath, [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', output], stage)).stdout)[0];
assert.ok(packed.files.some(file => file.path === 'npm-shrinkwrap.json'));
assert.ok(!packed.files.some(file => /^(?:\.product-docs|node_modules|build)\//.test(file.path)));
const archive = join(output, packed.filename);
await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'product-docs-candidate-consumer', private: true, type: 'module' }, null, 2));
await run(process.execPath, [npm, 'install', '--omit=dev', '--ignore-scripts', '--no-fund', archive], consumer);
const installed = join(consumer, 'node_modules', metadata.name);
const cli = join(installed, 'dist/index.js');
const shrinkwrap = JSON.parse(await readFile(join(installed, 'npm-shrinkwrap.json'), 'utf8'));
assert.deepEqual(shrinkwrap.packages[''].bin, metadata.bin);
for (const name of ['playwright', 'playwright-core', 'pptxgenjs']) {
  await assert.rejects(access(join(consumer, 'node_modules', name)), { code: 'ENOENT' });
  await assert.rejects(access(join(installed, 'node_modules', name)), { code: 'ENOENT' });
}
const binDirectory = join(consumer, 'node_modules/.bin');
const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
async function installedCommand(name, args, cwd = consumer) {
  const windows = process.platform === 'win32';
  const launcher = windows ? `${name}.cmd` : name;
  const entry = join(binDirectory, launcher);
  await access(entry);
  if (!windows) return run(entry, args, cwd);
  // Windows 的 npm 入口是批处理文件。这里只传固定的命令及参数，不把项目路径拼进命令。
  const env = { ...process.env, [pathKey]: `${binDirectory}${delimiter}${process.env[pathKey] ?? ''}` };
  return execute(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', launcher, ...args], { ...options, cwd, env });
}
const help = await installedCommand('ontowick', ['--help']);
assert.match(help.stdout, /^用法：ontowick <命令>（兼容入口：pdocs）/);
assert.equal((await installedCommand('pdocs', ['--help'])).stdout, help.stdout);
async function assertBlockedDoctor(name, cwd = consumer) {
  await assert.rejects(installedCommand(name, ['doctor', '--json'], cwd), error => {
    const diagnosis = JSON.parse(error.stdout);
    assert.equal(error.code, 1);
    assert.equal(error.stderr, '');
    assert.equal(diagnosis.status, 'blocked');
    assert.deepEqual(diagnosis.registered_platforms, []);
    assert.ok(diagnosis.issues.includes('尚未初始化项目'));
    assert.ok(diagnosis.issues.includes('缺少本机安装归属记录'));
    return true;
  });
}
await assertBlockedDoctor('ontowick');
await assertBlockedDoctor('pdocs');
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
const initialized = JSON.parse((await installedCommand('ontowick', ['init', '--yes', '--json'])).stdout);
assert.equal(initialized.status, 'completed');
assert.deepEqual(initialized.registered_platforms, ['codex', 'claude']);
const artifacts = [...new Set([...initialized.artifacts, 'product-docs.lock.json'])];
const installedBytes = await Promise.all(artifacts.map(file => readFile(join(consumer, file))));
const legacyInit = JSON.parse((await installedCommand('pdocs', ['init', '--yes', '--json'])).stdout);
assert.equal(legacyInit.status, 'completed');
assert.deepEqual(legacyInit.registered_platforms, ['codex', 'claude']);
const legacyDiagnosis = JSON.parse((await installedCommand('pdocs', ['doctor', '--json'])).stdout);
assert.equal(legacyDiagnosis.status, 'completed');
assert.deepEqual(legacyDiagnosis.registered_platforms, ['codex', 'claude']);
assert.deepEqual(JSON.parse((await installedCommand('ontowick', ['doctor', '--json'])).stdout), legacyDiagnosis);
const child = join(consumer, '未初始化的子目录');
await mkdir(child);
await assertBlockedDoctor('pdocs', child);
await assert.rejects(installedCommand('pdocs', ['init', '--yes', '--json'], child), error => {
  assert.equal(error.code, 1);
  assert.equal(error.stdout, '');
  const failure = JSON.parse(error.stderr);
  assert.match(failure.message, /inputs\/init.json/);
  assert.equal(failure.status, 'blocked');
  assert.equal(failure.code, 'PDOCS_COMMAND_FAILED');
  return true;
});
assert.deepEqual(await readdir(child), []);
assert.deepEqual(await Promise.all(artifacts.map(file => readFile(join(consumer, file)))), installedBytes);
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
// 仅验证安装包的配置事务，不启动原生宿主，不生成或修改任何真实信任记录。
for (const host of ['codex', 'claude']) {
  const sample = join(consumer, 'hook-fixture', host);
  await input('init', { hosts: [host], hooks: true }, sample);
  await pdocs(['init', '--yes'], sample);
  const hooks = await pdocs(['hooks', 'install'], sample);
  assert.equal(hooks.native_verification, 'not_verified');
  if (host === 'codex') {
    // 回放旧安装的绝对入口、归属参数及 stdin 事件协议。
    const replay = spawnSync(process.execPath, [cli, 'hook', '--owner', 'product-docs'], {
      ...options, cwd: sample, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'candidate-replay', cwd: sample }),
    });
    assert.ifError(replay.error);
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(JSON.parse(replay.stdout), { continue: true });
    const callback = await readFile(join(sample, 'docs/product/provenance/hooks/native-events.jsonl'), 'utf8');
    assert.equal(JSON.parse(callback).session_id, 'candidate-replay');
  }
  await pdocs(['hooks', 'install'], sample);
  await pdocs(['hooks', 'remove'], sample);
  await assert.rejects(access(join(sample, host === 'codex' ? '.codex/hooks.json' : '.claude/settings.json')));
}
// 先验收纯核心，再为成品验证显式准备同版本的制作依赖。
await run(process.execPath, [npm, 'install', '--save-exact', '--ignore-scripts', '--no-fund',
  `playwright@${metadata.devDependencies.playwright}`, `pptxgenjs@${metadata.devDependencies.pptxgenjs}`], consumer);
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
const result = { schema_version: '1.0', status: 'passed', platform: process.platform, node: process.version, npm: npmVersion, package: metadata.name, package_version: metadata.version,
  cli_compatibility: { commands: ['ontowick', 'pdocs'], help: 'shared', clean_doctor_exit: 1, initialized_doctor_exit: 0, child_init_without_input_exit: 1,
    repeated_init_assets_identical: true, child_and_parent_assets_preserved: true, legacy_hook_replayed: true, native_host_started: false },
  archive, archive_sha256: hash(await readFile(archive)), installed_cli: cli, shrinkwrap_included: true, task_checkpoints: { run_id: checkpointTask.run_id, created_pending: true, submitted_removed: true, installed_guide_present: true, native_host_started: false }, traceability_links: { local_checked: localEvidenceLinks, immutable_source_links: immutableSourceLinks }, example_storyboard_checked: true, maintenance_rounds: rounds, maintenance_scope: '固定同一来源版本的两轮纯文案维护，源码版本差异另由来源与更新验收覆盖', records, products,
  limitations: ['本检查不在 CI 中调用模型或模拟宿主信任审核', 'Remotion 可选组合由单独的真实运行检查验收'] };
await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
