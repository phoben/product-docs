import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { canonicalProjectPath } from '../core/paths.ts';
import type { EnvironmentProbe } from './environments.ts';
import { assertRuntimePin, dependencyHash } from './project-lock.ts';

export const SITE_VERSION = '1.6.1';
const bundleLock = fileURLToPath(new URL('../../third-party/locks/site.txt', import.meta.url));
export async function siteRecipeHash() { return createHash('sha256').update(await readFile(bundleLock)).digest('hex'); }
export function sitePython(project: string) { return join(project, '.product-docs/tools/site', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'); }
function execute(command: string, args: string[], timeout = 180000) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  if (result.error || result.status !== 0) throw new Error(`网页依赖操作失败：${result.error?.message ?? result.stderr}`);
  return result.stdout.trim();
}
const pythonPaths = `import sys,os
if os.name=='nt':
 prefix=chr(92)*2+'?'+chr(92)
 sys.path=[prefix+p if len(p)>2 and p[1]==':' and not p.startswith(prefix) else p for p in sys.path]
`;
/** 深层中文项目目录可能超过 Win32 的传统路径长度，模块及包元数据都按扩展路径读取。 */
export function runSitePython(project: string, args: string[], timeout?: number) {
  // Jinja2 默认用正斜杠拼接文件名，Windows 扩展路径需要规范化；仅替换本进程的公开加载器入口。
  const source = pythonPaths + `if os.name=='nt':
 import jinja2
 class WindowsSiteLoader(jinja2.FileSystemLoader):
  def get_source(self,environment,template):
   parts=template.split('/')
   if os.path.splitdrive(template)[0] or any(part=='..' or chr(92) in part for part in parts):raise jinja2.TemplateNotFound(template)
   for directory in self.searchpath:
    filename=os.path.normpath(os.path.join(directory,*parts))
    try:
     with open(filename,encoding=self.encoding) as stream:content=stream.read()
     modified=os.stat(filename).st_mtime_ns
    except OSError:continue
    def unchanged(path=filename,stamp=modified):
     try:return os.stat(path).st_mtime_ns==stamp
     except OSError:return False
    return content,filename,unchanged
   raise jinja2.TemplateNotFound(template)
 jinja2.FileSystemLoader=WindowsSiteLoader
import runpy
sys.argv=['mkdocs',*sys.argv[1:]]
runpy.run_module('mkdocs',run_name='__main__')`;
  return execute(sitePython(project), ['-B', '-c', source, ...args], timeout);
}
export function siteFilesystemPath(path: string) { return process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(path) ? '\\\\?\\' + path.replaceAll('/', '\\') : path; }
/** 核对当前平台适用的全部锁定包，不修改复用的 Python 环境。 */
export async function probeSiteEnvironment(project: string): Promise<EnvironmentProbe> {
  return probeSite(project, true);
}
/** 历史代按自身封存的锁验证，仅支持经过构建验证的适配器版本。 */
export async function probeInstalledSiteEnvironment(project: string, remaining?: () => number): Promise<EnvironmentProbe> {
  return probeSite(project, false, remaining);
}
async function probeSite(project: string, current: boolean, remaining?: () => number): Promise<EnvironmentProbe> {
  const root = await canonicalProjectPath(project, '.product-docs/tools/site');
  const python = sitePython(project);
  const source = pythonPaths + `import json,sys,importlib.metadata as m
from pathlib import Path
from packaging.requirements import Requirement
text=Path(sys.argv[1]).read_text(encoding='utf-8').replace(chr(92)+chr(10),' ')
errors=[];packages={}
for line in text.splitlines():
 line=line.split('--hash=')[0].strip()
 if not line or line.startswith('#'):continue
 req=Requirement(line)
 if req.marker and not req.marker.evaluate():continue
 try:
  version=m.version(req.name);packages[req.name]=version
  if not req.specifier.contains(version,prereleases=True):errors.append(req.name+' version mismatch')
 except m.PackageNotFoundError:errors.append(req.name+' missing')
print(json.dumps({'version':packages.get('mkdocs','missing'),'python':sys.version.split()[0],'packages':packages,'errors':errors}))`;
  try {
    await lstat(root);
    const installedLock = await canonicalProjectPath(project, '.product-docs/tools/site-requirements.txt');
    const lockText = await readFile(installedLock, 'utf8');
    if (current && lockText !== await readFile(bundleLock, 'utf8')) throw new Error('网页环境自身锁与当前配方不一致');
    if (!/^mkdocs==1\.6\.[01](?:\s|$)/m.test(lockText)) throw new Error('网页锁未登记受支持的固定 MkDocs 版本');
    const details = JSON.parse(execute(python, ['-B', '-c', source, installedLock], remaining?.()));
    const commandVersion = runSitePython(project, ['--version'], remaining?.()).match(/version\s+(\d+\.\d+\.\d+)/)?.[1];
    if (commandVersion !== details.version) details.errors.push('mkdocs executable version mismatch');
    details.lock_hash = createHash('sha256').update(lockText).digest('hex');
    return { status: details.errors.length === 0 && (current ? details.version === SITE_VERSION : ['1.6.0', '1.6.1'].includes(details.version)) ? 'ready' : 'blocked', version: details.version, details };
  } catch (error) { return { status: 'blocked', version: 'missing', details: { reason: (error as Error).message } }; }
}

/** 只在新的代际目录准备，调用方负责归属、切换和回退。 */
export async function prepareSiteInProject(project: string, lockText?: string) {
  const contents = lockText ?? await readFile(bundleLock, 'utf8');
  const version = contents.match(/^mkdocs==([0-9.]+)/m)?.[1] ?? '';
  assertRuntimePin('site', { version, source: 'https://pypi.org/simple', lock_text: contents, sha256: dependencyHash(contents) });
  const environment = await canonicalProjectPath(project, '.product-docs/tools/site');
  const lock = await canonicalProjectPath(project, '.product-docs/tools/site-requirements.txt');
  await mkdir(join(environment, '..'), { recursive: true });
  execute('uv', ['venv', '--python', 'python', environment]);
  await writeFile(lock, contents, { flag: 'wx' });
  execute('uv', ['pip', 'sync', '--python', sitePython(project), '--require-hashes', lock]);
  const probe = await probeInstalledSiteEnvironment(project);
  if (probe.status !== 'ready') throw new Error(`网页环境未通过锁定组合检查：${JSON.stringify(probe.details)}`);
  return { python: sitePython(project), version: probe.version, lock };
}
