import { randomUUID } from 'node:crypto';
import { boundedTimeout, responseCheck, responseHash, validSources, type NonWebCheck, type NonWebReference, type NonWebResult } from './common.ts';
import { checkRuntimeBuild, runtimeContextMismatch, type ObservationExecution } from './observation-context.ts';

export interface HttpJourneyPlan {
  id: string;
  role: string;
  target_sources: Record<string, string>;
  environment: {
    id: string;
    base_url: string;
    headers?: Record<string, string>;
    source_versions: Record<string, string>;
    expected_build_version: string;
    version_path: string;
    version_field: string;
  };
  steps: { id: string; text_ref: NonWebReference; path: string; method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: unknown; expected_status: number; checks: NonWebCheck[]; timeout_ms?: number }[];
}

function sameEnvironment(path: string, base: string) {
  const url = new URL(path, base);
  if (url.origin !== new URL(base).origin || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('请求必须属于配置的环境，地址不能内嵌凭据。');
  return url;
}
async function responseText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 1024 * 1024) { await reader.cancel(); throw new Error('响应超过 1 MiB 执行预算。'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

/** 请求头、请求体和响应正文不写入返回的证据，避免记录令牌或个人数据。 */
export async function runHttpJourney(plan: HttpJourneyPlan, expectedContext?: ObservationExecution): Promise<NonWebResult> {
  const result: NonWebResult = {
    run_id: `run_${randomUUID()}`, journey_id: plan.id, runner: 'http', status: 'blocked', role: plan.role,
    environment_id: plan.environment.id, source_versions: plan.environment.source_versions,
    observed_build_version: null, collected_at: new Date().toISOString(),
    steps: plan.steps.map(step => ({ step_id: step.id, status: 'not_run', assertions: [] })),
  };
  if (!validSources(plan.target_sources, plan.environment.source_versions) || !plan.environment.expected_build_version
    || !plan.environment.id || !plan.role) { result.reason = '来源或运行环境版本未知或不一致。'; return result; }
  if (plan.steps.length === 0 || new Set(plan.steps.map(step => step.id)).size !== plan.steps.length
    || plan.steps.some(step => !step.text_ref?.block_id || !Number.isInteger(step.expected_status)
      || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(step.method) || step.checks.length === 0
      || new Set(step.checks.map(check => check.id)).size !== step.checks.length
      || step.checks.some(check => !check.id || !check.text_ref?.block_id || check.stream === 'stderr'))) {
    result.reason = '步骤必须有唯一编号、正文引用、请求方法、预期状态和结果检查项。'; return result;
  }
  const environment = plan.environment;
  async function probe() {
    const probe = await fetch(sameEnvironment(environment.version_path, environment.base_url), {
      headers: environment.headers, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!probe.ok) { result.reason = '无法探测 HTTP 环境运行版本。'; return false; }
    const value: unknown = JSON.parse(await responseText(probe));
    result.observed_build_version = checkRuntimeBuild(value, environment.version_field);
    if (result.observed_build_version !== environment.expected_build_version) {
      result.reason = '实际 HTTP 运行版本与目标不一致。';
      if (expectedContext) result.observation_block = result.observed_build_version ? 'STALE_EVIDENCE' : 'RUNTIME_CONTEXT_UNAVAILABLE';
      return false;
    }
    if (expectedContext) {
      result.observation_block = runtimeContextMismatch(value, expectedContext);
      if (result.observation_block) return false;
    }
    return true;
  }
  try {
    if (!await probe()) return result;
    result.status = 'passed';
    for (const [index, step] of plan.steps.entries()) {
      const state = result.steps[index];
      try {
        const response = await fetch(sameEnvironment(step.path, environment.base_url), {
          method: step.method, headers: { 'content-type': 'application/json', ...environment.headers },
          body: step.body === undefined ? undefined : JSON.stringify(step.body), redirect: 'error', signal: AbortSignal.timeout(boundedTimeout(step.timeout_ms)),
        });
        const text = await responseText(response);
        state.http_status = response.status;
        state.response_sha256 = responseHash(text);
        state.assertions = step.checks.map(check => {
          const assertion = { id: check.id, text_ref: check.text_ref, passed: responseCheck(text, check) };
          if (!expectedContext?.assertions.some(item => item.step_id === step.id && item.assertion_id === check.id)) return assertion;
          const observed_scope = checkRuntimeBuild(parseResponse(text), 'scope') ?? undefined;
          return { ...assertion, observed_scope, passed: assertion.passed && observed_scope === expectedContext.scope };
        });
        state.status = response.status === step.expected_status && state.assertions.every(check => check.passed) ? 'passed' : 'failed';
        if (state.status === 'failed') state.reason = 'HTTP 状态或业务结果未达到预期。';
      } catch {
        state.status = 'failed';
        state.reason = '请求失败、超时、越过环境范围或响应超过预算。';
      }
      if (state.status === 'failed') { result.status = 'failed'; break; }
    }
    if (expectedContext && !await probe()) result.status = 'blocked';
  } catch {
    result.status = 'blocked';
    result.reason = 'HTTP 运行环境或版本探测不可用。';
  }
  return result;
}

function parseResponse(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}
