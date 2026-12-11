import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, cp, readdir, lstat, readlink, access } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareEnvironment, adoptExternalEnvironment } from '../src/dependencies/environments.ts';
import { sitePython, probeInstalledSiteEnvironment, probeSiteEnvironment } from '../src/dependencies/site.ts';
import { remotionPackage, probeInstalledRemotionEnvironment, probeRemotionEnvironment } from '../src/dependencies/remotion.ts';
import { activeRuntimeProject, manageRuntimeCapability, prepareRuntimeCapability } from '../src/dependencies/runtime.ts';
import { buildSite } from '../src/adapters/renderers/site.ts';
import { buildRemotionVideo } from '../src/adapters/renderers/remotion.ts';

const execute = promisify(execFile);
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const real = process.env.RUN_HISTORICAL_RUNTIME_TEST === '1';
const options = { windowsHide: true, timeout: 300000, maxBuffer: 4 * 1024 * 1024 };

/** 不忽略缓存或作业，比较借用环境全部文件字节、链接和目录。 */
async function fullTreeHash(root: string) {
  const digest = createHash('sha256');
  async function visit(directory: string, prefix: string) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const path = join(directory, entry.name), name = `${prefix}/${entry.name}`, info = await lstat(path);
      if (info.isSymbolicLink()) digest.update(JSON.stringify([name, 'link', await readlink(path)]));
      else if (info.isDirectory()) { digest.update(JSON.stringify([name, 'directory'])); await visit(path, name); }
      else digest.update(JSON.stringify([name, 'file', sha(await readFile(path))]));
    }
  }
  await visit(root, '');
  return digest.digest('hex');
}

test('历史外部环境缺少自身锁时明确受阻，不借用当前配方证明历史', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs historical missing '));
  try {
    assert.equal((await probeInstalledSiteEnvironment(root)).status, 'blocked');
    assert.equal((await probeInstalledRemotionEnvironment(root)).status, 'blocked');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('首次准备留下事务而尚无当前代时，渲染选择也必须先恢复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs historical pending '));
  try {
    const base = join(root, '.product-docs/dependencies/environments/site');
    await mkdir(base, { recursive: true });
    await writeFile(join(base, 'transaction.json'), '{}');
    await assert.rejects(activeRuntimeProject(root, 'site'), /未恢复事务/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('真实MkDocs 1.6.0到1.6.1升级后回退，所选旧代实际构建并记录版本', { skip: !real ? '设置 RUN_HISTORICAL_RUNTIME_TEST=1 后从官方源实际安装并构建' : false, timeout: 600000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs historical site '));
  try {
    const input = join(root, 'historical.in'), sourceLock = join(root, 'historical-site.txt');
    await writeFile(input, 'mkdocs==1.6.0\n');
    await execute('uv', ['pip', 'compile', input, '--generate-hashes', '--index-url', 'https://pypi.org/simple', '--output-file', sourceLock], options);
    const old = await prepareEnvironment(root, 'site', {
      version: '1.6.0', lock_hash: sha(await readFile(sourceLock, 'utf8')), probe: probeInstalledSiteEnvironment,
      build: async generation => {
        const tools = join(generation, '.product-docs/tools');
        await mkdir(tools, { recursive: true });
        const lock = join(tools, 'site-requirements.txt');
        await cp(sourceLock, lock);
        await execute('uv', ['venv', '--python', 'python', join(tools, 'site')], options);
        await execute('uv', ['pip', 'sync', '--python', sitePython(generation), '--require-hashes', '--index-url', 'https://pypi.org/simple', lock], options);
      },
    });
    assert.equal((await probeSiteEnvironment(old.current!.project_root)).status, 'blocked');
    assert.equal((await buildSite(root, resolve('examples/minimal'))).publication.renderer, 'mkdocs-1.6.0');
    const upgraded = await manageRuntimeCapability(root, 'site', 'upgrade');
    assert.equal(upgraded.current!.version, '1.6.1');
    assert.equal((await buildSite(root, resolve('examples/minimal'))).publication.renderer, 'mkdocs-1.6.1');
    const rolled = await manageRuntimeCapability(root, 'site', 'rollback');
    assert.equal(rolled.current!.generation, old.current!.generation);
    const preparedAgain = await prepareRuntimeCapability(root, 'site');
    assert.equal(preparedAgain.environment.current!.generation, old.current!.generation);
    assert.equal(preparedAgain.version, '1.6.0');
    const built = await buildSite(root, resolve('examples/minimal'));
    assert.equal(built.publication.renderer, 'mkdocs-1.6.0');
    assert.match(await readFile(join(built.output, 'index.html'), 'utf8'), /申请管理/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('真实Remotion 4.0.548到4.0.549升级回退后渲染一秒视频', { skip: !real ? '设置 RUN_HISTORICAL_RUNTIME_TEST=1 后实际安装SDK，需要已有官方技能种子' : false, timeout: 1200000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs historical remotion '));
  try {
    // 只读复用已验证官方技能；SDK在每个最终代目录从官方源实际安装。
    const seed = await activeRuntimeProject(process.cwd(), 'remotion');
    const seedRecord = JSON.parse(await readFile(join(seed, '.product-docs/tools/remotion/prepared.json'), 'utf8'));
    const candidate = join(root, 'candidate');
    await mkdir(candidate);
    const dependencies = { ...remotionPackage.dependencies, '@remotion/bundler': '4.0.548', '@remotion/renderer': '4.0.548', remotion: '4.0.548' };
    const npm = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    await writeFile(join(candidate, 'package.json'), JSON.stringify({ ...remotionPackage, dependencies }, null, 2));
    await execute(process.execPath, [npm, 'install', '--package-lock-only', '--ignore-scripts', '--no-fund', '--registry=https://registry.npmjs.org'], { ...options, cwd: candidate });
    const candidateLock = await readFile(join(candidate, 'package-lock.json'), 'utf8');
    const old = await prepareEnvironment(root, 'remotion', {
      version: '4.0.548', lock_hash: sha(candidateLock), probe: probeInstalledRemotionEnvironment,
      build: async generation => {
        const runtime = join(generation, '.product-docs/tools/remotion');
        await mkdir(runtime, { recursive: true });
        await cp(join(candidate, 'package.json'), join(runtime, 'package.json'));
        await writeFile(join(runtime, 'package-lock.json'), candidateLock);
        await execute(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-fund', '--registry=https://registry.npmjs.org'], { ...options, cwd: runtime });
        await cp(join(seed, '.product-docs/remotion-host'), join(generation, '.product-docs/remotion-host'), { recursive: true });
        const lock = await readFile(join(runtime, 'package-lock.json'), 'utf8');
        await writeFile(join(runtime, 'prepared.json'), JSON.stringify({ ...seedRecord, runtime, version: '4.0.548', package_lock_sha256: sha(lock),
          official_skill: { ...seedRecord.official_skill, skill_file: join(generation, '.product-docs/remotion-host/.agents/skills/remotion-best-practices/SKILL.md') } }));
      },
    });
    assert.equal((await probeRemotionEnvironment(old.current!.project_root)).status, 'blocked');
    const board = JSON.parse(await readFile('examples/storyboard.json', 'utf8'));
    board.scenes[0].duration_seconds = 1;
    async function borrowedRender(generation: string, version: string) {
      const consumer = join(root, `borrowed-${version}`);
      await mkdir(consumer);
      await adoptExternalEnvironment(consumer, 'remotion', { root: generation, version, probe: probeInstalledRemotionEnvironment });
      const before = await fullTreeHash(generation);
      await assert.rejects(buildRemotionVideo(consumer, 'examples/generated-web', board, { browserExecutable: join(consumer, '不存在的浏览器') }), /不会在借用环境自动下载/);
      const result = await buildRemotionVideo(consumer, 'examples/generated-web', board);
      assert.equal(result.publication.renderer, `remotion-${version}`);
      assert.equal(await fullTreeHash(generation), before, '真实借用渲染不得新增、更改或删除SDK环境文件');
      await assert.rejects(access(join(generation, '.product-docs/tools/remotion/jobs')));
      const jobs = await readdir(join(consumer, '.product-docs/render-jobs/remotion'));
      assert.equal(jobs.length, 1);
      await access(join(consumer, '.product-docs/render-jobs/remotion', jobs[0], 'render.mjs'));
    }
    const first = await buildRemotionVideo(root, 'examples/generated-web', board);
    assert.equal(first.publication.renderer, 'remotion-4.0.548');
    await borrowedRender(old.current!.project_root, '4.0.548');
    const upgraded = await manageRuntimeCapability(root, 'remotion', 'upgrade', { licenseUse: 'individual-research' });
    assert.equal(upgraded.current!.version, '4.0.549');
    assert.equal((await buildRemotionVideo(root, 'examples/generated-web', board)).publication.renderer, 'remotion-4.0.549');
    await borrowedRender(upgraded.current!.project_root, '4.0.549');
    await manageRuntimeCapability(root, 'remotion', 'rollback');
    const result = await buildRemotionVideo(root, 'examples/generated-web', board);
    assert.equal(result.publication.renderer, 'remotion-4.0.548');
    assert.equal(result.publication.official_skill_commit, seedRecord.official_skill.commit);
    assert.equal(result.publication.duration_in_frames, 30);
    assert.ok((await readFile(join(result.output, 'training.mp4'))).length > 1000);
  } finally { await rm(root, { recursive: true, force: true }); }
});
