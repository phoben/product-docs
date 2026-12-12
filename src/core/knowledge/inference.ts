import { readKnowledge } from './store.ts';
import { sourceRevisionKey, type Evidence } from '../../schema/knowledge-evidence.ts';

const normalizeRule = 'core:normalize_ratio@1.0';

function rejected(code: string, target: string, location: string, message: string) {
  return { status: 'blocked', diagnostics: [{ code, target, location, message }] };
}

export async function deriveKnowledge(root: string, identity: string, rule: string) {
  if (rule !== normalizeRule) {
    return rejected('INFERENCE_RULE_UNREGISTERED', identity, '/rule', '此推导规则及版本未登记');
  }
  const read = await readKnowledge(root, identity);
  if (read.status === 'blocked') return read;
  if (!('normalized' in read) || !read.normalized || !read.record || !read.evidence_trace
    || read.record.lifecycle !== 'active' || (read.record.perspective !== 'required' && read.record.perspective !== 'implemented')) {
    return rejected('INFERENCE_INPUT_INAPPLICABLE', identity, '/record', '比例归一需要有效的约定或实现比例。单次收货观察无法推出数值上限。');
  }
  const { record, normalized, evidence_trace: trace } = read;
  const support = trace.links.filter(link => link.relation === 'supports' && link.perspective === record.perspective);
  const refs = new Map<string, Evidence>();
  for (const link of support) {
    for (const source of link.roots) {
      const key = sourceRevisionKey(source);
      if (!refs.has(key)) refs.set(key, source);
    }
  }
  if (!refs.size) {
    return rejected('INFERENCE_INPUT_INAPPLICABLE', identity, '/evidence_ids', '此结论缺少同类证据支持，待补充依据后重试');
  }
  return {
    status: 'completed', schema_version: read.schema_version, project_id: read.project_id,
    revision: read.revision, digest: read.digest, models: read.models,
    derivation: {
      rule,
      input: { id: record.id, revision: record.revision, perspective: record.perspective,
        value: record.value, conditions: record.conditions, calculation: record.calculation },
      explanation: '将百分数除以 100，已有比率直接保留数值，计算基数和适用条件沿用输入。',
      path: ['核验结论修订和支持依据', '按登记规则换算比例', '保留计算基数、适用范围和来源类别'],
      output: normalized,
      refs: [...refs.values()].map(({ id, revision, source_id, source_version, path, locator, sha256 }) =>
        ({ id, revision, source_id, source_version, path, locator, sha256 })),
      evidence_ids: support.map(link => link.evidence.id),
    },
  };
}
