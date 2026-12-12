import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ObservationBlock } from './observation-context.ts';

export interface NonWebReference { file: string; block_id: string }
export interface NonWebCheck {
  id: string;
  text_ref: NonWebReference;
  stream?: 'stdout' | 'stderr';
  type: 'contains' | 'json';
  path?: string[];
  expected: unknown;
}
export interface NonWebStepResult {
  step_id: string;
  status: 'passed' | 'failed' | 'not_run';
  assertions: { id: string; text_ref: NonWebReference; passed: boolean; observed_scope?: string }[];
  exit_code?: number | null;
  http_status?: number;
  stdout_sha256?: string;
  stderr_sha256?: string;
  response_sha256?: string;
  timed_out?: boolean;
  reason?: string;
}
export interface NonWebResult {
  run_id: string;
  journey_id: string;
  runner: 'cli' | 'http';
  status: 'passed' | 'failed' | 'blocked';
  role: string;
  environment_id: string;
  source_versions: Record<string, string>;
  observed_build_version: string | null;
  collected_at: string;
  steps: NonWebStepResult[];
  reason?: string;
  observation_block?: ObservationBlock;
}
export const responseHash = (value: string) => createHash('sha256').update(value).digest('hex');
export function responseCheck(text: string, check: NonWebCheck): boolean {
  if (check.type === 'contains') return typeof check.expected === 'string' && text.includes(check.expected);
  if (check.type !== 'json') return false;
  try {
    let value: unknown = JSON.parse(text);
    for (const key of check.path ?? []) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return false;
      value = (value as Record<string, unknown>)[key];
    }
    return isDeepStrictEqual(value, check.expected);
  } catch { return false; }
}
export function validSources(target: Record<string, string>, actual: Record<string, string>): boolean {
  return Object.keys(target).length > 0 && Object.keys(target).length === Object.keys(actual).length
    && Object.keys(target).every(key => typeof target[key] === 'string' && target[key].length > 0 && actual[key] === target[key]);
}
export function boundedTimeout(value = 5000): number {
  if (!Number.isFinite(value) || value < 50 || value > 120000) throw new Error('执行超时必须在 50 至 120000 毫秒之间。');
  return value;
}

