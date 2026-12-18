import { Ajv } from 'ajv';
import { queryKnowledge, queryLocalKnowledge, type QueryHost, type QueryRequest } from '../../core/query/index.ts';
import { readTaskContext, type TaskContextRequest } from '../../core/orchestration/task-context.ts';

const string = { type: 'string', minLength: 1 };
const positive = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const fields = (properties: Record<string, object>, required: string[] = []) =>
  ({ type: 'object', additionalProperties: false, properties, required });
const values = (value: object) => ({ type: 'object', additionalProperties: value });
const textFields = (names: string[]) => Object.fromEntries(names.map(name => [name, string]));
const operationFields = ['actor', 'warehouse', 'case_id', 'state_id', 'action_id', 'at', 'operation_key'];
export const queryTool = {
  name: 'ontowick_query',
  description: '在启动时固定的项目中查询已采纳知识。支持业务规则判断、操作追踪、影响定位和双时点回放，返回结论、引用及时效。',
  annotations: { openWorldHint: false },
  inputSchema: { ...fields({
    ...textFields(['domain', 'kind', 'role', 'cursor']), text: { ...string, pattern: '\\S' },
    revision: positive, maxTokens: positive, locate: { type: 'boolean' }, overview: { type: 'boolean' },
    purpose: { enum: ['development', 'delivery'] },
    time: fields({ valid_at: string, known_at: string, conditions: values(string) }, ['valid_at', 'known_at']),
    receipt: fields({ ...textFields(['ordered', 'incoming', 'received', 'unit']),
      conditions: values({ anyOf: [string, fields({ mode: { const: 'not_applicable' } }, ['mode'])] }) },
      ['ordered', 'incoming', 'unit', 'conditions']),
    operation: fields({ ...textFields(operationFields), fields: values({ type: ['string', 'number', 'boolean'] }) },
      [...operationFields, 'fields']),
    impactFrom: { type: 'string', pattern: '^run_[0-9a-f-]{36}$' },
  }), anyOf: [{ required: ['text'] }, { required: ['kind'] },
    { required: ['overview'], properties: { overview: { const: true } } }] },
};

const ajv = new Ajv({ allowUnionTypes: true, ownProperties: true });
const validQuery = ajv.compile<QueryRequest>(queryTool.inputSchema);
export const contextTool = {
  name: 'ontowick_context',
  description: '只读查询当前项目已登记的子问题。回答业务问题时可用 format=conclusions 获取简要结论、条件、引用及是否可采用，沿原格式续查。仅在明确要求整批严格验收时才指定 requireEvidenceMode。',
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: fields({ taskId: string, goal: string, maxTokens: positive, cursor: string, format: { const: 'conclusions' },
    requireEvidenceMode: { const: 'strict' } }, ['taskId', 'goal']),
};
const validContext = ajv.compile<TaskContextRequest>(contextTool.inputSchema);
export async function queryToolResult(root: string, args: unknown, host?: QueryHost) {
  const result = !validQuery(args) ? { status: 'blocked', code: 'INVALID_MCP_QUERY', message: '请按工具定义提供查询参数' }
    : args.role !== undefined && (!host?.roles || !Object.hasOwn(host.roles, args.role))
      ? { status: 'blocked', code: 'QUERY_ACCESS_DENIED', message: '当前连接没有该角色的查询授权' }
      : await (host ? queryKnowledge(root, args, host) : queryLocalKnowledge(root, args));
  return toolResult(result);
}

export async function contextToolResult(root: string, args: unknown, host?: QueryHost) {
  if (!validContext(args)) return toolResult({ status: 'blocked', code: 'INVALID_MCP_QUERY', message: '请按工具定义提供分题查询参数' });
  const result = await readTaskContext(root, args, host);
  return toolResult(result, args.format === 'conclusions');
}

function toolResult(result: object, structuredOnly = false) {
  const isError = 'status' in result && result.status === 'blocked';
  return { content: structuredOnly && !isError ? [] : [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result, isError };
}
