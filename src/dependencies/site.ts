import { cp, lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { canonicalProjectPath } from '../core/paths.ts';
import type { EnvironmentProbe } from './environments.ts';

export const SITE_VERSION = '1.6.1';
const bundleLock = fileURLToPath(new URL('../../third-party/locks/site.txt', import.meta.url));
export async function siteRecipeHash() { return createHash('sha256').update(await readFile(bundleLock)).digest('hex'); }
export function sitePython(project: string) { return join(project, '.product-docs/tools/site', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'); }
function execute(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 180000, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`网页依赖操作失败：${result.error?.message ?? result.stderr}`);
  return result.stdout.trim();
}
/** 核对当前平台适用的全部锁定包，不修改复用的 Python 环境。 */
export async function probeSiteEnvironment(project: string): Promise<EnvironmentProbe> {
  const root = await canonicalProjectPath(project, '.product-docs/tools/site');
  const python = sitePython(project);
  const source = `import json,sys,importlib.metadata as m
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
    const details = JSON.parse(execute(python, ['-c', source, bundleLock]));
    const commandVersion = execute(python, ['-m', 'mkdocs', '--version']).match(/version\s+(\d+\.\d+\.\d+)/)?.[1];
    if (commandVersion !== details.version) details.errors.push('mkdocs executable version mismatch');
    return { status: details.errors.length === 0 && details.version === SITE_VERSION ? 'ready' : 'blocked', version: details.version, details };
  } catch (error) { return { status: 'blocked', version: 'missing', details: { reason: (error as Error).message } }; }
}

/** 只在新的代际目录准备，调用方负责归属、切换和回退。 */
export async function prepareSiteInProject(project: string) {
  const environment = await canonicalProjectPath(project, '.product-docs/tools/site');
  const lock = await canonicalProjectPath(project, '.product-docs/tools/site-requirements.txt');
  await mkdir(join(environment, '..'), { recursive: true });
  execute('uv', ['venv', '--python', 'python', environment]);
  await cp(bundleLock, lock, { errorOnExist: true, force: false });
  execute('uv', ['pip', 'sync', '--python', sitePython(project), '--require-hashes', lock]);
  const probe = await probeSiteEnvironment(project);
  if (probe.status !== 'ready') throw new Error(`网页环境未通过锁定组合检查：${JSON.stringify(probe.details)}`);
  return { python: sitePython(project), version: probe.version, lock };
}
