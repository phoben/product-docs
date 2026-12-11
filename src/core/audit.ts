import { validatePackage } from '../schema/index.ts';

export interface ExpectedFeature {
  id: string;
  role: string;
  environment_id?: string;
  feature_id?: string;
  journey_ids?: string[];
  exception_refs?: Array<{ file: string; block_id: string }>;
}
/** 预期范围由独立清单提供，不能用已发现功能充当覆盖分母。 */
export async function auditPackage(root: string, expected: ExpectedFeature[]) {
  if (!expected.length || new Set(expected.map(item => `${item.id}/${item.role}/${item.environment_id ?? ''}`)).size !== expected.length)
    throw new Error('审计需要非空且不重复的已知功能与角色范围');
  const checked = await validatePackage(root);
  const project = [...checked.entities.values()].find(entity => entity.kind === 'project');
  const sources = new Map(((project?.value.sources ?? []) as Array<{ source_id: string; version: string }>).map(source => [source.source_id, source.version]));
  const environments = new Map(((project?.value.environments ?? []) as Array<{ id: string; build_version: string }>).map(environment => [environment.id, environment.build_version]));
  const observations = [...checked.entities.values()].filter(entity => entity.kind === 'evidence' && entity.value.type === 'observation');
  const rows = expected.map(item => {
    const missing: string[] = [];
    const entity = item.feature_id ? checked.entities.get(item.feature_id) : undefined;
    if (!entity || entity.kind !== 'feature') missing.push('尚未映射到功能');
    const journeys = item.journey_ids ?? [];
    if (!journeys.length) missing.push('尚未指定需要核验的流程');
    const steps = journeys.flatMap(id => {
      const journey = checked.entities.get(id);
      if (journey?.kind !== 'journey') { missing.push(`流程不存在 ${id}`); return []; }
      if (!Array.isArray(journey.value.role_ids) || !journey.value.role_ids.includes(item.role)) missing.push(`流程未覆盖角色 ${item.role}`);
      return ((journey.value.steps ?? []) as Array<{ id: string }>).map(step => checked.entities.get(step.id));
    });
    const counts = { passed: 0, failed: 0, blocked: 0, not_run: 0 };
    const verification_issues: string[] = [];
    for (const step of steps) {
      if (!step || step.kind !== 'step') { missing.push('步骤引用缺失'); continue; }
      const matching = observations.filter(entity => sources.get(String(entity.value.source_id)) === entity.value.source_version
        && entity.value.role_id === item.role && (!item.environment_id || entity.value.environment_id === item.environment_id));
      const results = matching.flatMap(entity => ((entity.value.step_results ?? []) as Array<{ step_id: string; verification: keyof typeof counts }>).filter(result => result.step_id === step.id)
        .map(result => ({ ...result, evidence: entity.value })));
      let status: keyof typeof counts = 'not_run';
      if (!results.length) verification_issues.push(`步骤 ${step.id} 缺少当前来源版本、角色及指定环境的运行结果`);
      else {
        const contexts = new Set(results.map(result => `${result.evidence.environment_id}/${result.evidence.environment_build_version}`));
        const states = new Set(results.map(result => result.verification));
        const unknownEnvironment = results.some(result => !result.evidence.environment_id || !environments.has(String(result.evidence.environment_id))
          || environments.get(String(result.evidence.environment_id)) !== result.evidence.environment_build_version);
        const inconsistentEvidence = results.some(result => result.verification === 'passed' && result.evidence.verification !== 'passed');
        if (contexts.size !== 1 || states.size !== 1 || unknownEnvironment || inconsistentEvidence) {
          status = 'blocked';
          verification_issues.push(`步骤 ${step.id} 的运行结果存在环境差异、版本不明或相互矛盾，需要复核`);
        } else status = results[0].verification;
      }
      counts[status]++;
    }
    const references = item.exception_refs ?? [];
    if (!references.length) missing.push('关键异常说明未列入范围');
    for (const reference of references) {
      const block = checked.blocks.get(reference.block_id);
      if (!block || block.file !== reference.file) missing.push(`异常正文不存在 ${reference.block_id}`);
    }
    const documented = !!entity && missing.length === 0;
    return { ...item, documented, verified: checked.valid && documented && steps.length > 0 && counts.passed === steps.length, counts, missing, verification_issues };
  });
  return { status: checked.valid ? 'needs_agent' : 'blocked', denominator: expected.length,
    documented: rows.filter(item => item.documented).length, verified: rows.filter(item => item.verified).length,
    rows, diagnostics: checked.diagnostics, message: '结构和覆盖统计仍需结合业务清单复核，缺少映射不会从分母剔除。' };
}
