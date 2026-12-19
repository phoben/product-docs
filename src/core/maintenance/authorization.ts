import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, rmdir } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { withWriteOnceLock } from '../knowledge/write-once-lock.ts';
import { canonicalPath, canonicalProjectPath } from '../paths.ts';
import { isVerificationEffort, type VerificationEffort } from './verification-contract.ts';

const directory = '.product-docs/maintenance';
const stateFile = directory + '/authorization.json';
const actions = ['read', 'dispatch', 'claim', 'submit', 'publish'] as const;
export type MaintenanceAction = typeof actions[number];
export type MaintenanceMode = 'closeout' | 'silent';
export interface MaintenanceAuthorizationRef {
  project_id: string;
  grant_id: string;
  revision: number;
}
interface RequestContext {
  authorization?: MaintenanceAuthorizationRef;
  scope_id: string;
  materials: readonly string[];
  model: string;
  effort?: VerificationEffort;
}
export interface MaintenanceDispatchRequest extends RequestContext {
  action: 'dispatch';
  mode: MaintenanceMode;
  attempt_id: string;
}
export type MaintenanceRequest = MaintenanceDispatchRequest | (RequestContext & { action: Exclude<MaintenanceAction, 'dispatch'> });
export type MaintenanceBudgetFinalization = {
  authorization: MaintenanceAuthorizationRef;
  attempt_id: string;
} & ({ outcome: 'settle'; used_units: number } | { outcome: 'release' });
interface Policy {
  mode: MaintenanceMode;
  scopes: Array<{ scope_id: string; materials: string[] }>;
  models: string[];
  model_efforts?: Record<string, VerificationEffort>;
  actions: MaintenanceAction[];
  budget_limit: number;
}
interface AuthorizationState {
  schema_version: 1;
  authorization: MaintenanceAuthorizationRef;
  status: 'active' | 'paused' | 'revoked';
  policy: Policy;
  ledger: BudgetEntry[];
}
interface BudgetEntry {
  attempt_id: string;
  authorization: MaintenanceAuthorizationRef;
  request_hash: string;
  reserved_units: number;
  status: 'reserved' | 'settled' | 'released';
  used_units: number;
}
export type MaintenanceAuthorizationChange = 'pause' | 'resume' | 'revoke';
const targetStatus: Record<MaintenanceAuthorizationChange, AuthorizationState['status']> = {
  pause: 'paused', resume: 'active', revoke: 'revoked',
};

function projectIdentity(root: string) {
  return createHash('sha256').update(root).digest('hex');
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function identifiers(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(identifier) && new Set(value).size === value.length;
}

function units(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validRef(value: unknown): value is MaintenanceAuthorizationRef {
  return record(value) && identifier(value.project_id) && identifier(value.grant_id) && units(value.revision) && value.revision > 0;
}

function sameRef(left: MaintenanceAuthorizationRef, right: MaintenanceAuthorizationRef) {
  return left.project_id === right.project_id && left.grant_id === right.grant_id && left.revision === right.revision;
}

function validPolicy(value: unknown): value is Policy {
  if (!record(value)) return false;
  const { mode, scopes, models, model_efforts, actions: requested, budget_limit } = value;
  return (mode === 'closeout' || mode === 'silent') && identifiers(models) && identifiers(requested)
    && (model_efforts === undefined || record(model_efforts) && Object.entries(model_efforts)
      .every(([model, effort]) => models.includes(model) && isVerificationEffort(effort)))
    && requested.every(action => actions.includes(action as MaintenanceAction)) && units(budget_limit)
    && Array.isArray(scopes) && scopes.length > 0
    && scopes.every(scope => record(scope) && identifier(scope.scope_id) && identifiers(scope.materials)
      && Object.keys(scope).every(key => key === 'scope_id' || key === 'materials'))
    && new Set(scopes.map(scope => scope.scope_id)).size === scopes.length;
}

function budgetTotals(limit: number, ledger: BudgetEntry[]) {
  let used = 0, reserved = 0;
  for (const entry of ledger) {
    if (entry.status === 'reserved') reserved += entry.reserved_units;
    else used += entry.used_units;
  }
  return { limit, used, reserved, remaining: limit - used - reserved };
}

function validLedger(value: unknown, authorization: MaintenanceAuthorizationRef, limit: number): value is BudgetEntry[] {
  if (!Array.isArray(value)) return false;
  const attempts = new Set<string>();
  for (const entry of value) {
    if (!record(entry) || !identifier(entry.attempt_id) || attempts.has(entry.attempt_id)
      || !validRef(entry.authorization) || entry.authorization.project_id !== authorization.project_id
      || entry.authorization.revision > authorization.revision || !identifier(entry.request_hash)
      || !units(entry.reserved_units) || !entry.reserved_units || !units(entry.used_units)
      || !['reserved', 'settled', 'released'].includes(entry.status as string)
      || entry.used_units > entry.reserved_units || (entry.status !== 'settled' && entry.used_units !== 0)) return false;
    attempts.add(entry.attempt_id);
  }
  return budgetTotals(limit, value).remaining >= 0;
}

async function readAuthorization(root: string): Promise<AuthorizationState | undefined> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(await canonicalProjectPath(root, stateFile), 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('知识维护授权记录不是有效 JSON，请核对原记录。');
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return;
  }
  if (!record(value) || value.schema_version !== 1 || !validRef(value.authorization)
    || !['active', 'paused', 'revoked'].includes(value.status as string) || !validPolicy(value.policy)
    || !validLedger(value.ledger, value.authorization, value.policy.budget_limit)) {
    throw new Error('知识维护授权记录格式不受支持或内容无效。');
  }
  if (value.authorization.project_id !== projectIdentity(root)) throw new Error('知识维护授权记录不属于当前项目。');
  return value as unknown as AuthorizationState;
}

const pending = {
  status: 'pending_review', reason: 'authorization_required', message: '项目尚未授权知识维护，请先复核。',
} as const;

const denialMessages = {
  project_mismatch: '授权不属于当前项目。',
  authorization_stale: '授权修订已变化，请重新核对当前授权。',
  authorization_paused: '知识维护已暂停，请先核对并恢复授权。',
  authorization_revoked: '知识维护授权已撤回，请重新授权。',
  scope_not_allowed: '当前授权未包含该业务范围。',
  material_not_allowed: '请求包含未授权材料，或缺少明确的材料清单。',
  model_not_allowed: '当前授权未批准该模型，请使用已批准的模型或重新授权。',
  effort_not_allowed: '当前授权未批准该模型使用所请求的推理强度。',
  action_not_allowed: '当前授权未批准该操作。',
  mode_not_allowed: '请求的维护模式与当前授权不符。',
  budget_reservation_required: '当前派工须先使用同一批次或尝试编号预留额度。',
  budget_exceeded: '知识维护剩余额度不足。',
  budget_attempt_conflict: '该批次或尝试编号已绑定其他请求或结算结果。',
  budget_invalid: '额度须为有效整数，结算额度不能超过预留额度。',
} as const;

function denied(reason: keyof typeof denialMessages) {
  return { status: 'denied', reason, message: denialMessages[reason] } as const;
}

function refusal(state: AuthorizationState | undefined, request: MaintenanceRequest) {
  if (!state || !request.authorization) return pending;
  if (state.status === 'revoked') return denied('authorization_revoked');
  if (state.status === 'paused') return denied('authorization_paused');
  if (!sameRef(request.authorization, state.authorization)) return denied('authorization_stale');
  const scope = state.policy.scopes.find(item => item.scope_id === request.scope_id);
  if (!scope) return denied('scope_not_allowed');
  if (!identifiers(request.materials) || request.materials.some(material => !scope.materials.includes(material))) {
    return denied('material_not_allowed');
  }
  if (!state.policy.models.includes(request.model)) return denied('model_not_allowed');
  if (request.effort !== undefined && !isVerificationEffort(request.effort)) return denied('effort_not_allowed');
  if ((request.action === 'dispatch' || request.effort !== undefined) &&
      (request.effort ?? 'low') !== (authorizedModelEffort(state.policy, request.model) ?? 'low')) return denied('effort_not_allowed');
  if (!state.policy.actions.includes(request.action)) return denied('action_not_allowed');
  if (request.action === 'dispatch' && request.mode !== state.policy.mode) return denied('mode_not_allowed');
}

function summary(state: AuthorizationState) {
  const { authorization, status, policy } = state;
  return { authorization, status, policy, budget: budgetTotals(policy.budget_limit, state.ledger) };
}

export function authorizedModelEffort(policy: Policy, model: string) {
  const efforts = policy.model_efforts;
  return efforts && Object.hasOwn(efforts, model) ? efforts[model] : undefined;
}

function dispatchFingerprint(request: MaintenanceDispatchRequest) {
  return createHash('sha256').update(JSON.stringify([
    request.scope_id, [...request.materials].sort(), request.model, request.mode,
    // 保持旧版和默认 low 的预留可重放，显式非默认强度绑定到同一笔预留。
    ...(request.effort && request.effort !== 'low' ? [request.effort] : []),
  ])).digest('hex');
}

function matchesDispatch(entry: BudgetEntry, ref: MaintenanceAuthorizationRef, request: MaintenanceDispatchRequest) {
  return sameRef(entry.authorization, ref) && entry.request_hash === dispatchFingerprint(request);
}

const windowsReplaceBusy = (code?: string) =>
  process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '');

async function replaceAuthorization(temporary: string, destination: string) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await rename(temporary, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!windowsReplaceBusy(code) || attempt === 7) throw error;
      await setTimeout(25);
    }
  }
}

async function writeAuthorization(root: string, state: AuthorizationState) {
  const temporary = await canonicalProjectPath(root, stateFile + '.' + randomUUID() + '.tmp');
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(state, null, 2) + '\n');
      await file.sync();
    } finally { await file.close(); }
    await replaceAuthorization(temporary, await canonicalProjectPath(root, stateFile));
  } finally { await rm(temporary, { force: true }); }
}

async function withAuthorizationLock<T>(root: string, operation: () => Promise<T>) {
  await mkdir(await canonicalProjectPath(root, directory), { recursive: true });
  const id = randomUUID();
  const staging = directory + '/' + id + '.claim';
  const stagingPath = await canonicalProjectPath(root, staging);
  const owner = 'owner-' + process.pid + '-' + id;
  await mkdir(stagingPath);
  try {
    return await withWriteOnceLock(root, stateFile, staging, owner, operation);
  } finally {
    // 锁取得前失败时，只清理本次调用创建的归属标记。
    await rm(await canonicalProjectPath(root, staging + '/' + owner), { force: true });
    try { await rmdir(stagingPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

export async function readMaintenanceAuthorization(project: string) {
  const state = await readAuthorization(await canonicalPath(project));
  return state ? summary(state) : pending;
}

/** 只读视图复核操作前后的授权，避免为显示状态建立写锁。 */
export async function withReadOnlyMaintenanceAuthorization<T>(project: string, request: MaintenanceRequest,
  operation: () => T | Promise<T>) {
  if (request.action !== 'read') return denied('action_not_allowed');
  const root = await canonicalPath(project);
  if (request.authorization && request.authorization.project_id !== projectIdentity(root)) return denied('project_mismatch');
  const initial = refusal(await readAuthorization(root), request);
  if (initial) return initial;
  const value = await operation();
  return refusal(await readAuthorization(root), request) ?? { status: 'allowed' as const, value };
}

async function withApprovedState<T>(
  project: string, request: MaintenanceRequest, operation: (root: string, state: AuthorizationState) => T | Promise<T>,
) {
  const root = await canonicalPath(project);
  if (request.authorization && request.authorization.project_id !== projectIdentity(root)) return denied('project_mismatch');
  const initial = refusal(await readAuthorization(root), request);
  if (initial) return initial;
  return withAuthorizationLock(root, async () => {
    const state = await readAuthorization(root);
    const latest = refusal(state, request);
    if (latest) return latest;
    return operation(root, state!);
  });
}

/**
 * 维护操作在最新授权检查通过后执行。回调只执行调用端的短时读写或派工登记，
 * 持锁期间不等待模型或人工，也不递归调用本模块。
 */
export async function withMaintenanceAuthorization<T>(
  project: string, request: MaintenanceRequest, operation: () => T | Promise<T>,
) {
  return withApprovedState(project, request, async (_root, state) => {
    if (request.action === 'dispatch') {
      const entry = state.ledger.find(item => item.attempt_id === request.attempt_id);
      if (!entry || entry.status !== 'reserved') return denied('budget_reservation_required');
      if (!matchesDispatch(entry, state.authorization, request)) return denied('budget_attempt_conflict');
    }
    return { status: 'allowed', value: await operation() } as const;
  });
}

/** 额度为本地保护单位。调用端以稳定编号预留，再登记派工。 */
export async function reserveMaintenanceBudget(project: string, request: MaintenanceDispatchRequest, requestedUnits: number) {
  if (request.action !== 'dispatch' || !identifier(request.attempt_id) || !units(requestedUnits) || !requestedUnits) {
    return denied('budget_invalid');
  }
  return withApprovedState(project, request, async (root, state) => {
    const existing = state.ledger.find(entry => entry.attempt_id === request.attempt_id);
    if (existing) {
      if (!matchesDispatch(existing, state.authorization, request) || existing.reserved_units !== requestedUnits) {
        return denied('budget_attempt_conflict');
      }
      return { status: existing.status, attempt_id: existing.attempt_id };
    }
    if (requestedUnits > summary(state).budget.remaining) return denied('budget_exceeded');
    state.ledger.push({
      attempt_id: request.attempt_id, authorization: state.authorization, request_hash: dispatchFingerprint(request),
      status: 'reserved', reserved_units: requestedUnits, used_units: 0,
    });
    await writeAuthorization(root, state);
    return { status: 'reserved', attempt_id: request.attempt_id } as const;
  });
}

/** 查证结账只读回原请求的账本状态，不返回当前业务授权或候选内容。 */
export async function readRetiredMaintenanceBudget(project: string, request: MaintenanceDispatchRequest, reservedUnits: number) {
  const root = await canonicalPath(project);
  const state = await readAuthorization(root);
  const ref = request.authorization;
  if (!state || !ref || ref.project_id !== projectIdentity(root)) return;
  const entry = state.ledger.find(item => item.attempt_id === request.attempt_id);
  if (!entry || entry.reserved_units !== reservedUnits || !matchesDispatch(entry, ref, request)) return;
  const retired = state.status === 'revoked' || !sameRef(state.authorization, ref);
  return { retired, status: entry.status, attempt_id: entry.attempt_id, used_units: entry.used_units };
}

/** 撤回或暂停后仍可记录同一笔已预留额度的结果，不能取得新的维护权限。 */
export async function finalizeMaintenanceBudget(project: string, result: MaintenanceBudgetFinalization, requireActive = false) {
  const root = await canonicalPath(project);
  if (result.authorization.project_id !== projectIdentity(root)) return denied('project_mismatch');
  if (!identifier(result.attempt_id) || (result.outcome !== 'settle' && result.outcome !== 'release')) return denied('budget_invalid');
  const used = result.outcome === 'settle' ? result.used_units : 0;
  if (!units(used)) return denied('budget_invalid');
  if (!await readAuthorization(root)) return pending;
  return withAuthorizationLock(root, async () => {
    const state = await readAuthorization(root);
    const entry = state?.ledger.find(item => item.attempt_id === result.attempt_id);
    if (!state || !entry || !sameRef(entry.authorization, result.authorization)) return denied('budget_reservation_required');
    if (requireActive && state.status !== 'active') return denied(state.status === 'revoked' ? 'authorization_revoked' : 'authorization_paused');
    if (requireActive && !sameRef(state.authorization, result.authorization)) return denied('authorization_stale');
    if (used > entry.reserved_units) return denied('budget_invalid');
    const status = result.outcome === 'settle' ? 'settled' : 'released';
    if (entry.status === 'reserved') {
      entry.status = status;
      entry.used_units = used;
      await writeAuthorization(root, state);
    } else if (entry.status !== status || entry.used_units !== used) return denied('budget_attempt_conflict');
    return { status, attempt_id: entry.attempt_id, used_units: used } as const;
  });
}

/** 调用端应先取得用户明确同意，CLI 用 --yes 确认并绑定所查看的修订。 */
export async function grantMaintenanceAuthorization(project: string, input: unknown) {
  if (!record(input) || !units(input.base_revision)
    || Object.keys(input).some(key => !['base_revision', 'mode', 'scopes', 'models', 'model_efforts', 'actions', 'budget_limit'].includes(key))) {
    throw new Error('请提供有效的授权基准修订和授权内容。');
  }
  const { base_revision, mode, scopes, models, model_efforts, actions, budget_limit } = input;
  const policy = { mode: mode === undefined ? 'closeout' : mode, scopes, models, actions, budget_limit,
    ...(model_efforts === undefined ? {} : { model_efforts }) };
  if (!validPolicy(policy)) throw new Error('请明确指定维护范围、可读材料、允许的模型、操作和预算上限。');
  const root = await canonicalPath(project);
  return withAuthorizationLock(root, async () => {
    const current = await readAuthorization(root);
    if (base_revision !== (current?.authorization.revision ?? 0)) throw new Error('授权修订已变化，请查看后重新确认。');
    const ledger = current?.ledger ?? [];
    if (budgetTotals(policy.budget_limit, ledger).remaining < 0) throw new Error('预算上限不能低于已用和已预留额度。');
    const state: AuthorizationState = {
      schema_version: 1,
      authorization: { project_id: projectIdentity(root), grant_id: randomUUID(), revision: base_revision + 1 },
      status: 'active',
      policy: { ...policy, mode: mode === undefined ? current?.policy.mode ?? policy.mode : policy.mode },
      ledger,
    };
    await writeAuthorization(root, state);
    return summary(state);
  });
}

export async function changeMaintenanceAuthorization(
  project: string, change: MaintenanceAuthorizationChange, baseRevision: number,
) {
  if (!units(baseRevision) || !baseRevision || !Object.hasOwn(targetStatus, change)) throw new Error('授权变更请求无效。');
  const root = await canonicalPath(project);
  if (!await readAuthorization(root)) return pending;
  return withAuthorizationLock(root, async () => {
    const current = await readAuthorization(root);
    if (!current || baseRevision !== current.authorization.revision) throw new Error('授权修订已变化，请查看后重新确认。');
    if (current.status === 'revoked' && change !== 'revoke') throw new Error('授权已经撤回，不能恢复或暂停，请重新授权。');
    const status = targetStatus[change];
    if (status === current.status) return summary(current);
    const state: AuthorizationState = {
      ...current,
      authorization: { ...current.authorization, revision: baseRevision + 1 },
      status,
    };
    await writeAuthorization(root, state);
    return summary(state);
  });
}
