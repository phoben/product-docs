import { lstat, mkdir, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { assertRuntimePin, type RuntimePin } from './project-lock.ts';

const execute = promisify(execFile);
export const REMOTION_VERSION = '4.0.549';
export const REMOTION_SKILL_COMMIT = '95b307d6c8b2de01548b5c8f8a1e396c18c83bbd';
export type RemotionLicenseUse = 'individual-research' | 'commercial-licensed';
export function resolveRemotionLicenseUse(requested?: RemotionLicenseUse, previous?: unknown): RemotionLicenseUse | 'unconfirmed' {
  if (requested !== undefined) {
    if (!['individual-research', 'commercial-licensed'].includes(requested)) throw new Error('Remotion 使用情境仅支持 individual-research 或 commercial-licensed');
    return requested;
  }
  const saved = previous as { license?: { use?: string; use_case?: string; eligibility?: string } } | undefined;
  if (saved?.license?.use === 'individual-research' || saved?.license?.use === 'commercial-licensed') return saved.license.use;
  if (saved?.license?.use !== undefined) return 'unconfirmed';
  // 兼容本会话已明确授权的旧版个人用途记录，不把它作为新项目默认值。
  if (saved?.license?.use_case === '个人研究' && saved.license.eligibility === 'individual') return 'individual-research';
  return 'unconfirmed';
}
const SKILLS_VERSION = '1.10.1';
export const remotionPackage = {
  name: 'product-docs-remotion-runtime', version: '0.0.0', private: true, type: 'module',
  dependencies: { '@remotion/bundler': REMOTION_VERSION, '@remotion/renderer': REMOTION_VERSION, remotion: REMOTION_VERSION, react: '19.0.0', 'react-dom': '19.0.0' },
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
async function noLink(path: string) {
  try { if ((await lstat(path)).isSymbolicLink()) throw new Error('Remotion 受管路径不能是符号链接'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
async function skillTreeHash(directory: string, signal?: AbortSignal): Promise<string> {
  const files: Array<[string, string]> = [];
  async function visit(current: string, relative = '') {
    signal?.throwIfAborted();
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) throw new Error('Remotion 技能内容不能通过符号链接替换');
      const path = join(current, entry.name), file = relative + entry.name;
      if (entry.isDirectory()) await visit(path, file + '/');
      else files.push([file, createHash('sha256').update(await readFile(path, { signal })).digest('hex')]);
    }
  }
  await visit(directory); return hash(JSON.stringify(files));
}

export async function rawRemotionRuntimePath(project: string) {
  const root = resolve(project);
  let target = root;
  for (const part of ['.product-docs', 'tools', 'remotion']) {
    target = join(target, part);
    try { if ((await lstat(target)).isSymbolicLink()) throw new Error('Remotion 运行环境不能经过符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return target;
}
async function cli(module: 'npm' | 'npx', args: string[], cwd: string) {
  // 直接调用 npm/npx 的 JavaScript 入口，Windows 路径带空格时也不拼接 shell 命令。
  const require = createRequire(import.meta.url);
  let file: string;
  try { file = require.resolve(`npm/bin/${module === 'npm' ? 'npm-cli.js' : 'npx-cli.js'}`); }
  catch {
    const name = module === 'npm' ? 'npm-cli.js' : 'npx-cli.js';
    const candidates = [resolve(dirname(process.execPath), 'node_modules/npm/bin', name), resolve(dirname(process.execPath), '../lib/node_modules/npm/bin', name)];
    if (process.env.npm_execpath && /(?:npm|npx)-cli\.js$/.test(process.env.npm_execpath)) candidates.unshift(join(dirname(process.env.npm_execpath), name));
    if (process.platform !== 'win32') {
      for (const directory of (process.env.PATH ?? '').split(':')) {
        try { candidates.push(join(dirname(await realpath(join(directory, 'npm'))), name)); } catch { /* 继续检查 PATH 中的下一个目录。 */ }
      }
    }
    let found: string | undefined;
    for (const candidate of candidates) {
      try { await readFile(candidate); found = candidate; break; } catch { /* 只执行实际存在的 npm JavaScript 入口。 */ }
    }
    if (!found) throw new Error('无法定位 npm JavaScript 入口，请检查 Node.js 与 npm 安装');
    file = found;
  }
  return execute(process.execPath, [file, ...args], { cwd, windowsHide: true, timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
}
interface PrepareRemotionOptions { licenseUse?: RemotionLicenseUse; pin?: RuntimePin }
async function prepareRuntime(project: string, options: PrepareRemotionOptions) {
  if (options.pin) assertRuntimePin('remotion', options.pin);
  const version = options.pin?.version ?? REMOTION_VERSION;
  const requestedPackage = { ...remotionPackage, dependencies: { ...remotionPackage.dependencies, '@remotion/bundler': version, '@remotion/renderer': version, remotion: version } };
  const runtime = await rawRemotionRuntimePath(project);
  await mkdir(runtime, { recursive: true });
  const content = JSON.stringify(requestedPackage, null, 2) + '\n';
  const packageFile = join(runtime, 'package.json');
  for (const file of ['package.json', 'package-lock.json', 'prepared.json', 'node_modules']) await noLink(join(runtime, file));
  try {
    if (await readFile(packageFile, 'utf8') !== content) throw new Error('Remotion 运行环境配置已有用户内容，停止覆盖');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await writeFile(packageFile, content, { flag: 'wx' });
  }
  let locked = false;
  const baseline = options.pin?.lock_text ?? await readFile(fileURLToPath(new URL('../../third-party/locks/remotion-package-lock.json', import.meta.url)), 'utf8');
  try { await readFile(join(runtime, 'package-lock.json')); locked = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (!locked) {
    await writeFile(join(runtime, 'package-lock.json'), baseline, { flag: 'wx' });
    locked = true;
  }
  if (await readFile(join(runtime, 'package-lock.json'), 'utf8') !== baseline) throw new Error('Remotion 依赖锁与已验证组合不一致，保留本地文件并停止准备');
  const require = createRequire(join(runtime, 'package.json'));
  let reuse = false;
  try {
    const previous = JSON.parse(await readFile(join(runtime, 'prepared.json'), 'utf8'));
    reuse = locked && previous.package_lock_sha256 === hash(await readFile(join(runtime, 'package-lock.json'), 'utf8'))
      && Object.entries(requestedPackage.dependencies).every(([dependency, version]) => require(`${dependency}/package.json`).version === version);
  } catch { /* 首次准备或依赖缺失时按锁文件重新准备。 */ }
  if (!reuse) await cli('npm', [locked ? 'ci' : 'install', '--ignore-scripts', '--no-fund'], runtime);
  for (const [dependency, version] of Object.entries(requestedPackage.dependencies)) {
    const installed = require(`${dependency}/package.json`).version;
    if (installed !== version) throw new Error(`Remotion 环境版本不匹配 ${dependency}`);
  }
  const host = resolve(project, '.product-docs/remotion-host');
  try { if ((await lstat(host)).isSymbolicLink()) throw new Error('Remotion 技能安装目录不能是符号链接'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await mkdir(host, { recursive: true });
  for (const file of ['.agents', '.agents/skills', '.agents/skills/remotion-best-practices', 'skills-lock.json', 'install-result.log']) await noLink(join(host, file));
  const skillFile = join(host, '.agents/skills/remotion-best-practices/SKILL.md');
  let installed = false;
  try {
    const lock = JSON.parse(await readFile(join(host, 'skills-lock.json'), 'utf8'));
    installed = lock.skills?.['remotion-best-practices']?.commit === REMOTION_SKILL_COMMIT;
    await readFile(skillFile);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  let audit: unknown = { requested: 'enabled', returned_security: null, conclusion: '安装器未返回安全结论' };
  if (!installed) {
    const result = await cli('npx', ['--yes', `skills@${SKILLS_VERSION}`, 'add', `https://github.com/remotion-dev/skills/tree/${REMOTION_SKILL_COMMIT}`, '-s', 'remotion-best-practices', '-a', 'codex', '-y', '--json'], host);
    await writeFile(join(host, 'install-result.log'), result.stdout + result.stderr);
    // 保留原始结果，security:null 不代表审计通过。
    audit = { requested: 'enabled', result_file: join(host, 'install-result.log') };
  }
  const lockfile = await readFile(join(runtime, 'package-lock.json'), 'utf8');
  const skillLock = JSON.parse(await readFile(join(host, 'skills-lock.json'), 'utf8'));
  if (skillLock.skills?.['remotion-best-practices']?.commit !== REMOTION_SKILL_COMMIT) throw new Error('官方技能没有安装到固定提交');
  const contentHash = await skillTreeHash(dirname(skillFile));
  let existingRecord: unknown;
  try {
    const previous = JSON.parse(await readFile(join(runtime, 'prepared.json'), 'utf8'));
    existingRecord = previous;
    if (installed && previous.official_skill?.content_sha256 && previous.official_skill.content_sha256 !== contentHash) throw new Error('官方技能内容已有本地修改，保留用户内容并停止接管');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const licenseUse = resolveRemotionLicenseUse(options.licenseUse, existingRecord);
  const record = {
    schema_version: '1.0', runtime, version, strategy: reuse ? 'reused' : 'prepared', browser: await probeExistingBrowser(), package_lock_sha256: hash(lockfile),
    official_skill: { source: 'https://github.com/remotion-dev/skills', commit: REMOTION_SKILL_COMMIT, skill_file: skillFile, hash: skillLock.skills['remotion-best-practices'].computedHash, content_sha256: contentHash, host: 'codex', loading: 'not_verified', audit },
    license: { use: licenseUse, use_case: licenseUse === 'individual-research' ? '个人研究' : licenseUse === 'commercial-licensed' ? '用户声明已获商业许可' : '尚未声明使用情境', source: `https://github.com/remotion-dev/remotion/blob/v${version}/LICENSE.md`, eligibility: licenseUse === 'individual-research' ? 'individual' : licenseUse === 'commercial-licensed' ? 'user-declared-commercial-license' : 'unconfirmed', runtime_redistributed: false },
  };
  await writeFile(join(runtime, 'prepared.json'), JSON.stringify(record, null, 2));
  return { status: 'completed', ...record };
}

async function probeExistingBrowser() {
  try {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try { return { status: 'detected', executable: chromium.executablePath(), version: browser.version(), compatibility: 'requires_remotion_render' }; }
    finally { await browser.close(); }
  } catch { return { status: 'missing', executable: null, version: null, compatibility: 'not_verified' }; }
}

export async function prepareRemotionInProject(project: string, options: PrepareRemotionOptions = {}) {
  resolveRemotionLicenseUse(options.licenseUse);
  const runtime = await rawRemotionRuntimePath(project);
  await mkdir(runtime, { recursive: true });
  const lockPath = join(runtime, 'prepare.lock');
  await noLink(lockPath);
  const lock = await open(lockPath, 'wx');
  try { await lock.writeFile(JSON.stringify({ pid: process.pid })); return await prepareRuntime(project, options); }
  finally { await lock.close(); await rm(lockPath, { force: true }); }
}

export async function remotionRuntimePath(project: string) {
  const { activeRuntimeProject } = await import('./runtime.ts');
  return rawRemotionRuntimePath(await activeRuntimeProject(project, 'remotion'));
}

export async function prepareRemotion(project: string, options: { licenseUse?: RemotionLicenseUse } = {}) {
  const { prepareRuntimeCapability } = await import('./runtime.ts');
  return prepareRuntimeCapability(project, 'remotion', options);
}

/** 仅核对运行包、锁和官方技能，不把它当成一次视频实测。 */
export async function probeRemotionEnvironment(project: string) {
  return probeRemotion(project, true);
}
/** 历史环境只接受已验证的 SDK 与官方技能组合，按该代自身锁核对实际安装。 */
export async function probeInstalledRemotionEnvironment(project: string, signal?: AbortSignal) {
  return probeRemotion(project, false, signal);
}
async function probeRemotion(project: string, current: boolean, signal?: AbortSignal) {
  try {
    const runtime = await rawRemotionRuntimePath(project);
    const record = JSON.parse(await readFile(join(runtime, 'prepared.json'), 'utf8'));
    const lock = await readFile(join(runtime, 'package-lock.json'), 'utf8');
    const baseline = await readFile(fileURLToPath(new URL('../../third-party/locks/remotion-package-lock.json', import.meta.url)), 'utf8');
    if (record.package_lock_sha256 !== hash(lock) || (current && (lock !== baseline || record.version !== REMOTION_VERSION))) throw new Error('运行包锁与已验证组合不一致');
    if (!['4.0.548', '4.0.549'].includes(record.version)) throw new Error('该 Remotion 版本尚未验证适配器兼容性');
    const expected = { ...remotionPackage.dependencies, '@remotion/bundler': record.version, '@remotion/renderer': record.version, remotion: record.version };
    const manifest = JSON.parse(await readFile(join(runtime, 'package.json'), 'utf8'));
    const locked = JSON.parse(lock);
    if (Object.keys(manifest.dependencies ?? {}).length !== Object.keys(expected).length || Object.entries(expected).some(([name, version]) => manifest.dependencies[name] !== version)) throw new Error('运行包声明与该代版本组合不一致');
    for (const [dependency, version] of Object.entries(expected)) {
      const actual = JSON.parse(await readFile(join(runtime, 'node_modules', dependency, 'package.json'), { encoding: 'utf8', signal }));
      if (locked.packages?.['']?.dependencies?.[dependency] !== version || locked.packages?.[`node_modules/${dependency}`]?.version !== version || actual.version !== version) throw new Error(`运行包版本不符 ${dependency}`);
    }
    const skillRoot = join(project, '.product-docs/remotion-host/.agents/skills/remotion-best-practices');
    if (record.official_skill?.commit !== REMOTION_SKILL_COMMIT || record.official_skill.content_sha256 !== await skillTreeHash(skillRoot, signal)) throw new Error('官方技能来源或内容已变化');
    return { status: 'ready' as const, version: record.version as string, details: { lock_hash: hash(lock), official_skill_commit: record.official_skill.commit, license_use: resolveRemotionLicenseUse(undefined, record), rendering: 'not_run', browser: record.browser } };
  } catch (error) { return { status: 'blocked' as const, version: 'missing', details: { reason: (error as Error).message } }; }
}
