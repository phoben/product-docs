import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export type SourceVersion = Record<string, string>;
export type ProgressPhase = 'analyzed' | 'documented' | 'verified';
export interface VerificationVersion {
  sources: SourceVersion;
  environment_id: string;
  environment_version: string;
}
export interface PendingChange {
  change_id: string;
  phase: ProgressPhase;
  target: SourceVersion;
  status: 'pending' | 'failed' | 'blocked' | 'conflict';
  reason: string;
}
export interface ScopeProgress {
  scope_id: string;
  analyzed_through: SourceVersion | null;
  documented_through: SourceVersion | null;
  verified_through: VerificationVersion | null;
  pending_changes: PendingChange[];
}
export interface Maintenance {
  schema_version: '1.0';
  kind: 'maintenance';
  revision: number;
  scopes: ScopeProgress[];
}
export interface ProgressEvent {
  scope_id: string;
  change_id: string;
  phase: ProgressPhase;
  target: SourceVersion;
  outcome: 'passed' | 'failed' | 'blocked' | 'conflict';
  reason?: string;
  environment?: VerificationVersion;
}

export class StateError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'StateError';
  }
}

function isVersion(value: unknown): value is SourceVersion {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length > 0
    && Object.entries(value).every(([key, version]) => key.length > 0 && typeof version === 'string' && version.length > 0);
}

export function sameSources(left: SourceVersion | null, right: SourceVersion | null): boolean {
  if (!left || !right) return left === right;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => left[key] === right[key]);
}

export function createScope(scope_id: string): ScopeProgress {
  if (!scope_id) throw new StateError('INVALID_SCOPE', '范围编号不能为空。');
  return { scope_id, analyzed_through: null, documented_through: null, verified_through: null, pending_changes: [] };
}

export function createMaintenance(scopes: string[] = []): Maintenance {
  if (new Set(scopes).size !== scopes.length) throw new StateError('DUPLICATE_SCOPE', '范围编号重复。');
  return { schema_version: '1.0', kind: 'maintenance', revision: 0, scopes: scopes.map(createScope) };
}

/** 每次只推进一个范围和一个阶段，失败不会撤销已经记录的历史进度。 */
export function applyProgress(current: Maintenance, event: ProgressEvent): Maintenance {
  assertMaintenance(current);
  if (!isVersion(event.target) || !event.change_id) throw new StateError('INVALID_EVENT', '变化编号或目标来源版本无效。');
  if (!['analyzed', 'documented', 'verified'].includes(event.phase)
    || !['passed', 'failed', 'blocked', 'conflict'].includes(event.outcome)) {
    throw new StateError('INVALID_EVENT', '进度阶段或结果无效。');
  }
  const next = structuredClone(current);
  const scope = next.scopes.find(item => item.scope_id === event.scope_id);
  if (!scope) throw new StateError('UNKNOWN_SCOPE', '找不到目标范围。');
  const target = structuredClone(event.target);
  let outcome = event.outcome;
  let reason = event.reason ?? '';
  if (outcome === 'passed' && event.phase === 'documented' && !sameSources(scope.analyzed_through, target)) {
    throw new StateError('ANALYSIS_REQUIRED', '正文更新前应完成相同来源版本的分析。');
  }
  if (outcome === 'passed' && event.phase === 'verified') {
    const environment = event.environment;
    if (!sameSources(scope.documented_through, target)) {
      throw new StateError('DOCUMENTATION_REQUIRED', '运行核验前应处理相同来源版本的正文。');
    }
    if (!environment || !environment.environment_id || !environment.environment_version
      || !isVersion(environment.sources) || !sameSources(environment.sources, target)) {
      outcome = 'blocked';
      reason = '运行环境版本未知或与目标来源不一致，需要部署目标版本后重新核验。';
    }
  }
  if (outcome === 'passed') {
    if (event.phase === 'analyzed') scope.analyzed_through = target;
    if (event.phase === 'documented') scope.documented_through = target;
    if (event.phase === 'verified') scope.verified_through = structuredClone(event.environment!);
    scope.pending_changes = scope.pending_changes.filter(item => !(item.change_id === event.change_id
      && item.phase === event.phase && sameSources(item.target, target)));
  } else {
    if (!reason) throw new StateError('REASON_REQUIRED', '失败、受阻或冲突必须说明原因。');
    const pending: PendingChange = { change_id: event.change_id, phase: event.phase, target, status: outcome, reason };
    const index = scope.pending_changes.findIndex(item => item.change_id === event.change_id
      && item.phase === event.phase && sameSources(item.target, target));
    if (index < 0) scope.pending_changes.push(pending);
    else scope.pending_changes[index] = pending;
  }
  next.revision++;
  return next;
}

/** 写入器只接受当前明确支持的格式，避免忽略未知字段后覆盖新版资料。 */
export function assertMaintenance(value: unknown): asserts value is Maintenance {
  if (typeof value !== 'object' || value === null) throw new StateError('INVALID_STATE', '维护记录必须是对象。');
  const record = value as Record<string, unknown>;
  if (record.schema_version !== '1.0') throw new StateError('UNSUPPORTED_SCHEMA', '维护记录格式不受支持，请先执行明确的格式迁移。');
  const allowed = ['schema_version', 'kind', 'revision', 'scopes'];
  if (record.kind !== 'maintenance') throw new StateError('INVALID_STATE', '维护记录类型无效。');
  if (Object.keys(record).some(key => !allowed.includes(key))) throw new StateError('UNKNOWN_FIELD', '维护记录包含未支持的字段。');
  if (!Number.isSafeInteger(record.revision) || Number(record.revision) < 0 || !Array.isArray(record.scopes)) {
    throw new StateError('INVALID_STATE', '维护记录修订号或范围列表无效。');
  }
  const ids = new Set<string>();
  for (const raw of record.scopes) {
    const scope = raw as ScopeProgress;
    if (!scope || typeof scope !== 'object' || typeof scope.scope_id !== 'string' || !scope.scope_id || ids.has(scope.scope_id)
      || Object.keys(scope).some(key => !['scope_id', 'analyzed_through', 'documented_through', 'verified_through', 'pending_changes'].includes(key))
      || !(scope.analyzed_through === null || isVersion(scope.analyzed_through))
      || !(scope.documented_through === null || isVersion(scope.documented_through))
      || !Array.isArray(scope.pending_changes)) throw new StateError('INVALID_STATE', '范围维护记录无效或重复。');
    ids.add(scope.scope_id);
    const verified = scope.verified_through;
    if (verified !== null && (!verified || !isVersion(verified.sources) || typeof verified.environment_id !== 'string'
      || !verified.environment_id || typeof verified.environment_version !== 'string' || !verified.environment_version
      || Object.keys(verified).some(key => !['sources', 'environment_id', 'environment_version'].includes(key)))) {
      throw new StateError('INVALID_STATE', '运行核验版本记录无效。');
    }
    for (const pending of scope.pending_changes) {
      if (!pending || typeof pending.change_id !== 'string' || !pending.change_id || !isVersion(pending.target)
        || !['analyzed', 'documented', 'verified'].includes(pending.phase)
        || !['pending', 'failed', 'blocked', 'conflict'].includes(pending.status)
        || typeof pending.reason !== 'string' || !pending.reason
        || Object.keys(pending).some(key => !['change_id', 'phase', 'target', 'status', 'reason'].includes(key))) {
        throw new StateError('INVALID_STATE', '未处理变化记录无效。');
      }
    }
  }
}

export async function readMaintenance(path: string): Promise<Maintenance> {
  const result: unknown = JSON.parse(await readFile(path, 'utf8'));
  assertMaintenance(result);
  return result;
}

/** 单文件提交使用协作锁及修订检查；多文件事务由上层协调者组织。 */
export async function saveMaintenance(path: string, value: Maintenance, baseRevision: number | null): Promise<void> {
  assertMaintenance(value);
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  const temporary = `${path}.${randomUUID()}.tmp`;
  let lock;
  try {
    lock = await open(lockPath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StateError('SCOPE_LOCKED', '维护记录正在写入，或上次中断的锁仍需核实。');
    throw error;
  }
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, writer_id: randomUUID(), acquired_at: new Date().toISOString() }) + '\n', 'utf8');
    let current: Maintenance | null = null;
    let original: string | null = null;
    try {
      const content = await readFile(path, 'utf8');
      original = content;
      const parsed: unknown = JSON.parse(content);
      assertMaintenance(parsed);
      current = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if ((current?.revision ?? null) !== baseRevision) throw new StateError('STALE_REVISION', '资料已变化，重新读取后再计算更新。');
    if (current ? value.revision <= current.revision : value.revision !== 0) {
      throw new StateError('INVALID_REVISION', '新记录应从零开始，后续提交必须递增修订号。');
    }
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8');
    if (original !== null) await writeFile(`${path}.backup`, original, 'utf8');
    await rename(temporary, path);
  } finally {
    try {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    } finally {
      await lock.close();
      await unlink(lockPath);
    }
  }
}
