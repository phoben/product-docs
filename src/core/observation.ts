import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { HttpJourneyPlan } from '../adapters/runners/http.ts';
import type { WebJourneyPlan } from '../adapters/runners/web.ts';
import { validSources } from '../adapters/runners/common.ts';
import type { ObservationExecution } from '../adapters/runners/observation-context.ts';
import { writeDependencyFile } from '../dependencies/project-lock.ts';
import { canonicalProjectPath } from './paths.ts';

type Revision = { id: string; revision: number };
type Binding = { step_id: string; assertion_id: string };
type Runner = 'web' | 'http';
export type ObservationTarget = ObservationExecution & {
  conclusion: Revision;
  input: Revision;
  runner: Runner;
  journey: string;
  environment: string;
  build: string;
};
type Target = ObservationTarget;
type Status = 'passed' | 'failed' | 'blocked';
type Material = { kind: 'screenshot' | 'http-response'; step_id: string; sha256: string; asset_id?: string };
type Observation = {
  schema_version: '1.0';
  id: string;
  run_id: string | null;
  collected_at: string;
  target: Target;
  observed_build: string | null;
  status: Status;
  code: string | null;
  steps: { step_id: string; status: string; http_status?: number }[];
  assertions: Array<Binding & { passed: boolean | null; observed_scope?: string }>;
  materials: Material[];
};

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(value);

function revision(value: unknown): Revision {
  if (!isObject(value) || !isId(value.id) || typeof value.revision !== 'number'
    || !Number.isSafeInteger(value.revision) || value.revision < 1) throw new Error('结论和输入需要可移交的编号及正整数修订。');
  return { id: value.id, revision: value.revision };
}

export function parseObservationTarget(raw: unknown): Target {
  if (!isObject(raw)) throw new Error('结论核验需要独立的 target。');
  const { scope, runner, journey, environment, role, build, configuration, sources, assertions } = raw;
  if (!isId(scope) || (runner !== 'web' && runner !== 'http') || !isId(journey) || !isId(environment)
    || !isId(role) || !isId(build) || !isId(configuration) || !isObject(sources) || !Object.keys(sources).length
    || !Object.entries(sources).every(([key, value]) => isId(key) && isId(value)) || !Array.isArray(assertions) || !assertions.length) {
    throw new Error('核验目标需要有效的范围、执行器、流程、环境、角色、构建、配置、来源组合和结果断言。');
  }
  const bindings = assertions.map((value: unknown) => {
    if (!isObject(value) || !isId(value.step_id) || !isId(value.assertion_id)) throw new Error('每条结论断言需要步骤和断言编号。');
    return { step_id: value.step_id, assertion_id: value.assertion_id };
  });
  if (new Set(bindings.map(value => JSON.stringify(value))).size !== bindings.length) throw new Error('结论断言编号不能重复。');
  return { conclusion: revision(raw.conclusion), input: revision(raw.input), scope, runner, journey, environment, role,
    build, configuration, sources: sources as Record<string, string>, assertions: bindings };
}

function planMismatch(plan: Record<string, unknown>, target: Target): string | null {
  if (!isObject(plan.environment)) return 'EXECUTION_NOT_CONFIGURED';
  const environment = plan.environment;
  const binding = plan.observation_for;
  if (!isObject(binding) || binding.scope !== target.scope || !isDeepStrictEqual(binding.conclusion, target.conclusion)
    || !isDeepStrictEqual(binding.input, target.input) || plan.id !== target.journey || environment.id !== target.environment) {
    return 'OBSERVATION_SCOPE_MISMATCH';
  }
  if (plan.role !== target.role) return 'ROLE_MISMATCH';
  if (environment.expected_build_version !== target.build) return 'STALE_EVIDENCE';
  if (!isDeepStrictEqual(target.sources, plan.target_sources) || !isDeepStrictEqual(target.sources, environment.source_versions)) {
    return 'SOURCE_MISMATCH';
  }
  const steps = plan.steps;
  if (!Array.isArray(steps) || !steps.length || steps.some(step => !isObject(step) || !isId(step.id) || !Array.isArray(step.checks)
    || (step.checks as unknown[]).some(check => !isObject(check) || !isId(check.id)))) return 'ASSERTION_BINDING_MISSING';
  for (const binding of target.assertions) {
    const index = steps.findIndex(step => step.id === binding.step_id);
    const step = steps[index];
    const check = step?.checks.find((check: { id: string }) => check.id === binding.assertion_id);
    if (!check) return 'ASSERTION_BINDING_MISSING';
    const hasAction = target.runner === 'web' ? Array.isArray(step.actions) && step.actions.at(-1)?.type === 'click'
      : check.type === 'json' && steps.slice(0, index + 1).some(item => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(item.method));
    if (!hasAction) return 'ACTION_OR_RESULT_MISSING';
  }
  return null;
}

const recordPath = (id: string) => `.product-docs/observations/${id}.json`;

export async function readRegisteredObservation(root: string, id: string, sha256?: string) {
  if (!/^observation_[0-9a-f-]{36}$/.test(id)) throw new Error('观察编号无效。');
  const bytes = await readFile(await canonicalProjectPath(root, recordPath(id)));
  if (sha256 && createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('观察摘要与登记不符。');
  const observation: Observation = JSON.parse(bytes.toString('utf8'));
  if (observation.schema_version !== '1.0' || observation.id !== id) throw new Error('历史观察版本或编号不匹配。');
  return observation;
}

function applicability(observation: Observation, target: Target) {
  const { build: oldBuild, sources: oldSources, ...oldScope } = observation.target;
  const { build, sources, ...scope } = target;
  if (!isDeepStrictEqual(oldScope, scope)) return { status: 'blocked', code: 'OBSERVATION_SCOPE_MISMATCH' };
  if (oldBuild !== build || !validSources(sources, oldSources)) return { status: 'blocked', code: 'STALE_EVIDENCE' };
  return { status: observation.status, code: observation.code };
}

export async function verifyObservation(root: string, runner: string, input: Record<string, unknown>) {
  const target = parseObservationTarget(input.target);
  if (runner !== target.runner) throw new Error('命令执行器须与结论核验目标一致。');
  if (Object.hasOwn(input, 'observation_id')) {
    const id = input.observation_id;
    if (typeof id !== 'string' || !/^observation_[0-9a-f-]{36}$/.test(id) || Object.hasOwn(input, 'plan')) {
      throw new Error('历史复核只接受已登记的观察编号和当前核验目标。');
    }
    const file = recordPath(id);
    const observation = await readRegisteredObservation(root, id);
    return { ...applicability(observation, target), file, observation };
  }
  const observation: Observation = {
    schema_version: '1.0', id: `observation_${randomUUID()}`, collected_at: new Date().toISOString(),
    run_id: null, observed_build: null, target, status: 'blocked', code: null,
    assertions: target.assertions.map(binding => ({ ...binding, passed: null })), steps: [], materials: [],
  };
  const plan = isObject(input.plan) ? input.plan : null;
  observation.code = plan ? planMismatch(plan, target) : 'EXECUTION_NOT_CONFIGURED';
  if (plan && !observation.code) {
    const result = runner === 'web'
      ? await (await import('../adapters/runners/web.ts')).runWebJourney(plan as unknown as WebJourneyPlan,
        await canonicalProjectPath(root, '.product-docs/evidence'), target)
      : await (await import('../adapters/runners/http.ts')).runHttpJourney(plan as unknown as HttpJourneyPlan, target);
    observation.run_id = result.run_id;
    observation.collected_at = result.collected_at;
    observation.steps = result.steps.map(step => ({ step_id: step.step_id, status: step.status,
      ...('http_status' in step ? { http_status: step.http_status } : {}) }));
    if (isId(result.observed_build_version)) observation.observed_build = result.observed_build_version;
    observation.assertions = target.assertions.map(binding => {
      const step = result.steps.find(item => item.step_id === binding.step_id);
      const assertion = step?.assertions.find(item => item.id === binding.assertion_id);
      return { ...binding, passed: assertion ? step?.status === 'passed' && assertion.passed : null,
        ...(isId(assertion?.observed_scope) ? { observed_scope: assertion.observed_scope } : {}) };
    });
    observation.materials = 'assets' in result
      ? result.assets.flatMap(asset => asset.step_ids.map(step_id => ({ kind: 'screenshot', step_id, sha256: asset.sha256, asset_id: asset.id })))
      : result.steps.flatMap(step => step.response_sha256 ? [{ kind: 'http-response', step_id: step.step_id, sha256: step.response_sha256 }] : []);
    const proved = observation.assertions.every(assertion => assertion.passed === true && assertion.observed_scope === target.scope
      && observation.materials.some(material => material.step_id === assertion.step_id));
    observation.status = result.status === 'passed' && !proved ? 'blocked' : result.status;
    if (observation.status === 'blocked') observation.code = result.observation_block ?? 'RUNTIME_CONTEXT_UNAVAILABLE';
    if (observation.status === 'failed') observation.code = 'EXECUTION_RESULT_FAILED';
  }
  const file = recordPath(observation.id);
  await writeDependencyFile(root, file, JSON.stringify(observation, null, 2) + '\n', null);
  return { status: observation.status, code: observation.code, file, observation };
}
