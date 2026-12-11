import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function detectEgo(options: { skillPath?: string; command?: string } = {}) {
  const path = options.skillPath ?? join(homedir(), '.agents', 'skills', 'ego-browser', 'SKILL.md');
  let skill: { status: string; path: string; version?: string; sha256?: string; loading: string; reason?: string } = { status: 'missing', path, loading: 'not_verified' };
  try {
    const actual = await realpath(path);
    const content = await readFile(actual, 'utf8');
    if (!/^name:\s*ego-browser\s*$/m.test(content) || !content.startsWith('---')) throw new Error('技能名称或格式不匹配');
    skill = { status: 'installed', path: actual, sha256: createHash('sha256').update(content).digest('hex'),
      version: content.match(/^\s+version:\s*["']?([0-9.]+)["']?\s*$/m)?.[1], loading: 'not_verified' };
  } catch (error) { skill.reason = (error as Error).message; }
  const command = options.command ?? 'ego-browser';
  const guide = spawnSync(command, ['skill'], { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 });
  const version = guide.stdout?.match(/usage guide v([0-9.]+)/)?.[1];
  const complete = !!version && guide.stdout.includes(`[ego-browser:skill] end of guide v${version}`);
  return { skill, runtime: { command, status: guide.status === 0 && complete ? 'compatible' : 'blocked',
    version: version ?? null, application: 'not_probed',
    reason: guide.status === 0 && complete ? '版本匹配的完整操作指南可读取，应用操作需真实执行后确认' : guide.error?.message || guide.stderr || 'CLI不可用或操作指南不完整' },
    ownership: 'external', source: 'https://github.com/citrolabs/ego-lite' };
}

/** 本机只保存既有技能引用，不复制上游全文，也不接管共享技能。 */
export async function reuseEgoSkill(project: string, skillPath?: string) {
  const detected = await detectEgo({ skillPath });
  if (detected.skill.status !== 'installed') throw new Error('没有可复用的 ego 官方技能入口');
  let directory = await realpath(project);
  for (const part of ['.product-docs', 'dependencies']) {
    directory = join(directory, part);
    try { if ((await lstat(directory)).isSymbolicLink()) throw new Error('依赖登记目录不能是符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  await mkdir(directory, { recursive: true });
  const output = join(directory, 'ego-reference.json');
  const reference = { schema_version: '1.0', id: 'ego-skill', ownership: 'external', scope: 'user',
    source: detected.source, path: detected.skill.path, sha256: detected.skill.sha256, version: detected.skill.version,
    upstream_commit: null, loading: 'not_verified', remove_on_uninstall: false };
  // 首次登记不覆盖已有本机记录，重复调用要求引用未变化。
  try { await writeFile(output, JSON.stringify(reference, null, 2) + '\n', { flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await lstat(output)).isSymbolicLink()) throw new Error('依赖引用不能是符号链接');
    const existing = JSON.parse(await readFile(output, 'utf8'));
    if (JSON.stringify(existing) !== JSON.stringify(reference)) throw new Error('已有 ego 引用发生变化，需要重新核对来源');
  }
  return { status: 'reused', output, reference, runtime: detected.runtime };
}

/** 脚本由当前任务创建，遵循已读取的 ego 版本指南；不创建其他浏览器替代执行。 */
export async function runEgoScript(script: string, command = 'ego-browser') {
  const path = await realpath(resolve(script));
  if (!path.endsWith('.mjs') || !(await lstat(path)).isFile()) throw new Error('ego 执行脚本必须是当前任务准备的 mjs 文件');
  const entry = `await import(${JSON.stringify(pathToFileURL(path).href)})`;
  const result = spawnSync(command, ['nodejs', '-e', entry], { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 });
  return { status: result.status === 0 ? 'completed' : 'blocked', exit_code: result.status,
    stdout: result.stdout, stderr: result.stderr, reason: result.error?.message,
    message: '脚本退出状态不能单独证明业务操作成功，应保留实际页面观察和证据。' };
}
