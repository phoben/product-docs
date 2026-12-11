import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile, access, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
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
async function pdocs(args) {
  const result = await run(process.execPath, [cli, ...args, '--json'], consumer);
  const value = JSON.parse(result.stdout);
  assert.ok(!['blocked', 'failed'].includes(value.status), result.stdout);
  records.push({ args, status: value.status ?? 'completed' });
  return value;
}
await writeFile(join(consumer, 'AGENTS.md'), '# 原有规则\n保留已有开发规则。\n');
await writeFile(join(consumer, 'CLAUDE.md'), '# 原有规则\n保留已有业务约定。\n');
await pdocs(['init', '.', '--host', 'codex']);
await pdocs(['init', '.', '--host', 'claude']);
await pdocs(['init', '.', '--host', 'codex']);
await cp(join(installed, 'examples/generated-web'), join(consumer, 'docs/product'), { recursive: true });
await pdocs(['validate', 'docs/product']);
await pdocs(['deps', 'prepare', 'site']);
const shared = await readFile(join(consumer, 'product-docs.lock.json'), 'utf8');
await pdocs(['upgrade', '.']);
assert.equal(await readFile(join(consumer, 'product-docs.lock.json'), 'utf8'), shared);
const products = [];
for (const [format, args, name] of [
  ['html', [], 'index.html'], ['pdf', [], 'manual.pdf'],
  ['pptx', ['--course', join(installed, 'examples/course.json')], 'training.pptx'],
  ['video', ['--storyboard', join(installed, 'examples/storyboard.json')], 'training.webm'],
]) {
  const result = await pdocs(['build', '--package', 'docs/product', '--format', format, ...args]);
  const bytes = await readFile(join(result.output, name));
  assert.ok(bytes.length > 1000, `${format} 为空或异常`);
  products.push({ format, file: join(result.output, name), bytes: bytes.length, sha256: hash(bytes), renderer: result.publication.renderer });
}
await pdocs(['uninstall', '.']);
assert.equal(await readFile(join(consumer, 'product-docs.lock.json'), 'utf8'), shared);
assert.match(await readFile(join(consumer, 'AGENTS.md'), 'utf8'), /保留已有开发规则/);
assert.match(await readFile(join(consumer, 'CLAUDE.md'), 'utf8'), /保留已有业务约定/);
await access(join(consumer, 'docs/product/manifest.json'));
const result = { schema_version: '1.0', status: 'passed', platform: process.platform, node: process.version, package: metadata.name,
  archive, archive_sha256: hash(await readFile(archive)), installed_cli: cli, shrinkwrap_included: true, records, products,
  limitations: ['本检查不在 CI 中调用模型或模拟宿主信任审核', 'Remotion 可选组合由单独的真实运行检查验收'] };
await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
