import { digest, object } from '../../schema/knowledge.ts';

export const levels = ['A', 'B', 'C', 'D'] as const;
const origins = ['benchmark', 'feedback', 'injection'] as const;
const failureLayers = ['knowledge', 'retrieval', 'judgment', 'host'] as const;
type FailureLayer = typeof failureLayers[number];
export const fingerprint = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const words = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());
export const keys = (value: Record<string, unknown>, expected: string[]) =>
  Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const listOf = <T>(value: unknown, accepts: (entry: unknown) => entry is T): value is T[] =>
  Array.isArray(value) && value.every(accepts);

type Origin = typeof origins[number];
type Level = typeof levels[number];
export type Case = {
  id: string; unit: { scenario: string; phase: string; conditions: string; expected: string };
  question: string; origin: Origin; critical: boolean; evidence: string[];
  calibration?: { project: string; observed_at: string; family: string };
};
type Prediction = {
  sample: string; level: Level; may_rely_on_scope: boolean; answer: string; gaps: string[]; citations: string[];
  next_action: string; receipt_digest: string;
};
type Verdict = {
  sample: string; blind_digest: string; factual_error: boolean; omissions: number; usable: boolean; defect_detected: boolean;
  failure_layers?: FailureLayer[];
};
export type Sample = {
  key: string; scenario: Case;
  first?: { actor: string; prediction: Prediction };
  verdict?: Verdict; follow_up?: Prediction; flagged?: boolean;
};

export function evalCases(raw: unknown): Sample[] | undefined {
  if (!listOf(raw, isCase) || !raw.length || new Set(raw.map(item => item.id)).size !== raw.length) return;
  const unique = new Map<string, Sample>();
  for (const scenario of raw) {
    const key = digest(scenario.unit);
    const earlier = unique.get(key);
    if (earlier) {
      // 同一业务单元只计一次，重复措辞不能改变其严重度和独立依据。
      if (digest([earlier.scenario.origin, earlier.scenario.critical, earlier.scenario.evidence, earlier.scenario.calibration ?? null]) !==
          digest([scenario.origin, scenario.critical, scenario.evidence, scenario.calibration ?? null])) return;
    } else unique.set(key, { key, scenario });
  }
  return [...unique.values()];
}

function isCase(raw: unknown): raw is Case {
  const required = ['id', 'unit', 'question', 'origin', 'critical', 'evidence'];
  return object(raw) && (keys(raw, required) || keys(raw, [...required, 'calibration']) &&
    raw.origin === 'benchmark' && object(raw.calibration) && keys(raw.calibration, ['project', 'observed_at', 'family']) &&
    words(raw.calibration.project) && words(raw.calibration.observed_at) && fingerprint(raw.calibration.family)) &&
    words(raw.id) && words(raw.question) && origins.some(origin => origin === raw.origin) && typeof raw.critical === 'boolean' &&
    object(raw.unit) && keys(raw.unit, ['scenario', 'phase', 'conditions', 'expected']) && Object.values(raw.unit).every(words) &&
    listOf(raw.evidence, fingerprint) && raw.evidence.length > 0 && new Set(raw.evidence).size === raw.evidence.length;
}

export function isPrediction(raw: unknown): raw is Prediction {
  return object(raw) && keys(raw, ['sample', 'level', 'may_rely_on_scope', 'answer', 'gaps', 'citations', 'next_action', 'receipt_digest']) &&
    words(raw.sample) && words(raw.answer) && levels.some(level => level === raw.level) &&
    typeof raw.may_rely_on_scope === 'boolean' && (!raw.may_rely_on_scope || raw.level === 'A') &&
    listOf(raw.gaps, words) && listOf(raw.citations, words) && typeof raw.next_action === 'string' && fingerprint(raw.receipt_digest);
}

export function isVerdict(raw: unknown): raw is Verdict {
  const required = ['sample', 'blind_digest', 'usable', 'factual_error', 'omissions', 'defect_detected'];
  return object(raw) && (keys(raw, required) || keys(raw, [...required, 'failure_layers']) && !raw.usable &&
    listOf(raw.failure_layers, (value): value is FailureLayer => failureLayers.some(layer => layer === value)) &&
    raw.failure_layers.length > 0 && new Set(raw.failure_layers).size === raw.failure_layers.length) &&
    words(raw.sample) && fingerprint(raw.blind_digest) && typeof raw.usable === 'boolean' &&
    typeof raw.factual_error === 'boolean' && typeof raw.defect_detected === 'boolean' &&
    typeof raw.omissions === 'number' && Number.isSafeInteger(raw.omissions) &&
    raw.omissions >= 0 && (!raw.usable || !raw.factual_error && raw.omissions === 0);
}

export function blindSample(sample: Sample) {
  const { unit, question, evidence } = sample.scenario;
  const { answer, citations, receipt_digest } = sample.first!.prediction;
  const body = { unit, question, evidence, candidate: { answer, citations } };
  return { ...body, blind_digest: digest([body, receipt_digest]) };
}

export const criticalError = ({ scenario, verdict }: Sample) =>
  Boolean(scenario.critical && verdict && !verdict.usable);

function section(samples: Sample[]) {
  const frozen = samples.filter(sample => sample.first);
  const judged = frozen.filter(sample => sample.verdict);
  const usable = judged.filter(sample => sample.verdict!.usable);
  const failures = judged.filter(sample => !sample.verdict!.usable);
  const classified = failures.filter(sample => sample.verdict!.failure_layers);
  const direct = (sample: Sample) => sample.first!.prediction.may_rely_on_scope;
  const ratio = (numerator: number, denominator: number) => ({ numerator, denominator, ratio: denominator ? numerator / denominator : null });
  return {
    samples: samples.length, frozen: frozen.length, adjudicated: judged.length, pending: samples.length - judged.length,
    unfrozen: samples.length - frozen.length, awaiting_adjudication: frozen.length - judged.length,
    follow_ups: samples.filter(sample => sample.follow_up).length, suspected: samples.filter(sample => sample.flagged && !sample.verdict).length,
    omissions: judged.filter(sample => sample.verdict!.omissions > 0).length,
    omitted_checks: judged.reduce((total, sample) => total + sample.verdict!.omissions, 0),
    factual_errors: judged.filter(sample => sample.verdict!.factual_error).length,
    // 无归因的旧报告沿用原汇总，保留其发布时的摘要。
    ...(classified.length && { failure_layers: {
      ...Object.fromEntries(failureLayers.map(layer => [layer,
        classified.filter(sample => sample.verdict!.failure_layers!.includes(layer)).length])),
      unclassified: failures.length - classified.length,
    } }),
    first_a_errors: ratio(judged.filter(sample => sample.first!.prediction.level === 'A' && criticalError(sample)).length,
      judged.filter(sample => sample.first!.prediction.level === 'A').length),
    critical_false_accepts: ratio(judged.filter(sample => direct(sample) && criticalError(sample)).length, judged.filter(direct).length),
    false_rejects: ratio(usable.filter(sample => !direct(sample)).length, usable.length),
    direct_coverage: ratio(frozen.filter(direct).length, samples.length),
    defect_detection: ratio(judged.filter(sample => sample.scenario.origin === 'injection' && sample.verdict!.defect_detected).length,
      samples.filter(sample => sample.scenario.origin === 'injection').length),
  };
}

function byLevel(samples: Sample[]) {
  return { ...section(samples), levels: Object.fromEntries(levels.map(level =>
    [level, section(samples.filter(sample => sample.first?.prediction.level === level))])) };
}

export function evaluationSummary(samples: Sample[]) {
  return { total: byLevel(samples), benchmark: byLevel(samples.filter(sample => sample.scenario.origin === 'benchmark')),
    feedback: byLevel(samples.filter(sample => sample.scenario.origin === 'feedback')),
    injection: byLevel(samples.filter(sample => sample.scenario.origin === 'injection')) };
}
