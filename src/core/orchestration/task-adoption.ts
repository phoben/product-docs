import { object } from '../../schema/knowledge.ts';
import type { queryQuestions } from './task-query.ts';

type Questions = Awaited<ReturnType<typeof queryQuestions>>['questions'];
export type AnswerEvidence = { question: string; rules: { rule: string; evidence: string[] }[] }[];

const identity = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function validAnswerEvidence(value: unknown): value is AnswerEvidence {
  return Array.isArray(value) && value.length <= 32 && value.every(item => object(item) &&
    Object.keys(item).every(key => key === 'question' || key === 'rules') && identity(item.question) &&
    Array.isArray(item.rules) && item.rules.length <= 512 && item.rules.every(rule =>
      object(rule) && Object.keys(rule).every(key => key === 'rule' || key === 'evidence') && identity(rule.rule) &&
      Array.isArray(rule.evidence) && rule.evidence.length > 0 && rule.evidence.length <= 64 &&
      rule.evidence.every(identity) && new Set(rule.evidence).size === rule.evidence.length) &&
    new Set(item.rules.map(rule => rule.rule)).size === item.rules.length) &&
    new Set(value.map(item => item.question)).size === value.length;
}

export function assessAdoption(questions: Questions = [], supplied: AnswerEvidence = []) {
  return questions.flatMap(({ id, confidence, adoption_checks: checks, evidence }) => {
    if (!checks) return [];
    const missing = new Map(checks.missing.map(gap => [gap.check, gap.code]));
    const submitted = new Map(supplied.find(item => item.question === id)?.rules.map(item => [item.rule, item.evidence]));
    const candidates = new Map(evidence.map(hit => [hit.record.id, hit]));
    const gaps: { code: string; check?: string; rule?: string; message: string }[] = [];
    const accepted = new Map<string, string[]>();
    for (const { id: check, name, types, rules } of checks.items) {
      const code = missing.get(check);
      if (code) gaps.push({ code, check, message: '请补查「' + name + '」的规则及固定版本原件。' });
      if (code || !checks.verify_answer || !confidence?.may_rely_on_scope) continue;
      for (const rule of rules) {
        const citations = submitted.get(rule);
        const hit = candidates.get(rule);
        const originals = hit?.basis?.filter(item => item.relation === 'supports')
          .flatMap(item => item.original ? [item] : item.roots ?? []) ?? [];
        const matched = originals.filter(item => citations?.includes(item.id));
        if (!citations || !citations.every(cite => matched.some(item => item.id === cite)) ||
            !types.every(type => matched.some(item => (item.perspective ?? hit?.record.perspective) === type))) {
          gaps.push({ code: 'ANSWER_RULE_EVIDENCE_REQUIRED', check, rule,
            message: '请在答复核验中补齐「' + name + '」及对应的原件引用。' });
        } else accepted.set(rule, citations);
      }
    }
    if (!confidence?.may_rely_on_scope && !gaps.length) gaps.push({
      code: confidence?.reason ?? confidence?.assessment.reason ?? 'CHECKS_INCOMPLETE',
      message: confidence?.next_action ?? '请补查当前用途的独立清单和采用授权。',
    });
    return [{ question: id, status: gaps.length ? 'review_required' as const : 'adoptable' as const, gaps,
      evidence: [...accepted].map(([rule, evidence]) => ({ rule, evidence })) }];
  });
}
