// 用两个实际 ZIP 验证无核心环境的旧版制作、换包和卸载后留存。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import JSZip from 'jszip';

const [previousZip, candidateZip, material] = process.argv.slice(2).map(path => resolve(path));
assert.ok(previousZip && candidateZip && material, '请提供旧版 ZIP、候选 ZIP 和上一轮独立视频材料目录');
const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const previous = await sha(previousZip);
const candidate = await sha(candidateZip);
assert.notEqual(previous, candidate);
assert.equal(candidate, 'b2dde6ca36b19a08936cf91dca888feb2d0fd2211e8466fcab8a75cbe9504098');

const cwd = await mkdtemp(join(tmpdir(), 'OW44-video-upgrade-'));
const host = join(cwd, '.agents/skills');
const installed = join(host, 'manual-video');
const main = join(installed, 'make-video.mjs');
const input = JSON.parse(await readFile(join(material, 'storyboard.json'), 'utf8'));
for (const image of new Set(input.scenes.map(scene => scene.media))) {
  assert.equal(dirname(image), '.');
  await copyFile(join(material, image), join(cwd, image));
}
const coreCheck = process.platform === 'win32'
  ? spawnSync('where.exe', ['ontowick', 'pdocs'], { cwd })
  : spawnSync('sh', ['-c', 'command -v ontowick || command -v pdocs || exit 1'], { cwd });
assert.equal(coreCheck.status, 1, '试验目录使用的 PATH 必须没有核心 CLI');

async function install(archive) {
  const zip = await JSZip.loadAsync(await readFile(archive), { checkCRC32: true });
  for (const member of Object.values(zip.files)) {
    if (member.dir) continue;
    assert.ok(member.name.startsWith('manual-video/') && member.name === member.unsafeOriginalName);
    const file = join(host, member.name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, await member.async('nodebuffer'), { flag: 'wx' });
  }
}

async function build(version) {
  await writeFile(join(cwd, 'storyboard.json'), JSON.stringify({ ...input, version }));
  const result = spawnSync(process.execPath, [main], { cwd, encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  const dir = join(cwd, 'video-output', version);
  const decoded = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', join(dir, 'training.webm'),
    '-f', 'null', '-'], { cwd, encoding: 'utf8', timeout: 60_000 });
  assert.equal(decoded.status, 0, decoded.stderr);
  return dir;
}

async function manifest(dir) {
  const files = (await readdir(dir)).sort();
  return Object.fromEntries(await Promise.all(files.map(async file => [file, await sha(join(dir, file))])));
}

await install(previousZip);
const oldOutput = await build('v1');
const oldFiles = await manifest(oldOutput);
await rename(installed, join(cwd, 'previous-package'));
await install(candidateZip);
const newOutput = await build('v2');
const newFiles = await manifest(newOutput);
assert.deepEqual(await manifest(oldOutput), oldFiles);
await rename(installed, join(cwd, 'uninstalled-package'));
assert.deepEqual(await readdir(host), []);
assert.equal(spawnSync(process.execPath, [main], { cwd }).status, 1);
assert.deepEqual(await manifest(oldOutput), oldFiles);
assert.deepEqual(await manifest(newOutput), newFiles);
assert.ok(!(await readdir(cwd)).includes('.product-docs'));
console.log(JSON.stringify({ platform: process.platform, previous_zip_sha256: previous,
  candidate_zip_sha256: candidate, old_files: oldFiles, new_files: newFiles }, null, 2));
