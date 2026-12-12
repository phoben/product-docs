import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canonicalPath, canonicalProjectPath } from '../core/paths.ts';
import { sitePython, prepareSiteInProject, probeInstalledSiteEnvironment } from './site.ts';
import { REMOTION_VERSION, REMOTION_SKILL_COMMIT, prepareRemotionInProject, probeInstalledRemotionEnvironment, resolveRemotionLicenseUse, type RemotionLicenseUse } from './remotion.ts';
import { adoptExternalEnvironment, inspectEnvironment, prepareEnvironment, repairEnvironment, rollbackEnvironment, uninstallEnvironment, recoverEnvironment, restoreCachedEnvironment, type EnvironmentCapability, type ProbeEnvironment } from './environments.ts';
import { assertRuntimePin, dependencyHash, dependencyFile, optionalDependencyFile, portableRuntimeLock, readProjectDependencyLock, withProjectDependencyLock, writeDependencyFile, type RuntimePin } from './project-lock.ts';

export type RuntimeAction = 'prepare' | 'upgrade' | 'repair' | 'rollback' | 'uninstall' | 'recover' | 'inspect';
interface RecoveryBudget { signal: AbortSignal; remaining: () => number }
interface Options { licenseUse?: RemotionLicenseUse; recoveryBudget?: RecoveryBudget }
function probeFor(capability: EnvironmentCapability, budget?: RecoveryBudget): ProbeEnvironment {
  return capability === 'site' ? root => probeInstalledSiteEnvironment(root, budget?.remaining)
    : root => probeInstalledRemotionEnvironment(root, budget?.signal);
}
async function readActiveRuntime(project: string, capability: EnvironmentCapability, budget?: RecoveryBudget) {
  if (await optionalDependencyFile(project, runtimeJournal) !== null) throw new Error('共享依赖存在未恢复事务');
  const selected = await inspectEnvironment(project, capability, { signal: budget?.signal });
  if ('transaction_pending' in selected && selected.transaction_pending) throw new Error('运行环境存在未恢复事务');
  if (selected.status === 'blocked') throw new Error('运行环境的完整性检查未通过');
  if (selected.current) {
    const probe = await probeFor(capability, budget)(selected.current.project_root);
    if (probe.status !== 'ready' || probe.version !== selected.current.version) throw new Error('当前运行环境的版本探测未通过');
    await assertSharedRuntime(project, capability, selected.current.project_root);
    return selected.current.project_root;
  }
  if (selected.registered) throw new Error('该运行能力已卸载，需要授权重新准备');
  if ((await readProjectDependencyLock(project)).value.runtime_locks?.[capability]) await assertSharedRuntime(project, capability, project);
  return canonicalPath(project);
}

export async function resolveRuntimeProject(project: string, capability: EnvironmentCapability) {
  try { return { root: await readActiveRuntime(project, capability) }; }
  catch (original) {
    const deadline = performance.now() + 15_000;
    const signal = AbortSignal.timeout(15_000);
    const budget = { signal, remaining: () => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new Error('运行环境恢复超时');
      return remaining;
    } };
    try {
      const pending = await optionalDependencyFile(project, runtimeJournal) !== null ||
        await optionalDependencyFile(project, `.product-docs/dependencies/environments/${capability}/transaction.json`) !== null;
      if (pending) {
        await manageRuntimeCapability(project, capability, 'recover', { recoveryBudget: budget });
        return { root: await readActiveRuntime(project, capability, budget),
          recovery: { status: 'recovered', attempts: 1, reason: 'interrupted_runtime_transaction' } };
      }
      const current = await inspectEnvironment(project, capability, { signal });
      const reference = current.current;
      if (!reference || reference.ownership !== 'managed') throw original;
      const restored = await withProjectDependencyLock(project, async () => {
        if (await optionalDependencyFile(project, runtimeJournal) !== null) throw new Error('共享依赖正在处理事务');
        const { raw, value } = await readProjectDependencyLock(project);
        const pin = value.runtime_locks?.[capability];
        if (!pin || !reference.lock_hash) throw new Error('项目运行环境缺少固定组合');
        budget.remaining();
        return restoreCachedEnvironment(project, capability, {
          failedGeneration: reference.generation, version: pin.version,
          lockHash: capability === 'remotion' ? reference.lock_hash : undefined, signal,
          matchesLock: async root => (await runtimePin(root, capability)).sha256 === pin.sha256,
          probe: probeFor(capability, budget),
          confirmSharedLock: async () => {
            if ((await readProjectDependencyLock(project)).raw !== raw) throw new Error('项目共享锁在恢复前变化');
          },
        });
      });
      return { root: restored.current!.project_root,
        recovery: { status: 'recovered', attempts: 1, reason: 'runtime_drift' } };
    } catch (cause) {
      const reason = (original as Error).message;
      throw new Error(`${reason}。当前构建受阻，已有有效成品仍可使用。`, { cause });
    }
  }
}

export async function activeRuntimeProject(project: string, capability: EnvironmentCapability) {
  return (await resolveRuntimeProject(project, capability)).root;
}
async function runtimePin(runtimeProject: string, capability: EnvironmentCapability): Promise<RuntimePin> {
  const text = portableRuntimeLock(capability, await readFile(await canonicalProjectPath(runtimeProject, capability === 'site' ? '.product-docs/tools/site-requirements.txt' : '.product-docs/tools/remotion/package-lock.json'), 'utf8'));
  const version = capability === 'site' ? text.match(/^mkdocs==([0-9.]+)/m)?.[1] ?? ''
    : JSON.parse(text).packages?.['']?.dependencies?.remotion;
  const pin = { version, source: capability === 'site' ? 'https://pypi.org/simple' : 'https://registry.npmjs.org', lock_text: text, sha256: dependencyHash(text),
    ...(capability === 'remotion' ? { official_skill_commit: REMOTION_SKILL_COMMIT } : {}) };
  assertRuntimePin(capability, pin);
  return pin;
}
async function assertSharedRuntime(project: string, capability: EnvironmentCapability, runtimeProject: string) {
  const pin = (await readProjectDependencyLock(project)).value.runtime_locks?.[capability];
  if (!pin) return;
  const actual = await runtimePin(runtimeProject, capability);
  if (actual.version !== pin.version || actual.sha256 !== pin.sha256) throw new Error('本机运行环境与项目共享锁不一致');
}
async function recipe(project: string, capability: EnvironmentCapability, options: Options, pin?: RuntimePin) {
  if (capability === 'site') {
    const text = pin?.lock_text ?? await readFile(fileURLToPath(new URL('../../third-party/locks/site.txt', import.meta.url)), 'utf8');
    const version = text.match(/^mkdocs==([0-9.]+)/m)?.[1] ?? '';
    return { version, lock_hash: dependencyHash(text), build: (root: string) => prepareSiteInProject(root, text), probe: async (root: string) => {
      const result = await probeInstalledSiteEnvironment(root);
      return result.version === version && (result.details as { lock_hash?: string })?.lock_hash === dependencyHash(text) ? result
        : { status: 'blocked' as const, version: result.version, details: { reason: '网页运行环境与共享锁不一致' } };
    } };
  }
  const selected = await inspectEnvironment(project, 'remotion');
  const previousProject = selected.current?.project_root ?? await canonicalPath(project);
  let previous: unknown;
  try { if (selected.status !== 'blocked') previous = JSON.parse(await readFile(await canonicalProjectPath(previousProject, '.product-docs/tools/remotion/prepared.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const license = resolveRemotionLicenseUse(options.licenseUse, previous);
  const lock = pin?.lock_text ?? await readFile(fileURLToPath(new URL('../../third-party/locks/remotion-package-lock.json', import.meta.url)), 'utf8');
  const lock_hash = createHash('sha256').update(lock).update(REMOTION_SKILL_COMMIT).update(license).digest('hex');
  return { version: pin?.version ?? REMOTION_VERSION, lock_hash, build: (root: string) => prepareRemotionInProject(root, { pin, ...(license === 'unconfirmed' ? {} : { licenseUse: license }) }),
    probe: async (root: string) => {
      const result = await probeInstalledRemotionEnvironment(root);
      return result.version === (pin?.version ?? REMOTION_VERSION) && (result.details as { license_use?: string; lock_hash?: string }).license_use === license
        && (result.details as { lock_hash?: string }).lock_hash === dependencyHash(lock) ? result
        : { status: 'blocked' as const, version: result.version, details: { reason: '使用情境与请求组合不一致' } };
    } };
}
async function manageRuntime(project: string, capability: EnvironmentCapability, action: RuntimeAction, options: Options = {}) {
  const probe = probeFor(capability);
  if (action === 'inspect') return inspectEnvironment(project, capability, { probe });
  if (action === 'recover') return recoverEnvironment(project, capability);
  if (action === 'rollback') return rollbackEnvironment(project, capability, { probe });
  if (action === 'uninstall') return uninstallEnvironment(project, capability);
  const pin = action === 'upgrade' ? undefined : (await readProjectDependencyLock(project)).value.runtime_locks?.[capability];
  const definition = await recipe(project, capability, options, pin);
  if (action === 'repair') return repairEnvironment(project, capability, definition);
  const selected = await inspectEnvironment(project, capability, { probe });
  if ('transaction_pending' in selected && selected.transaction_pending) throw new Error('运行环境存在未恢复事务，请先执行 deps recover');
  if (action === 'prepare' && selected.current && selected.status === 'ready') {
    const actual = 'probe_result' in selected ? selected.probe_result : undefined;
    const samePin = !pin || (await runtimePin(selected.current.project_root, capability)).sha256 === pin.sha256;
    if (samePin && (capability === 'site' || options.licenseUse === undefined || (actual?.details as { license_use?: string })?.license_use === options.licenseUse)) return selected;
  }
  if (action === 'prepare' && !selected.current && (await definition.probe(project)).status === 'ready')
    return adoptExternalEnvironment(project, capability, { root: project, version: definition.version, probe: definition.probe });
  return prepareEnvironment(project, capability, definition);
}

const runtimeJournal = '.product-docs/dependencies/runtime-journal.json';
interface RuntimeJournal { schema_version: '1.0'; capability: EnvironmentCapability; before_lock: string | null; before_pointer: string | null; after_lock?: string }
async function nextSharedLock(project: string, capability: EnvironmentCapability, before: string | null, budget?: RecoveryBudget) {
  const { parseProjectDependencyLock } = await import('./project-lock.ts');
  const value = parseProjectDependencyLock(before), selected = await inspectEnvironment(project, capability, { probe: probeFor(capability, budget), signal: budget?.signal });
  if (!selected.current) return before;
    if (selected.status !== 'ready' || 'transaction_pending' in selected && selected.transaction_pending) throw new Error('环境尚未可靠提交，不能更新共享锁');
  const pin = await runtimePin(selected.current.project_root, capability);
  const details = 'probe_result' in selected ? selected.probe_result?.details as { python?: string; license_use?: string } : undefined;
  pin.verification = { adapter: 'product-docs-runtime-v1', method: 'installed-package-probe', result: 'passed',
    runtimes: capability === 'site' ? { mkdocs: pin.version, python: details?.python ?? 'unknown' } : { remotion: pin.version, react: '19.0.0', node: process.versions.node },
    rendering: 'not_run', host_loading: 'not_verified' };
  const name = capability === 'remotion' ? 'video-remotion' : 'site';
  const previous = value.runtime_locks?.[capability];
  // 另一台机器复用同一组合时不把其本机探测版本覆盖进共享历史。
  if (previous?.version === pin.version && previous.sha256 === pin.sha256 && previous.verification) pin.verification = previous.verification;
  const entries = capability === 'site' ? [{ id: 'mkdocs', kind: 'runtime', source: pin.source, resolved_version: pin.version, integrity: pin.sha256, license: 'BSD-2-Clause' }]
    : [{ id: 'remotion-runtime', kind: 'runtime', source: pin.source, resolved_version: pin.version, integrity: pin.sha256, license: 'Remotion 许可' },
      { id: 'remotion-skill', kind: 'skill', source: 'https://github.com/remotion-dev/skills', resolved_version: REMOTION_SKILL_COMMIT, integrity: null, license: '上游未提供明确再分发许可，不随包分发' }];
  const ids = new Set(entries.map(entry => entry.id));
  const recorded = new Set<string>();
  const dependencies = value.dependencies.map(entry => {
    const id = entry && typeof entry === 'object' ? String((entry as { id?: string }).id) : '';
    if (!ids.has(id)) return entry;
    recorded.add(id);
    return { ...entry as object, ...entries.find(item => item.id === id)! };
  });
  dependencies.push(...entries.filter(entry => !recorded.has(entry.id)));
  const next = { ...value, capabilities: [...new Set([...value.capabilities, name])], dependencies, runtime_locks: { ...value.runtime_locks, [capability]: pin } };
  // 字段顺序和其他能力保持原样；幂等调用不改动共享文件字节。
  return JSON.stringify(value) === JSON.stringify(next) ? before : JSON.stringify(next, null, 2) + '\n';
}
export async function manageRuntimeCapability(project: string, capability: EnvironmentCapability, action: RuntimeAction, options: Options = {}) {
  if (!['site', 'remotion'].includes(capability) || !['prepare', 'upgrade', 'repair', 'rollback', 'uninstall', 'recover', 'inspect'].includes(action)) throw new Error('运行环境能力或操作无效');
  if (action === 'inspect') {
    const selected = await inspectEnvironment(project, capability, { probe: probeFor(capability) });
    try {
      if (await optionalDependencyFile(project, runtimeJournal) !== null) throw new Error('共享依赖存在未恢复事务');
      const { value } = await readProjectDependencyLock(project);
      if (selected.current) await assertSharedRuntime(project, capability, selected.current.project_root);
      return { ...selected, shared_lock: value.runtime_locks?.[capability] ? 'pinned' : 'not_pinned' };
    } catch (error) { return { ...selected, status: 'blocked', reason: (error as Error).message }; }
  }
  return withProjectDependencyLock(project, async () => {
    let pending = await optionalDependencyFile(project, runtimeJournal);
    if (action === 'recover') {
      const journal = pending === null ? undefined : JSON.parse(pending) as RuntimeJournal;
      if (journal && (journal.schema_version !== '1.0' || journal.capability !== capability || !(journal.before_lock === null || typeof journal.before_lock === 'string')
        || !(journal.before_pointer === null || typeof journal.before_pointer === 'string')
        || journal.after_lock !== undefined && typeof journal.after_lock !== 'string')) throw new Error('共享依赖恢复记录无效或属于其他能力');
      const current = await readProjectDependencyLock(project);
      if (journal && current.raw !== journal.before_lock && current.raw !== journal.after_lock) throw new Error('共享锁已有人工修改，保留当前稿和恢复现场');
      options.recoveryBudget?.remaining();
      const result = await recoverEnvironment(project, capability, options.recoveryBudget?.signal);
      if (journal) {
        const pointer = await optionalDependencyFile(project, `.product-docs/dependencies/environments/${capability}/current.json`);
        const next = pointer === journal.before_pointer ? journal.before_lock : await nextSharedLock(project, capability, journal.before_lock, options.recoveryBudget);
        if (next !== null && next !== current.raw) await writeDependencyFile(project, 'product-docs.lock.json', next, current.raw);
        if (next === null && current.raw !== null) {
          if (await optionalDependencyFile(project, 'product-docs.lock.json') !== current.raw) throw new Error('共享锁在恢复前变化，停止删除');
          await rm(await dependencyFile(project, 'product-docs.lock.json'));
        }
        await rm(await dependencyFile(project, runtimeJournal));
      }
      return result;
    }
    if (pending !== null) throw new Error('共享依赖存在未恢复事务，请先执行 deps recover');
    const initial = await inspectEnvironment(project, capability);
    if ('transaction_pending' in initial && initial.transaction_pending) throw new Error('运行环境存在未恢复事务，请先执行 deps recover');
    const before = await readProjectDependencyLock(project);
    const pointer = `.product-docs/dependencies/environments/${capability}/current.json`;
    const originalPointer = await optionalDependencyFile(project, pointer);
    pending = JSON.stringify({ schema_version: '1.0', capability, before_lock: before.raw, before_pointer: originalPointer } satisfies RuntimeJournal);
    await writeDependencyFile(project, runtimeJournal, pending, null);
    try {
      const result = await manageRuntime(project, capability, action, options);
      const next = await nextSharedLock(project, capability, before.raw);
      if (next !== null && next !== before.raw) {
        const intended = JSON.stringify({ schema_version: '1.0', capability, before_lock: before.raw, before_pointer: originalPointer, after_lock: next } satisfies RuntimeJournal);
        await writeDependencyFile(project, runtimeJournal, intended, pending);
        pending = intended;
        await writeDependencyFile(project, 'product-docs.lock.json', next, before.raw);
      }
      await rm(await dependencyFile(project, runtimeJournal));
      return result;
    } catch (error) {
      // 没有切换环境且没有修改共享锁时，可以安全结束本次失败；其余情况保留显式恢复记录。
      const selected = await inspectEnvironment(project, capability);
      if (!('transaction_pending' in selected && selected.transaction_pending) && await optionalDependencyFile(project, pointer) === originalPointer
        && await optionalDependencyFile(project, 'product-docs.lock.json') === before.raw) await rm(await dependencyFile(project, runtimeJournal));
      throw error;
    }
  }, action === 'recover');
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
