import { randomBytes } from 'node:crypto';
import { Ajv } from 'ajv';
import { object } from '../../schema/knowledge.ts';
import { readExternalAuthority } from '../knowledge/evaluation.ts';
import type { QueryHost } from './access.ts';

const string = { type: 'string', minLength: 1, pattern: '\\S' };
const positive = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const fields = (properties: Record<string, object>, required: string[] = []) =>
  ({ type: 'object', additionalProperties: false, properties, required });
const values = (value: object) => ({ type: 'object', additionalProperties: value });
const pins = { type: 'array', items: fields({ id: string, revision: positive }, ['id', 'revision']) };
type Policy = Omit<QueryHost, 'cursorKey' | 'now'>;
const validPolicy = new Ajv({ ownProperties: true }).compile<Policy>(fields({
  subject: string, permissionVersion: string, records: pins, delivery: pins,
  roles: values(pins), sourceVersions: values(string), checkProfile: string,
  checkReports: { type: 'array', items: fields({ id: string, bundleDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
    ['id', 'bundleDigest']) },
  taskContexts: { type: 'array', items: fields({ id: string, sha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' } },
    ['id', 'sha256']) },
  evaluationAuthority: { type: 'object', required: ['version', 'entries'],
    properties: { version: { const: 1 }, entries: { type: 'array' }, host: { type: 'object' } }, additionalProperties: false },
}, ['subject', 'permissionVersion', 'records']));

function checkedPolicy(policy: unknown) {
  if (!validPolicy(policy)) throw new Error('查询授权不可用');
  return policy;
}

export function startupPolicy(encoded: string): QueryHost {
  return { ...checkedPolicy(JSON.parse(encoded)), cursorKey: randomBytes(32) };
}

export async function fileQueryPolicy(root: string, path: string, connectionKey?: Uint8Array): Promise<QueryHost> {
  const value = await readExternalAuthority(root, path);
  if (!object(value)) throw new Error('查询授权不可用');
  const { cursor_secret, ...policy } = value;
  // CLI 每次启动仍能继续同一身份的查询。MCP 游标只在原连接生效。
  if (!connectionKey && (typeof cursor_secret !== 'string' || !/^[a-f0-9]{64}$/i.test(cursor_secret))) {
    throw new Error('查询授权不可用');
  }
  return { ...checkedPolicy(policy), cursorKey: connectionKey ?? Buffer.from(cursor_secret as string, 'hex') };
}
