import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { validatePackage, type EntityRecord } from '../schema/index.ts';
import { applyProgress, readMaintenance, sameSources, saveMaintenance, StateError, type ProgressEvent, type SourceVersion } from './state.ts';

export interface ProgressRequest {
  baseRevision: number;
  event: ProgressEvent & { role_id?: string };
  reason: string;
  impact_files?: string[];
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function within(root: string, file: string) {
  const target = resolve(root, file), nested = relative(root, target);
  if (!nested || nested === '..' || nested.startsWith(`..${sep}`) || isAbsolute(nested)) throw new Error('进度依据和记录必须位于资料包内。');
  let current = root;
  for (const part of nested.split(sep)) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('进度依据和记录路径不能经过符号链接。'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return target;
}
async function saveDecision(root: string, path: string, decision: unknown, initial = false) {
  const file = await within(root, path);
  await mkdir(dirname(file), { recursive: true });
  if (initial) { await writeFile(file, JSON.stringify(decision, null, 2) + '\n', { flag: 'wx' }); return; }
  const temporary = await within(root, `${path}.${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(decision, null, 2) + '\n', { flag: 'wx' });
  try { await rename(temporary, file); } finally { await rm(temporary, { force: true }); }
}

async function analysisProof(root: string, request: ProgressRequest) {
  const impacts: Array<{ file: string; sha256: string; source_id: string; from: string; to: string }> = [];
  if (!request.impact_files?.length) return { ok: false, reason: '缺少已固定的影响报告，分析进度尚不能标记通过。', impacts };
  const coverage: SourceVersion = {};
  for (const requested of request.impact_files) {
    const path = await within(root, requested);
    const file = relative(root, path).split(sep).join('/');
    if (!/^provenance\/impacts\/impact_[0-9a-f-]{36}\.json$/.test(file)) throw new Error('分析依据必须是资料包 provenance/impacts 下的固定影响报告。');
    const bytes = await readFile(path);
    const report = JSON.parse(bytes.toString('utf8'));
    const diff = report.diff, before = report.source_before, after = report.source_after;
    if (report.schema_version !== '1.0' || !/^impact_[0-9a-f-]{36}$/.test(report.impact_id ?? '')
      || !file.endsWith(`/${report.impact_id}.json`) || !before || !after || !diff || !Array.isArray(diff.changes) || !Array.isArray(before.files) || !Array.isArray(after.files)
      || before.source_id !== after.source_id || after.source_id !== diff.source_id
      || before.snapshot_id !== diff.from || after.snapshot_id !== diff.to
      || request.event.target[diff.source_id] !== diff.to) {
      return { ok: false, reason: '影响报告的固定来源、比较范围或目标版本不一致。', impacts };
    }
    if (coverage[diff.source_id] && coverage[diff.source_id] !== diff.to) return { ok: false, reason: '同一来源出现不同目标版本的影响报告。', impacts };
    coverage[diff.source_id] = diff.to;
    impacts.push({ file, sha256: hash(bytes), source_id: diff.source_id, from: diff.from, to: diff.to });
  }
  return { ok: sameSources(coverage, request.event.target), reason: sameSources(coverage, request.event.target) ? '' : '影响报告尚未覆盖完整目标来源向量。', impacts };
}

async function verificationProof(root: string, request: ProgressRequest) {
  const checked = await validatePackage(root);
  const proofs: Array<{ id: string; file: string; sha256: string }> = [];
  const failure = (reason: string) => ({ ok: false, reason, proofs });
  if (!checked.valid) return failure('当前资料包未通过校验，不能推进运行核验。');
  const project = [...checked.entities.values()].find(entity => entity.kind === 'project')!;
  const target = Object.fromEntries((project.value.sources as Array<{ source_id: string; version: string }>).map(source => [source.source_id, source.version]));
  const role = request.event.role_id, environment = request.event.environment;
  if (!role || !environment || !sameSources(environment.sources, request.event.target) || !sameSources(target, request.event.target)) return failure('运行核验缺少明确角色、环境或当前完整来源版本。');
  const profile = (project.value.environments as Array<{ id: string; build_version: string; role_ids: string[] }>).find(item => item.id === environment.environment_id);
  if (!profile || profile.build_version !== environment.environment_version || !profile.role_ids.includes(role)) return failure('请求角色、运行环境或构建版本与资料环境档案不一致。');
  const scope = checked.entities.get(request.event.scope_id);
  if (!scope || !['feature', 'journey'].includes(scope.kind) || !(scope.value.role_ids as string[]).includes(role)) return failure('请求角色不适用当前功能或流程范围。');
  const journeys = scope.kind === 'journey' ? [scope] : [...checked.entities.values()].filter(entity => entity.kind === 'journey'
    && entity.value.feature_id === scope.id && (entity.value.role_ids as string[]).includes(role));
  const steps = journeys.flatMap(journey => (journey.value.steps as Array<{ id: string }>).map(step => step.id));
  if (!steps.length) return failure('当前范围没有该角色的可核验步骤。');
  const observations = [...checked.entities.values()].filter(entity => entity.kind === 'evidence' && entity.value.type === 'observation'
    && entity.value.role_id === role && entity.value.environment_id === environment.environment_id
    && entity.value.environment_build_version === environment.environment_version);
  const used = new Map<string, EntityRecord>();
  for (const [sourceId, version] of Object.entries(request.event.target)) for (const stepId of steps) {
    const results = observations.filter(entity => entity.value.source_id === sourceId && entity.value.source_version === version)
      .flatMap(entity => (entity.value.step_results as Array<{ step_id: string; verification: string }>).filter(step => step.step_id === stepId)
        .map(step => ({ step, entity })));
    if (!results.length || results.some(({ step, entity }) => step.verification !== 'passed' || entity.value.verification !== 'passed')) {
      return failure(`步骤 ${stepId} 缺少来源 ${sourceId} 的当前通过证据，或存在未通过结果。`);
    }
    for (const { entity } of results) used.set(entity.id, entity);
  }
  for (const entity of used.values()) proofs.push({ id: entity.id, file: entity.file, sha256: hash(await readFile(await within(root, entity.file))) });
  return { ok: true, reason: '', proofs };
}

/** 分析和核验必须附持久依据，正文进度只由更新事务推进。 */
export async function recordProgress(packageRoot: string, request: ProgressRequest) {
  if ((await lstat(resolve(packageRoot))).isSymbolicLink()) throw new Error('资料包根目录不能是符号链接。');
  const root = await realpath(packageRoot);
  if (!request.reason?.trim()) throw new StateError('REASON_REQUIRED', '进度决策必须说明依据、处理范围和未处理项。');
  if (request.event.phase === 'documented' && request.event.outcome === 'passed') throw new StateError('USE_UPDATE_TRANSACTION', '正文通过进度应由 pdocs update 的正文与资料事务推进。');
  const statePath = await within(root, 'maintenance.json');
  const state = await readMaintenance(statePath);
  if (state.revision !== request.baseRevision) throw new StateError('STALE_REVISION', '维护记录已变化，请重新读取后处理。');
  let effective = { ...request.event, reason: request.reason.trim() };
  let impacts: Awaited<ReturnType<typeof analysisProof>>['impacts'] = [];
  let evidence: Array<{ id: string; file: string; sha256: string }> = [];
  if (effective.phase === 'analyzed' && effective.outcome === 'passed') {
    const project = JSON.parse(await readFile(await within(root, 'manifest.json'), 'utf8'));
    const sourceIds = (project.sources as Array<{ source_id: string }>).map(source => source.source_id).sort();
    const requestedIds = Object.keys(effective.target).sort();
    const proof = await analysisProof(root, request); impacts = proof.impacts;
    if (JSON.stringify(sourceIds) !== JSON.stringify(requestedIds) || !proof.ok) effective = { ...effective, outcome: 'blocked', reason: proof.reason || '目标来源向量与资料包完整来源集合不一致。' };
  }
  if (effective.phase === 'verified' && effective.outcome === 'passed') {
    const scope = state.scopes.find(item => item.scope_id === effective.scope_id);
    if (!scope || !sameSources(scope.documented_through, effective.target)) effective = { ...effective, outcome: 'blocked', reason: '正文尚未通过同一目标版本的更新事务，不能推进运行核验。' };
    else {
      const proof = await verificationProof(root, request); evidence = proof.proofs;
      if (!proof.ok) effective = { ...effective, outcome: 'blocked', reason: proof.reason };
    }
  }
  const next = applyProgress(state, effective);
  const path = `provenance/progress/progress_${randomUUID()}.json`;
  const decision = { schema_version: '1.0', status: 'prepared', base_revision: state.revision, next_revision: next.revision,
    recorded_at: new Date().toISOString(), requested_event: request.event, effective_event: effective, reason: request.reason.trim(), impacts, evidence };
  await saveDecision(root, path, decision, true);
  try {
    // 资料更新事务和此写入器共用 maintenance.json.lock，CAS 防止使用过期证明提交进度。
    for (const proof of [...impacts, ...evidence]) if (hash(await readFile(await within(root, proof.file))) !== proof.sha256) throw new StateError('PROOF_CHANGED', '进度依据在提交前发生变化，请重新复核。');
    await saveMaintenance(statePath, next, state.revision);
  } catch (error) {
    await saveDecision(root, path, { ...decision, status: 'rejected', diagnostic: error instanceof Error ? error.message : '保存失败' });
    throw error;
  }
  await saveDecision(root, path, { ...decision, status: 'committed' });
  return { status: effective.outcome === 'passed' ? 'completed' : 'blocked', phase: effective.phase, outcome: effective.outcome,
    revision: next.revision, decision: path, reason: effective.reason, message: effective.outcome === 'passed' ? '进度已依据固定记录保存。' : '已保留待办及原有完成进度。' };
}
