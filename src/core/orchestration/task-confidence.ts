import { digest, knowledgeInstant } from '../../schema/knowledge.ts';
import type { ReliabilityScope } from '../../schema/reliability.ts';
import { parseObservationTarget, readRegisteredObservation } from '../observation.ts';
import type { sourceLocation } from '../query/answer.ts';

type Dimension = 'met' | 'failed' | 'unknown' | 'not_applicable';
type Coverage = { expected: number | null; not_built: number | null; not_fetched: number | null; code?: string };

const actions: Record<string, string> = {
  RULE_CONFLICT: '核对同一条件下给出不同结果的原件，确认适用版本并登记裁定。',
  EVIDENCE_INVALID: '按固定版本恢复原件，或登记新的依据和规则修订后重新查询。',
  RECONCILE_REQUIRED: '核对固定版本与原件摘要，处理变化后重新查询。',
  UNKNOWN_DENOMINATOR: '为该用途、动作和阶段发布独立应检清单。',
  CHECKS_INCOMPLETE: '沿动作入口补查缺漏的阶段、条件和必要规则。',
  EVIDENCE_REQUIRED: '沿应检项回查有权限读取的原件，补齐必要依据和版本。',
  IMPLEMENTATION_EVIDENCE_REQUIRED: '从实际动作入口核对固定版本的实现，并登记直接支持结论的源码依据。',
  RUNTIME_OBSERVATION_REQUIRED: '以目标构建、配置和角色执行对应操作，记录实际结果和复现步骤。',
  CONTINUE_QUERY: '沿本次续查游标取回尚未交付的必要规则及依据。',
  OPTIONAL_EVIDENCE_MISSING: '当前可参考已证明的范围，按需补查旁证。',
};

type Source = ReturnType<typeof sourceLocation>;

export async function runtimeVerification(root: string, scope: ReliabilityScope, input: object, revision: number, at: number,
  rule: { id: string; revision: number }, observations: Source[], implementation: Source[]) {
  const deployment = scope.deployment;
  if (!deployment || !implementation.length) return 'unknown';
  const inputId = digest(input);
  let passed = false;
  for (const material of observations) {
    const receipt = /^\.product-docs\/observations\/(observation_[0-9a-f-]{36})\.json$/.exec(material.path);
    if (!receipt || material.source_version !== deployment.build) continue;
    try {
      const observation = await readRegisteredObservation(root, receipt[1], material.sha256);
      const target = parseObservationTarget(observation.target);
      if (!observation.run_id || !(knowledgeInstant(observation.collected_at) <= at) ||
          observation.observed_build !== deployment.build || target.build !== deployment.build ||
          target.role !== deployment.role || target.configuration !== deployment.configuration || target.scope !== scope.id ||
          target.conclusion.id !== rule.id || target.conclusion.revision !== rule.revision ||
          target.input.id !== inputId || target.input.revision !== revision ||
          implementation.some(item => target.sources[item.source_id] !== item.source_version)) continue;
      const assertions = target.assertions.map(binding => {
        if (!observation.materials.some(item => item.step_id === binding.step_id && /^[a-f0-9]{64}$/.test(item.sha256))) return;
        return observation.assertions.find(item => item.step_id === binding.step_id && item.assertion_id === binding.assertion_id &&
          item.observed_scope === scope.id)?.passed;
      });
      if (observation.status === 'failed' && assertions.includes(false)) return 'failed';
      if (observation.status === 'passed' && assertions.every(item => item === true)) passed = true;
    } catch { /* 无法复核的记录不支持线上结论。 */ }
  }
  return passed ? 'met' : 'unknown';
}

export function judgeConfidence(input: { purpose: string; coverage: Coverage; pinned: boolean; scope: boolean;
  evidence: boolean; ambiguous: boolean; conflict: boolean; stale: boolean; optional: boolean; invalid?: boolean;
  notDelivered?: boolean; excluded?: boolean; verification: Dimension }) {
  const { purpose, coverage, pinned, scope, evidence, ambiguous, conflict, stale, optional, invalid, notDelivered, excluded, verification } = input;
  const dimensions: Record<string, Dimension> = {
    evidence: invalid ? 'failed' : evidence ? 'met' : 'unknown',
    freshness: invalid ? 'failed' : pinned && evidence && !stale ? 'met' : 'unknown',
    applicability: scope ? 'met' : 'unknown',
    consistency: conflict ? 'failed' : evidence && !ambiguous ? 'met' : 'unknown',
    verification: excluded ? 'not_applicable' : verification,
    inventory: coverage.expected === null ? 'unknown' : coverage.not_built ? 'failed' : 'met',
    retrieval: coverage.not_fetched || notDelivered ? 'failed' : coverage.not_fetched === 0 && scope ? 'met' : 'unknown',
  };
  const necessary = Object.values(dimensions).some(value => value === 'failed' || value === 'unknown');
  const level: 'A' | 'B' | 'C' | 'D' = conflict || invalid ? 'D' : necessary ? 'C' : optional ? 'B' : 'A';
  const reason = level === 'A' ? undefined : conflict ? 'RULE_CONFLICT' : invalid ? 'EVIDENCE_INVALID' : notDelivered ? 'CONTINUE_QUERY'
    : stale ? 'RECONCILE_REQUIRED' : !pinned || coverage.expected === null ? 'UNKNOWN_DENOMINATOR'
    : !scope || coverage.not_built ? 'CHECKS_INCOMPLETE' : !evidence || ambiguous ? 'EVIDENCE_REQUIRED'
    : verification === 'unknown' ? purpose === 'runtime' ? 'RUNTIME_OBSERVATION_REQUIRED'
      : purpose === 'delivery' ? 'EVIDENCE_REQUIRED' : 'IMPLEMENTATION_EVIDENCE_REQUIRED'
    : optional ? 'OPTIONAL_EVIDENCE_MISSING' : undefined;
  return { level, dimensions, ...(reason ? { reason, next_action: actions[reason] } : {}) };
}
