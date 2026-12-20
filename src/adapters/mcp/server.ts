import { randomBytes } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { packageVersion } from '../hosts/discovery.ts';
import { contextTool, contextToolResult, deliveryToolResult, detailsTool, queryTool, queryToolResult, summaryTool } from './query.ts';
import { fileQueryPolicy, startupPolicy } from '../../core/query/policy.ts';
import { digest } from '../../schema/knowledge.ts';
import { createDeliverySession } from '../../core/orchestration/task-delivery.ts';
import type { ContributionQueryReceipt } from '../../core/orchestration/task-contribution.ts';
import type { TaskContextRequest } from '../../core/orchestration/task-context.ts';

const versions = new Set(['2025-11-25', '2025-06-18', '2025-03-26']);
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export async function serveMcp(args: string[]) {
  const [flag, project, mode] = args;
  if (flag === '--rag-release') {
    try {
      if (args.length !== 2) throw new Error();
      const { ragReader } = await import('./rag.ts');
      const reader = await ragReader(project);
      await serveMcpConnection((await packageVersion()).version, reader.tools, reader.invoke);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const denied = message === '当前查询授权不可用' || message === '查询授权不可用';
      process.stderr.write(JSON.stringify(denied
        ? { status: 'denied', code: 'RAG_QUERY_UNAUTHORIZED' }
        : { status: 'failed', code: 'RAG_MCP_STARTUP_FAILED' }) + '\n');
      process.stderr.write(denied
        ? 'RAG MCP 授权不可用。\n'
        : '启动 RAG MCP 须指定可核对的发布回执绝对路径、本机检索凭据和受信宿主授权。\n');
      process.exitCode = 1;
    }
    return;
  }
  const policy = process.env.ONTOWICK_MCP_POLICY;
  const policyFile = process.env.ONTOWICK_QUERY_POLICY_FILE;
  const owner = mode === '--local-owner';
  const connectionKey = randomBytes(32);
  let root, host, version, directory;
  let subject: string | undefined;
  try {
    if (flag !== '--project' || !project || !isAbsolute(project) || args.length !== (owner ? 3 : 2) ||
        [owner, policy !== undefined, policyFile !== undefined].filter(Boolean).length !== 1) throw new Error();
    root = await realpath(project);
    directory = await lstat(root, { bigint: true });
    if (!directory.isDirectory()) throw new Error();
    host = policy === undefined ? undefined : startupPolicy(policy);
    if (policyFile !== undefined) subject = (await fileQueryPolicy(root, policyFile, connectionKey)).subject;
    version = (await packageVersion()).version;
  } catch {
    process.stderr.write('启动 MCP 须指定有效的 --project 绝对路径，并选择本机所有者或一种宿主授权。\n');
    process.exitCode = 1;
    return;
  }
  const sameDirectory = async () => {
    const current = await lstat(root, { bigint: true });
    return current.isDirectory() && current.dev === directory.dev && current.ino === directory.ino;
  };
  const delivery = owner ? undefined : createDeliverySession(root);
  const tools = [queryTool, contextTool, ...(delivery ? [summaryTool, detailsTool] : [])];
    await serveMcpConnection(version, async () => tools, async (name, requestArgs) => {
    if (!await sameDirectory()) throw new Error();
    const authorization = policyFile === undefined ? host : await fileQueryPolicy(root, policyFile, connectionKey);
    if (policyFile !== undefined && authorization?.subject !== subject) throw new Error();
    let captured: { task: TaskContextRequest; receipt: ContributionQueryReceipt } | undefined;
    const result = name === queryTool.name ? await queryToolResult(root, requestArgs, authorization)
      : name === contextTool.name ? await contextToolResult(root, requestArgs, authorization, delivery && authorization ? async task => {
        const { result, receipt } = await delivery.context(task, authorization);
        if (receipt) captured = { task, receipt };
        return result;
      } : undefined)
      : await deliveryToolResult(requestArgs, task => name === summaryTool.name
        ? delivery!.prepare(task, authorization!) : delivery!.details(task, authorization!));
    if (!await sameDirectory() || policyFile !== undefined &&
        digest(authorization) !== digest(await fileQueryPolicy(root, policyFile, connectionKey))) throw new Error();
    if (captured) delivery?.record(captured.task, captured.receipt);
    return result;
  });
}

async function serveMcpConnection(version: string, tools: () => Promise<{ name: string }[]>,
  invoke: (name: string, args: unknown) => Promise<object>) {
  let phase: 'initial' | 'awaiting' | 'ready' = 'initial';
  const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let request: unknown;
    try { request = JSON.parse(line); }
    catch { send({ id: null, error: { code: -32700, message: '无法解析 MCP 消息' } }); continue; }
    const id = object(request) ? request.id : undefined;
    const requestId = typeof id === 'string' || typeof id === 'number';
    const fail = (code: number, message: string) => send({ id: requestId ? id : null, error: { code, message } });
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        id !== undefined && !requestId) {
      fail(-32600, '无效的 MCP 请求');
      continue;
    }
    const { method, params } = request;
    if (id === undefined) {
      if (method === 'notifications/initialized' && phase === 'awaiting') phase = 'ready';
      continue;
    }
    const respond = (result: object) => send({ id, result });
    if (method === 'ping') respond({});
    else if (method === 'initialize' && phase === 'initial') {
      if (!object(params) || typeof params.protocolVersion !== 'string' || !object(params.clientInfo) || !object(params.capabilities)) {
        fail(-32602, '初始化参数无效');
        continue;
      }
      phase = 'awaiting';
      respond({ protocolVersion: versions.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25',
        capabilities: { tools: {} }, serverInfo: { name: 'ontowick', version } });
    } else if (phase !== 'ready') fail(-32002, 'MCP 连接尚未完成初始化');
    else if (method === 'tools/list') respond({ tools: await tools() });
    else if (method === 'tools/call') {
      const available = await tools();
      if (!object(params) || typeof params.name !== 'string' || !available.some(tool => tool.name === params.name)) {
        fail(-32602, '未知的 MCP 工具');
        continue;
      }
      const { name } = params;
      const operation = invoke(name, params.arguments ?? {})
        .then(result => { respond(result); }, () => { fail(-32603, '无法执行本机查询'); });
      pending.add(operation);
      void operation.finally(() => pending.delete(operation));
    } else fail(-32601, '不支持该 MCP 方法');
  }
  await Promise.all(pending);
}
