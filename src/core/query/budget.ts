import { execFile } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { digest, knowledgeInstant, object, type KnowledgeRecord } from '../../schema/knowledge.ts';
import type { QueryHost } from './access.ts';
import type { QueryRequest } from './index.ts';

const git = promisify(execFile);
const estimate = (value: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3);
const method = 'utf8_bytes_div_3';
export const cursorError = () => ({ status: 'blocked', code: 'CURSOR_INVALID',
  message: '续查条件已变化或游标无效，请从第一页重新查询' });

export function validateBudget(request: QueryRequest, host?: QueryHost) {
  if (request.maxTokens !== undefined && (!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1)) {
    return { status: 'blocked', code: 'INVALID_QUERY_BUDGET', message: '输出预算须为正整数' };
  }
  if (request.cursor !== undefined && (typeof request.cursor !== 'string' || !/^[0-9]{1,15}\.[a-zA-Z0-9_-]{43}$/.test(request.cursor))) {
    return cursorError();
  }
  if (host && (!(host.cursorKey instanceof Uint8Array) || host.cursorKey.length < 32)
      && (request.cursor !== undefined || request.maxTokens !== undefined)) {
    return { status: 'blocked', code: 'QUERY_CURSOR_UNAVAILABLE', message: '宿主须为受限查询配置续查密钥' };
  }
}

export async function cursorBinding(root: string, request: QueryRequest, host: QueryHost | undefined,
  view: ReadonlySet<string> | undefined, revisions: string[], records: Iterable<KnowledgeRecord>, now: number, observed?: unknown) {
  const directory = await realpath(root);
  let checkout: string;
  try {
    const result = await git('git', ['rev-parse', '--git-dir', 'HEAD', '--abbrev-ref', 'HEAD'],
      { cwd: directory, encoding: 'utf8', timeout: 2500 });
    checkout = result.stdout.trim();
  } catch (error) {
    // Windows 沙箱可能在返回 Promise 前拒绝启动 Git。
    checkout = (error as { stdout?: string }).stdout?.trim() ?? '';
  }
  const interval = { from: -Infinity, to: Infinity };
  const consider = (value: unknown) => {
    if (typeof value !== 'string') return;
    const boundary = knowledgeInstant(value);
    if (boundary <= now) interval.from = Math.max(interval.from, boundary);
    if (boundary > now) interval.to = Math.min(interval.to, boundary);
  };
  if (!request.time && request.revision === undefined) {
    for (const record of records) {
      for (const period of [record.valid_time, record.record_time]) {
        if (object(period)) { consider(period.from); consider(period.to); }
      }
      for (const instant of [record.collected_at, record.occurred_at, record.revoked_at]) consider(instant);
    }
  }
  const { text, domain, kind, locate, overview, revision, time, purpose, role, receipt, operation } = request;
  const binding = digest({ contract: 1, query: { text, domain, kind, locate, overview, revision, time, purpose, role, receipt, operation },
    directory, checkout, revisions, interval,
    permission: host ? [host.subject, host.permissionVersion, [...view!].sort()] : [...view ?? []].sort(),
    sources: host?.sourceVersions, check_profile: host?.checkProfile, observed });
  return (offset: number) => {
    const payload = binding + ':' + offset;
    // 独立 CLI 的调用者已有项目文件访问权；隔离宿主使用仅服务端持有的密钥。
    const signature = host ? createHmac('sha256', host.cursorKey) : createHash('sha256');
    return offset + '.' + signature.update(payload).digest('base64url');
  };
}

export function paginate<T>(summary: Record<string, unknown>, results: T[], compact: ((hit: T) => T) | undefined,
  maxTokens: number | undefined, cursor: string | undefined, seal: (offset: number) => string,
  progress?: (next: number) => Record<string, unknown>) {
  const offset = cursor ? Number(cursor.split('.')[0]) : 0;
  if (cursor) {
    const expected = Buffer.from(seal(offset));
    const actual = Buffer.from(cursor);
    if (offset >= results.length || expected.length !== actual.length || !timingSafeEqual(expected, actual)) return cursorError();
  }
  const limit = maxTokens ?? Infinity;
  const envelope = (items: T[], next: number, shortened: boolean) => {
    const more = next < results.length;
    const page = { ...summary, ...progress?.(next), total: results.length, results: items, truncated: more || shortened,
      ...(more ? { next_cursor: seal(next) } : {}),
      ...(shortened ? { detail_cursor: seal(offset) } : {}),
      ...(more || shortened ? { truncation_reason: !items.length ? 'budget_too_small' : 'output_budget' } : {}),
      budget: { method, max_tokens: maxTokens ?? null, estimated_tokens: 0 } };
    // 估算计入响应本身的估算字段，直到其位数稳定。
    while (page.budget.estimated_tokens !== estimate(page)) page.budget.estimated_tokens = estimate(page);
    return page;
  };
  const full = envelope(results.slice(offset), results.length, false);
  if (full.budget.estimated_tokens <= limit) return full;
  let page = envelope([], offset, false);
  const items: T[] = [];
  let shortened = false;
  for (let i = offset; i < results.length; i++) {
    const hit = results[i];
    items.push(hit);
    let next = envelope(items, i + 1, shortened);
    if (next.budget.estimated_tokens > limit) {
      if (!compact) { items.pop(); break; }
      items[items.length - 1] = compact(hit);
      next = envelope(items, i + 1, true);
      if (next.budget.estimated_tokens > limit) { items.pop(); break; }
      shortened = true;
    }
    page = next;
  }
  if (progress && !items.length && (page.budget.estimated_tokens > limit || offset < results.length)) {
    return { status: 'needs_agent', code: 'QUERY_BUDGET_TOO_SMALL', message: '请提高预算后继续查询',
      minimum_tokens: offset < results.length ? envelope([results[offset]], offset + 1, false).budget.estimated_tokens
        : page.budget.estimated_tokens, ...(offset < results.length
        ? { more_required: true, next_action: 'CONTINUE_QUERY', next_cursor: seal(offset) } : {}) };
  }
  return page;
}
