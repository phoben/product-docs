import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { packageVersion } from '../hosts/discovery.ts';
import { queryTool, queryToolResult, startupPolicy } from './query.ts';

const versions = new Set(['2025-11-25', '2025-06-18', '2025-03-26']);
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export async function serveMcp(args: string[]) {
  const [flag, project, mode] = args;
  const policy = process.env.ONTOWICK_MCP_POLICY;
  const owner = mode === '--local-owner';
  let root, host, version;
  try {
    if (flag !== '--project' || !project || !isAbsolute(project) || args.length !== (owner ? 3 : 2) ||
        owner === (policy !== undefined)) throw new Error();
    root = await realpath(project);
    if (!(await stat(root)).isDirectory()) throw new Error();
    host = policy === undefined ? undefined : startupPolicy(policy);
    version = (await packageVersion()).version;
  } catch {
    process.stderr.write('启动 MCP 须指定有效的 --project 绝对路径，并选择 --local-owner 或配置 ONTOWICK_MCP_POLICY。\n');
    process.exitCode = 1;
    return;
  }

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
    else if (method === 'tools/list') respond({ tools: [queryTool] });
    else if (method === 'tools/call') {
      if (!object(params) || params.name !== queryTool.name) { fail(-32602, '未知的 MCP 工具'); continue; }
      const operation = queryToolResult(root, params.arguments ?? {}, host)
        .then(result => { respond(result); }, () => { fail(-32603, '无法执行本机查询'); });
      pending.add(operation);
      void operation.finally(() => pending.delete(operation));
    } else fail(-32601, '不支持该 MCP 方法');
  }
  await Promise.all(pending);
}
