import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { queryKnowledge, type QueryHost, type QueryRequest } from './core/query/index.ts';
import { readTaskContext, type TaskContextRequest } from './core/orchestration/task-context.ts';
import { createDeliverySession, type DeliveryTask, type DeliveryReceipt } from './core/orchestration/task-delivery.ts';
import { validAnswerEvidence } from './core/orchestration/task-adoption.ts';
export type { DeliveryTask, DeliveryReceipt } from './core/orchestration/task-delivery.ts';
export { evidenceCapabilities } from './core/orchestration/evidence-mode.ts';
import { digest, object } from './schema/knowledge.ts';

export type QueryAuthorization = QueryHost;
export type SdkQueryRequest = Omit<QueryRequest, 'impactFrom'>;
export type SdkContextRequest = TaskContextRequest;
export type OpenQueryOptions = { root: string; authorization: QueryAuthorization;
  refreshAuthorization?: () => QueryAuthorization | Promise<QueryAuthorization>; includeDevelopmentTasks?: boolean };

const requestFields = {
  text: true, domain: true, kind: true, locate: true, overview: true, revision: true, time: true,
  purpose: true, role: true, maxTokens: true, cursor: true, receipt: true, operation: true,
} satisfies Record<keyof SdkQueryRequest, true>;

function blocked<Code extends string>(code: Code, message: string) {
  return { status: 'blocked' as const, code, message };
}

const invalidRequest = () => blocked('INVALID_QUERY_REQUEST', '请使用 SDK 支持的查询字段及类型');
const scopeChanged = () => blocked('QUERY_SCOPE_CHANGED', '项目目录已变化，请核对项目后重新打开查询');
const closed = () => blocked('QUERY_CLOSED', '查询已关闭，请重新打开');
const accessChanged = () => blocked('QUERY_ACCESS_CHANGED', '查询授权不可用或已变化，请重新查询');
const invalidAuthorization = () => Object.assign(
  new Error('请由宿主提供调用身份、授权版本、对象修订和至少 32 字节的游标密钥'),
  { code: 'INVALID_QUERY_AUTHORIZATION' },
);

// 共享分页结果保留查询信封中的 status，泛型返回类型会省略该字段。
type CoreQueryResult = Awaited<ReturnType<typeof queryKnowledge>> & { status: 'completed' | 'blocked' };
type ClientError = ReturnType<typeof invalidRequest | typeof scopeChanged | typeof closed | typeof accessChanged>;
export type SdkQueryResult = CoreQueryResult | ClientError;
export type SdkContextResult = Awaited<ReturnType<typeof readTaskContext>> | ClientError;
type DeliverySession = ReturnType<typeof createDeliverySession>;
export type SdkDeliveryResult = Awaited<ReturnType<DeliverySession['prepare']>> | ClientError;
export type SdkDeliveryDetails = Awaited<ReturnType<DeliverySession['details']>> | ClientError;
export type QueryClient = {
  query(request: SdkQueryRequest): Promise<SdkQueryResult>;
  context(request: SdkContextRequest): Promise<SdkContextResult>;
  prepareDelivery(task: DeliveryTask, receipt?: DeliveryReceipt): Promise<SdkDeliveryResult>;
  deliveryDetails(task: DeliveryTask, receipt?: DeliveryReceipt): Promise<SdkDeliveryDetails>;
  close(): Promise<void>;
};

function deliveryInput(task: DeliveryTask, receipt?: DeliveryReceipt) {
  if (!object(task) || Object.keys(task).some(key => key !== 'taskId' && key !== 'goal') ||
      typeof task.taskId !== 'string' || typeof task.goal !== 'string') return;
  if (receipt !== undefined && (!object(receipt) || !(receipt.kind === 'answer' &&
      Object.keys(receipt).every(key => key === 'kind' || key === 'answerEvidence') && validAnswerEvidence(receipt.answerEvidence) ||
      receipt.kind === 'development' && Object.keys(receipt).every(key => key === 'kind' || key === 'result') && object(receipt.result)))) return;
  try { return { task: { taskId: task.taskId, goal: task.goal }, receipt: structuredClone(receipt) }; }
  catch { return; }
}

function cloneAuthorization(authorization: QueryAuthorization) {
  if (!authorization || typeof authorization.subject !== 'string' || !authorization.subject.trim() ||
      typeof authorization.permissionVersion !== 'string' || !authorization.permissionVersion.trim() ||
      !Array.isArray(authorization.records) ||
      !(authorization.cursorKey instanceof Uint8Array) || authorization.cursorKey.byteLength < 32) {
    throw invalidAuthorization();
  }
  const { now, cursorKey, ...grants } = authorization;
  try { return { ...structuredClone(grants), now, cursorKey: new Uint8Array(cursorKey) }; }
  catch { throw invalidAuthorization(); }
}

export async function openQuery(options: OpenQueryOptions): Promise<QueryClient> {
  const { root, authorization, refreshAuthorization, includeDevelopmentTasks } = options ?? {};
  const host = cloneAuthorization(authorization);
  const directory = typeof root === 'string' && isAbsolute(root) ? await realpath(root).catch(() => undefined) : undefined;
  const project = directory ? await lstat(directory, { bigint: true }).catch(() => undefined) : undefined;
  if (!directory || !project?.isDirectory()) {
    throw Object.assign(new Error('请指定可访问的项目绝对目录'), { code: 'INVALID_QUERY_ROOT' });
  }
  const delivery = createDeliverySession(directory, includeDevelopmentTasks === true);
  const sameDirectory = async () => {
    const current = await lstat(directory, { bigint: true }).catch(() => undefined);
    return current?.isDirectory() && current.dev === project.dev && current.ino === project.ino;
  };
  const pending = new Set<Promise<unknown>>();
  const refreshed = async () => {
    if (!refreshAuthorization) return host;
    const current = cloneAuthorization(await refreshAuthorization());
    if (current.subject === host.subject) return current;
    current.cursorKey.fill(0);
    throw invalidAuthorization();
  };
  const readAuthorization = () => refreshed().catch(() => undefined);
  const fingerprint = ({ now: _now, ...current }: QueryAuthorization) => digest(current);
  const run = async <Result>(operation: (snapshot: QueryAuthorization) => Promise<Result>) => {
    if (!await sameDirectory()) return scopeChanged();
    const current = await readAuthorization();
    if (!current) return accessChanged();
    try {
      const result = await operation(current);
      if (!await sameDirectory()) return scopeChanged();
      if (!refreshAuthorization) return result;
      const latest = await readAuthorization();
      try { return latest && fingerprint(latest) === fingerprint(current) ? result : accessChanged(); }
      finally { latest?.cursorKey.fill(0); }
    } finally {
      if (refreshAuthorization) current.cursorKey.fill(0);
    }
  };
  const tracked = async <Result>(operation: (snapshot: QueryAuthorization) => Promise<Result>) => {
    const result = run(operation);
    pending.add(result);
    try { return await result; }
    finally { pending.delete(result); }
  };
  let closing: Promise<void> | undefined;
  return {
    async query(request: SdkQueryRequest) {
      if (closing) return closed();
      if (!object(request) || Object.keys(request).some(key => !Object.hasOwn(requestFields, key))) return invalidRequest();
      let snapshot;
      try { snapshot = structuredClone(request); }
      catch { return invalidRequest(); }
      const { text, domain, kind, role, locate, overview, time } = snapshot;
      if ([text, domain, kind, role].some(value => value !== undefined && typeof value !== 'string') ||
          [locate, overview].some(value => value !== undefined && typeof value !== 'boolean') ||
          time !== undefined && !object(time)) return invalidRequest();
      return tracked(current => queryKnowledge(directory, snapshot, current) as Promise<CoreQueryResult>);
    },
    async context(request: SdkContextRequest) {
      if (closing) return closed();
      if (!object(request) || Object.keys(request).some(key => !['taskId', 'goal', 'maxTokens', 'cursor', 'format', 'requireEvidenceMode'].includes(key)) ||
          typeof request.taskId !== 'string' || typeof request.goal !== 'string' || request.format !== undefined && request.format !== 'conclusions') return invalidRequest();
      const { taskId, goal, maxTokens, cursor, format, requireEvidenceMode } = request;
      const result = await tracked(current => delivery.context({ taskId, goal, maxTokens, cursor, format, requireEvidenceMode }, current));
      if (!('result' in result)) return result;
      if (result.receipt) delivery.record({ taskId, goal }, result.receipt);
      return result.result;
    },
    async prepareDelivery(task, receipt) {
      if (closing) return closed();
      const input = deliveryInput(task, receipt);
      if (!input) return invalidRequest();
      return tracked(current => delivery.prepare(input.task, current, input.receipt));
    },
    async deliveryDetails(task, receipt) {
      if (closing) return closed();
      const input = deliveryInput(task, receipt);
      if (!input) return invalidRequest();
      return tracked(current => delivery.details(input.task, current, input.receipt));
    },
    close() {
      // 共享查询按次关闭索引。等待已接收的请求完成后再清除本会话的密钥副本。
      closing ??= Promise.allSettled(pending).then(() => { delivery.clear(); host.cursorKey.fill(0); });
      return closing;
    },
  };
}
