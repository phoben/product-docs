import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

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
  assertions: { id: string; text_ref: NonWebReference; passed: boolean }[];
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
}
export interface CliJourneyPlan {
  id: string;
  role: string;
  target_sources: Record<string, string>;
  environment: {
    id: string;
    command: string;
    cwd: string;
    variables?: Record<string, string>;
    source_versions: Record<string, string>;
    expected_build_version: string;
    version_args: string[];
    version_field: string;
  };
  steps: { id: string; text_ref: NonWebReference; args: string[]; expected_exit: number; checks: NonWebCheck[]; timeout_ms?: number }[];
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

function execute(command: string, args: string[], cwd: string, env: Record<string, string> | undefined, timeout: number) {
  return new Promise<{ stdout: string; stderr: string; exit: number | null; abnormal: boolean; timedOut: boolean }>(resolve => {
    execFile(command, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', shell: false,
      timeout, maxBuffer: 1024 * 1024, windowsHide: true, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      resolve({ stdout, stderr, exit: !error ? 0 : typeof code === 'number' ? code : null,
        abnormal: !!error && typeof code !== 'number', timedOut: !!error?.killed });
    });
  });
}

/** 原始参数、环境变量和终端内容只在执行期间使用，不写入证据日志。 */
export async function runCliJourney(plan: CliJourneyPlan): Promise<NonWebResult> {
  const result: NonWebResult = {
    run_id: `run_${randomUUID()}`, journey_id: plan.id, runner: 'cli', status: 'blocked', role: plan.role,
    environment_id: plan.environment.id, source_versions: plan.environment.source_versions,
    observed_build_version: null, collected_at: new Date().toISOString(),
    steps: plan.steps.map(step => ({ step_id: step.id, status: 'not_run', assertions: [] })),
  };
  if (!validSources(plan.target_sources, plan.environment.source_versions) || !plan.environment.expected_build_version
    || !plan.environment.id || !plan.role) { result.reason = '来源或运行环境版本未知或不一致。'; return result; }
  if (plan.steps.length === 0 || new Set(plan.steps.map(step => step.id)).size !== plan.steps.length
    || plan.steps.some(step => !step.text_ref?.block_id || !Number.isInteger(step.expected_exit) || step.checks.length === 0
      || new Set(step.checks.map(check => check.id)).size !== step.checks.length
      || step.checks.some(check => !check.id || !check.text_ref?.block_id))) {
    result.reason = '步骤必须有唯一编号、正文引用、预期退出码和结果检查项。'; return result;
  }
  try {
    const environment = plan.environment;
    const probe = await execute(environment.command, environment.version_args, environment.cwd, environment.variables, 5000);
    if (probe.exit !== 0 || probe.abnormal) { result.reason = '无法探测命令行运行版本。'; return result; }
    const observed = JSON.parse(probe.stdout)[environment.version_field];
    result.observed_build_version = typeof observed === 'string' ? observed : null;
    if (result.observed_build_version !== environment.expected_build_version) { result.reason = '实际命令行运行版本与目标不一致。'; return result; }
    result.status = 'passed';
    for (const [index, step] of plan.steps.entries()) {
      const state = result.steps[index];
      const response = await execute(environment.command, step.args, environment.cwd, environment.variables, boundedTimeout(step.timeout_ms));
      state.exit_code = response.exit;
      state.stdout_sha256 = responseHash(response.stdout);
      state.stderr_sha256 = responseHash(response.stderr);
      state.timed_out = response.timedOut;
      state.assertions = step.checks.map(check => ({ id: check.id, text_ref: check.text_ref,
        passed: responseCheck(check.stream === 'stderr' ? response.stderr : response.stdout, check) }));
      state.status = !response.abnormal && response.exit === step.expected_exit && state.assertions.every(check => check.passed) ? 'passed' : 'failed';
      if (state.status === 'failed') { state.reason = response.timedOut ? '命令超时，后续步骤未执行。' : '退出状态或业务结果未达到预期。'; result.status = 'failed'; break; }
    }
  } catch {
    result.status = 'blocked';
    result.reason = '命令行运行环境或版本探测无效。';
  }
  return result;
}
