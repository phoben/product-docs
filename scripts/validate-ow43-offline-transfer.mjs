import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(import.meta.url);
const ProjectPackage = 'product-docs-workspace';
const candidateFile = 'archives/candidate.tgz';
const registryPackages = ['ajv', 'fast-deep-equal', 'fast-uri', 'json-schema-traverse', 'require-from-string'];
const claimId = 'claim_eb128569-8afa-4d77-8fea-d6f47126a08f';
const inputCode = 'project/app/request.js';
const projectFiles = [inputCode, 'project/agreement.md', 'project/knowledge.json', 'project/task.json', 'project/product-docs.lock.json'];
const staticFiles = ['package.json', 'package-lock.json', 'validate-ow43-offline-transfer.mjs', ...projectFiles];
const jsonBytes = data => JSON.stringify(data, null, 2) + '\n';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const integrity = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const json = path => readFile(path, 'utf8').then(JSON.parse);
const missing = path => assert.rejects(access(path), { code: 'ENOENT' });

function execute(command, args, { expectedExit = 0, ...options } = {}) {
  const result = spawnSync(command, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 60000, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, expectedExit, (result.stderr?.length ? result.stderr : result.stdout)?.toString());
  return result.stdout;
}

function member(archive, path) {
  return execute('tar', ['-xOf', archive, path]);
}

function archiveFiles(lock) {
  return registryPackages.map(name => {
    const version = lock.packages['node_modules/' + name].version;
    assert.match(version, /^\d+\.\d+\.\d+$/);
    return `archives/${name}-${version}.tgz`;
  });
}

function privateMarkers(bytes) {
  return /[A-Z]:[/\\]+(?:Users|Develop|ow43-finish-temp)[/\\]|\/home\/[^\s/]+\/|-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{25}/i.test(bytes.toString('utf8'));
}

async function build(candidate, candidateSha, dependencyDir, output) {
  assert.match(candidateSha, /^[a-f0-9]{64}$/);
  const bytes = await readFile(candidate);
  assert.equal(sha(bytes), candidateSha);
  const shrinkwrap = JSON.parse(member(candidate, 'package/npm-shrinkwrap.json'));
  const sourceRoot = resolve(dirname(launcher), '..');
  const locked = shrinkwrap.packages;
  const runtime = registryPackages.map(name => 'node_modules/' + name);
  assert.deepEqual(Object.keys(locked).filter(key => key && !locked[key].dev).sort(), [...runtime].sort());
  const metadata = { name: 'ow43-offline-receiver', version: '1.0.0', private: true, dependencies: { [ProjectPackage]: 'file:' + candidateFile } };
  const lock = { name: metadata.name, version: metadata.version, lockfileVersion: 3, requires: true, packages: {
    '': { name: metadata.name, version: metadata.version, dependencies: metadata.dependencies },
    ['node_modules/' + ProjectPackage]: { version: locked[''].version, resolved: 'file:' + candidateFile,
      integrity: integrity(bytes), dependencies: locked[''].dependencies, bin: locked[''].bin },
  } };
  const dependencyList = {};
  for (const key of runtime) lock.packages[key] = { ...locked[key] };
  const dependencies = archiveFiles(lock);
  const stage = await mkdtemp(join(dirname(output), 'ow43-stage-'));
  await mkdir(join(stage, 'project/app'), { recursive: true });
  await mkdir(join(stage, 'archives'));
  for (const [index, path] of dependencies.entries()) {
    const name = registryPackages[index];
    const item = lock.packages['node_modules/' + name];
    const input = join(dependencyDir, basename(path));
    const archive = await readFile(input);
    assert.equal(integrity(archive), item.integrity, name);
    const metadata = JSON.parse(member(input, 'package/package.json'));
    assert.equal(metadata.name, name);
    assert.equal(metadata.version, item.version);
    assert.ok(['MIT', 'BSD-3-Clause'].includes(metadata.license));
    const entries = execute('tar', ['-tf', input]).toString().trim().split(/\r?\n/);
    assert.ok(entries.some(entry => /^package\/(?:LICEN[CS]E)(?:\..+)?$/i.test(entry)));
    dependencyList[name] = { version: item.version, license: metadata.license, npm_integrity: item.integrity };
    item.resolved = 'file:' + path;
    await writeFile(join(stage, path), archive);
  }
  await writeFile(join(stage, 'package.json'), jsonBytes(metadata));
  await writeFile(join(stage, 'package-lock.json'), jsonBytes(lock));
  await cp(launcher, join(stage, 'validate-ow43-offline-transfer.mjs'));
  await cp(join(sourceRoot, 'fixtures/ow-03/agreement.md'), join(stage, 'project/agreement.md'));
  await cp(join(sourceRoot, 'fixtures/ow-03/warehouse.json'), join(stage, 'project/knowledge.json'));
  await writeFile(join(stage, inputCode), 'export const requestPurpose = "合成接收任务";\n');
  await writeFile(join(stage, 'project/task.json'), jsonBytes({ label: '核对样例收货约定', source: 'app', claim: claimId }));
  await writeFile(join(stage, 'project/product-docs.lock.json'), jsonBytes({ schema_version: '1.0', capabilities: [], dependencies: [] }));
  const files = {};
  for (const path of [...staticFiles, ...dependencies]) {
    const content = await readFile(join(stage, path));
    if (path.startsWith('project/') || path === 'package-lock.json') assert.ok(!privateMarkers(content), path);
    files[path] = sha(content);
  }
  await writeFile(join(stage, 'manifest.json'), jsonBytes({
    schema_version: '1.0', scope: '公开合成资料与离线复验，候选另行提供', candidate_sha256: candidateSha,
    candidate_included: false, dependencies: dependencyList, source_files: [inputCode, 'project/agreement.md'],
    no_source_cache: true, files,
  }));
  await missing(output);
  // 统一归档所有者，避免 GNU tar 把本机账户名写入归档头。
  const tarVersion = execute('tar', ['--version']).toString();
  const owner = tarVersion.includes('bsdtar') ? ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root']
    : ['--owner=0', '--group=0', '--numeric-owner'];
  execute('tar', ['-cf', output, '--format', 'ustar', ...owner, '-C', stage, 'manifest.json', ...Object.keys(files)]);
  console.log(JSON.stringify({ status: 'prepared', archive_sha256: sha(await readFile(output)),
    manifest_sha256: sha(await readFile(join(stage, 'manifest.json'))), files: Object.keys(files).length }));
}

async function receive(archive, expectedSha, candidate, npm, directory) {
  assert.match(expectedSha, /^[a-f0-9]{64}$/);
  assert.equal(sha(await readFile(archive)), expectedSha, '移交归档摘要不匹配');
  const manifestBytes = member(archive, 'manifest.json');
  const manifest = JSON.parse(manifestBytes);
  const candidateSha = manifest.candidate_sha256;
  assert.match(candidateSha, /^[a-f0-9]{64}$/);
  assert.equal(sha(await readFile(candidate)), candidateSha, '候选归档摘要不匹配');
  assert.equal(manifest.candidate_included, false);
  const lockBytes = member(archive, 'package-lock.json');
  const lock = JSON.parse(lockBytes);
  const dependencies = archiveFiles(lock);
  const files = [...staticFiles, ...dependencies].sort();
  assert.deepEqual(Object.keys(manifest.files).sort(), files);
  const entries = execute('tar', ['-tf', archive]).toString().trim().split(/\r?\n/).sort();
  assert.deepEqual(entries, [...files, 'manifest.json'].sort());
  await mkdir(directory);
  // 只读取白名单成员并写入新目录，不让 tar 在目标机解释归档中的路径或链接。
  for (const path of files) {
    const bytes = member(archive, path);
    assert.equal(sha(bytes), manifest.files[path], path);
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), bytes, { flag: 'wx' });
  }
  await cp(candidate, join(directory, candidateFile));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm_config_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
  const userConfig = join(directory, 'empty-user-npmrc');
  const globalConfig = join(directory, 'empty-global-npmrc');
  await writeFile(userConfig, '');
  await writeFile(globalConfig, '');
  const npmArgs = [npm, 'ci', '--offline', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--cache', join(directory, 'new-npm-cache'),
    '--userconfig', userConfig, '--globalconfig', globalConfig];
  await missing(join(directory, 'new-npm-cache'));
  execute(process.execPath, npmArgs, { cwd: directory, env });
  assert.deepEqual(await readFile(join(directory, 'package-lock.json')), lockBytes);

  const project = join(directory, 'project');
  const entry = join(directory, 'node_modules', ProjectPackage, 'dist/index.js');
  const cache = join(project, '.product-docs/cache');
  const invoke = (args, expectedExit) => JSON.parse(execute(process.execPath, [entry, ...args, '--json'], { cwd: project, env, expectedExit }));
  const cli = (...args) => invoke(args);
  await missing(cache);
  await missing(join(project, '.product-docs/runs'));
  const recipe = await json(join(project, 'task.json'));
  assert.equal(recipe.source, 'app');
  assert.equal(recipe.claim, claimId);
  await mkdir(join(project, '.product-docs/inputs'), { recursive: true });
  await writeFile(join(project, '.product-docs/inputs/init.json'), jsonBytes({ hosts: ['codex'], sources: ['app'], hooks: false }));
  assert.equal(cli('init', '--yes').status, 'completed');
  await cp(join(project, 'knowledge.json'), join(project, '.product-docs/inputs/knowledge.json'));
  cli('knowledge', 'save');
  const created = cli('run', 'create');
  assert.equal(created.status, 'needs_agent');
  assert.deepEqual(cli('checkpoint', 'show').pending_runs, [created.run_id]);
  const resumed = cli('run', 'resume', created.run_id);
  assert.deepEqual([resumed.run_id, resumed.status], [created.run_id, 'needs_agent']);
  const codePath = join(directory, inputCode);
  const originalCode = await readFile(codePath);
  await writeFile(codePath, 'export const changed = true;\n');
  assert.equal(invoke(['run', 'resume', created.run_id], 1).status, 'blocked');
  await writeFile(codePath, originalCode);
  const recovered = cli('run', 'resume', created.run_id);
  assert.deepEqual([recovered.run_id, recovered.status, recovered.source.snapshot_id],
    [created.run_id, 'needs_agent', created.source.snapshot_id]);
  const readClaim = () => {
    const record = cli('search', claimId).results[0].record;
    assert.equal(record.id, claimId);
    return record;
  };
  assert.equal(cli('knowledge', 'rebuild-index').index.status, 'ready');
  const before = readClaim();
  await rename(join(cache, 'knowledge.sqlite'), join(directory, 'receiver-index-before-rebuild.sqlite'));
  assert.deepEqual(readClaim(), before);
  assert.equal(cli('knowledge', 'rebuild-index').index.status, 'ready');
  assert.deepEqual(readClaim(), before);
  assert.deepEqual(cli('checkpoint', 'show').pending_runs, [created.run_id]);
  await missing(join(project, '.codex/hooks.json'));
  assert.equal(sha(await readFile(join(directory, 'project/product-docs.lock.json'))), manifest.files['project/product-docs.lock.json']);
  console.log(JSON.stringify({ status: 'passed', platform: process.platform, node: process.version,
    archive_sha256: expectedSha, manifest_sha256: sha(manifestBytes), verified_files: files.length,
    candidate_sha256: candidateSha, installed_offline_from_empty_cache: true, receiver_created_then_resumed_same_task: true,
    source_change_blocked_and_restore_resumed: true, index_rebuilt: 'ready', claim_unchanged: true, model_turns: 0 }));
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'build' && args.length === 4) {
  const [candidate, candidateSha, dependencies, output] = args;
  await build(resolve(candidate), candidateSha, resolve(dependencies), resolve(output));
}
else if (mode === 'receive' && args.length === 5) {
  const [archive, sha, candidate, npmCli, dir] = args;
  await receive(resolve(archive), sha, resolve(candidate), resolve(npmCli), resolve(dir));
} else assert.fail('用法：build <候选包> <候选 SHA-256> <公开依赖包目录> <输出.tar> 或 receive <移交.tar> <移交 SHA-256> <候选包> <npm-cli.js> <新接收目录>');
