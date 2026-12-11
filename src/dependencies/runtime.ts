import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canonicalPath, canonicalProjectPath } from '../core/paths.ts';
import { SITE_VERSION, sitePython, siteRecipeHash, prepareSiteInProject, probeSiteEnvironment, probeInstalledSiteEnvironment } from './site.ts';
import { REMOTION_VERSION, REMOTION_SKILL_COMMIT, prepareRemotionInProject, probeRemotionEnvironment, probeInstalledRemotionEnvironment, resolveRemotionLicenseUse, type RemotionLicenseUse } from './remotion.ts';
import { adoptExternalEnvironment, inspectEnvironment, prepareEnvironment, repairEnvironment, rollbackEnvironment, uninstallEnvironment, recoverEnvironment, type EnvironmentCapability, type ProbeEnvironment } from './environments.ts';

export type RuntimeAction = 'prepare' | 'upgrade' | 'repair' | 'rollback' | 'uninstall' | 'recover' | 'inspect';
interface Options { licenseUse?: RemotionLicenseUse }
function probeFor(capability: EnvironmentCapability): ProbeEnvironment { return capability === 'site' ? probeInstalledSiteEnvironment : probeInstalledRemotionEnvironment; }
export async function activeRuntimeProject(project: string, capability: EnvironmentCapability) {
  const selected = await inspectEnvironment(project, capability);
  if ('transaction_pending' in selected && selected.transaction_pending) throw new Error('运行环境存在未恢复事务，请先执行 deps recover');
  if (selected.status === 'blocked') throw new Error(`运行环境已变化，请先检查或修复：${'reason' in selected ? selected.reason : capability}`);
  if (selected.current) {
    const probe = await probeFor(capability)(selected.current.project_root);
    if (probe.status !== 'ready' || probe.version !== selected.current.version) throw new Error(`当前运行环境探测未通过：${JSON.stringify(probe.details)}`);
    return selected.current.project_root;
  }
  if (selected.registered) throw new Error('该运行能力已卸载，请先执行 deps prepare');
  return canonicalPath(project);
}
async function recipe(project: string, capability: EnvironmentCapability, options: Options) {
  if (capability === 'site') return { version: SITE_VERSION, lock_hash: await siteRecipeHash(), build: prepareSiteInProject, probe: probeSiteEnvironment };
  const selected = await inspectEnvironment(project, 'remotion');
  const previousProject = selected.current?.project_root ?? await canonicalPath(project);
  let previous: unknown;
  try { if (selected.status !== 'blocked') previous = JSON.parse(await readFile(await canonicalProjectPath(previousProject, '.product-docs/tools/remotion/prepared.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const license = resolveRemotionLicenseUse(options.licenseUse, previous);
  const lock = await readFile(fileURLToPath(new URL('../../third-party/locks/remotion-package-lock.json', import.meta.url)));
  const lock_hash = createHash('sha256').update(lock).update(REMOTION_SKILL_COMMIT).update(license).digest('hex');
  return { version: REMOTION_VERSION, lock_hash, build: (root: string) => prepareRemotionInProject(root, license === 'unconfirmed' ? {} : { licenseUse: license }),
    probe: async (root: string) => {
      const result = await probeRemotionEnvironment(root);
      return (result.details as { license_use?: string }).license_use === license ? result
        : { status: 'blocked' as const, version: result.version, details: { reason: '使用情境与请求组合不一致' } };
    } };
}
export async function manageRuntimeCapability(project: string, capability: EnvironmentCapability, action: RuntimeAction, options: Options = {}) {
  if (!['site', 'remotion'].includes(capability) || !['prepare', 'upgrade', 'repair', 'rollback', 'uninstall', 'recover', 'inspect'].includes(action)) throw new Error('运行环境能力或操作无效');
  const probe = probeFor(capability);
  if (action === 'inspect') return inspectEnvironment(project, capability, { probe });
  if (action === 'recover') return recoverEnvironment(project, capability);
  if (action === 'rollback') return rollbackEnvironment(project, capability, { probe });
  if (action === 'uninstall') return uninstallEnvironment(project, capability);
  const definition = await recipe(project, capability, options);
  if (action === 'repair') return repairEnvironment(project, capability, definition);
  const selected = await inspectEnvironment(project, capability, { probe });
  if ('transaction_pending' in selected && selected.transaction_pending) throw new Error('运行环境存在未恢复事务，请先执行 deps recover');
  if (action === 'prepare' && selected.current && selected.status === 'ready') {
    const actual = 'probe_result' in selected ? selected.probe_result : undefined;
    if (capability === 'site' || options.licenseUse === undefined || (actual?.details as { license_use?: string })?.license_use === options.licenseUse) return selected;
  }
  if (action === 'prepare' && !selected.current && (await definition.probe(project)).status === 'ready')
    return adoptExternalEnvironment(project, capability, { root: project, version: definition.version, probe: definition.probe });
  return prepareEnvironment(project, capability, definition);
}
export async function prepareRuntimeCapability(project: string, capability: EnvironmentCapability, options: Options = {}) {
  const environment = await manageRuntimeCapability(project, capability, 'prepare', options);
  if (!environment.current) throw new Error('运行环境没有有效的当前代');
  const runtimeProject = environment.current.project_root;
  const details = capability === 'site'
    ? { python: sitePython(runtimeProject), version: environment.current.version, lock: join(runtimeProject, '.product-docs/tools/site-requirements.txt') }
    : JSON.parse(await readFile(join(runtimeProject, '.product-docs/tools/remotion/prepared.json'), 'utf8'));
  return { ...details, status: 'completed', environment };
}
