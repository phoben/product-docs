import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { queryKnowledge, type QueryHost, type QueryRequest } from './core/query/index.ts';
import { object } from './schema/knowledge.ts';

export type QueryAuthorization = QueryHost;
export type SdkQueryRequest = Omit<QueryRequest, 'impactFrom'>;
export type OpenQueryOptions = { root: string; authorization: QueryAuthorization };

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
const invalidAuthorization = () => Object.assign(
  new Error('请由宿主提供调用身份、授权版本、对象修订和至少 32 字节的游标密钥'),
  { code: 'INVALID_QUERY_AUTHORIZATION' },
);

// 共享分页结果保留查询信封中的 status，泛型返回类型会省略该字段。
type CoreQueryResult = Awaited<ReturnType<typeof queryKnowledge>> & { status: 'completed' | 'blocked' };
export type SdkQueryResult = CoreQueryResult | ReturnType<typeof invalidRequest | typeof scopeChanged | typeof closed>;
export type QueryClient = { query(request: SdkQueryRequest): Promise<SdkQueryResult>; close(): Promise<void> };

export async function openQuery(options: OpenQueryOptions): Promise<QueryClient> {
  const { root, authorization } = options ?? {};
  if (!authorization || typeof authorization.subject !== 'string' || !authorization.subject.trim() ||
      typeof authorization.permissionVersion !== 'string' || !authorization.permissionVersion.trim() ||
      !Array.isArray(authorization.records) ||
      !(authorization.cursorKey instanceof Uint8Array) || authorization.cursorKey.byteLength < 32) {
    throw invalidAuthorization();
  }
  const { now, cursorKey, ...grants } = authorization;
  let host: QueryAuthorization;
  try { host = { ...structuredClone(grants), now, cursorKey: new Uint8Array(cursorKey) }; }
  catch { throw invalidAuthorization(); }
  const directory = typeof root === 'string' && isAbsolute(root) ? await realpath(root).catch(() => undefined) : undefined;
  const project = directory ? await lstat(directory, { bigint: true }).catch(() => undefined) : undefined;
  if (!directory || !project?.isDirectory()) {
    throw Object.assign(new Error('请指定可访问的项目绝对目录'), { code: 'INVALID_QUERY_ROOT' });
  }
  const sameDirectory = async () => {
    const current = await lstat(directory, { bigint: true }).catch(() => undefined);
    return current?.isDirectory() && current.dev === project.dev && current.ino === project.ino;
  };
  const run = async (request: SdkQueryRequest) => {
    if (!await sameDirectory()) return scopeChanged();
    const result = await queryKnowledge(directory, request, host) as CoreQueryResult;
    return await sameDirectory() ? result : scopeChanged();
  };
  const pending = new Set<ReturnType<typeof run>>();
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
      const result = run(snapshot);
      pending.add(result);
      try { return await result; }
      finally { pending.delete(result); }
    },
    close() {
      // 共享查询按次关闭索引。等待已接收的请求完成后再清除本会话的密钥副本。
      closing ??= Promise.allSettled(pending).then(() => { host.cursorKey.fill(0); });
      return closing;
    },
  };
}
