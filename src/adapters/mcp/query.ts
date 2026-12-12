import { randomBytes } from 'node:crypto';
import { Ajv } from 'ajv';
import { queryKnowledge, queryLocalKnowledge, type QueryHost, type QueryRequest } from '../../core/query/index.ts';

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
type Policy = Pick<QueryHost, 'subject' | 'permissionVersion' | 'records' | 'delivery' | 'roles'>;
const pins = { type: 'array', items: fields({ id: string, revision: positive }, ['id', 'revision']) };
const validPolicy = ajv.compile<Policy>(fields({
  subject: string, permissionVersion: string, records: pins, delivery: pins,
  roles: values(pins),
}, ['subject', 'permissionVersion', 'records']));

export function startupPolicy(encoded: string): QueryHost {
  const policy: unknown = JSON.parse(encoded);
  if (!validPolicy(policy)) throw new Error('MCP 授权配置无效');
  // 密钥仅存活于本次连接，重连时须从第一页重新查询。
  return { ...policy, cursorKey: randomBytes(32) };
}

export async function queryToolResult(root: string, args: unknown, host?: QueryHost) {
  const result = !validQuery(args) ? { status: 'blocked', code: 'INVALID_MCP_QUERY', message: '请按工具定义提供查询参数' }
    : args.role !== undefined && (!host?.roles || !Object.hasOwn(host.roles, args.role))
      ? { status: 'blocked', code: 'QUERY_ACCESS_DENIED', message: '当前连接没有该角色的查询授权' }
      : await (host ? queryKnowledge(root, args, host) : queryLocalKnowledge(root, args));
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
    isError: 'status' in result && result.status === 'blocked' };
}
