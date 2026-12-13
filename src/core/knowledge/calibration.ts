import { digest, knowledgeInstant, object } from '../../schema/knowledge.ts';
import { criticalError, fingerprint, keys, levels, type Sample } from './evaluation-samples.ts';

type Partition = 'development' | 'calibration' | 'holdout';
type CalibrationPlan = {
  version: 1;
  sampling_protocol: string;
  partitions: Record<Partition, string[]>;
  variants_excluded: number;
};

function sourceKeys(sample: Sample) {
  const { unit, evidence, calibration } = sample.scenario;
  return [
    '场景:' + digest([unit.scenario, unit.phase, unit.conditions]),
    ...evidence.map(item => '依据:' + item),
    ...(calibration ? ['同源:' + calibration.family] : []),
  ];
}

export function parseCalibration(raw: unknown, samples: Sample[], target: string, openedAt: number): CalibrationPlan | undefined {
  if (!object(raw) || !keys(raw, ['version', 'development_before', 'calibration_before', 'sampling_protocol']) ||
      raw.version !== 1 || typeof raw.development_before !== 'string' || typeof raw.calibration_before !== 'string' ||
      !fingerprint(raw.sampling_protocol)) return;
  const development = knowledgeInstant(raw.development_before), calibration = knowledgeInstant(raw.calibration_before);
  if (!(development < calibration && calibration < openedAt)) return;
  const partitions: CalibrationPlan['partitions'] = { development: [], calibration: [], holdout: [] };
  const projects = new Map<string, Partition>();
  const sources = new Map<string, { split: Partition; representative: string }>();
  const excluded = new Set(samples.filter(sample => !sample.scenario.calibration).flatMap(sourceKeys));
  let variants = 0;
  for (const sample of samples) {
    const metadata = sample.scenario.calibration;
    if (!metadata) continue;
    const observed = knowledgeInstant(metadata.observed_at);
    if (sample.scenario.origin !== 'benchmark' || !(observed < openedAt)) return;
    const split = observed < development ? 'development' : observed < calibration ? 'calibration' : 'holdout';
    const project = projects.get(metadata.project);
    if ((split === 'holdout') !== (metadata.project === target) || project && project !== split) return;
    projects.set(metadata.project, split);
    const aliases = sourceKeys(sample);
    const matches = aliases.flatMap(key => sources.get(key) ?? []);
    const representatives = new Set(matches.map(match => match.representative));
    if (matches.some(match => match.split !== split) || representatives.size > 1 ||
        split !== 'development' && aliases.some(key => excluded.has(key))) return;
    const representative = matches[0]?.representative ?? sample.key;
    for (const key of aliases) sources.set(key, { split, representative });
    if (matches.length) variants++;
    else partitions[split].push(sample.key);
  }
  return Object.values(partitions).every(part => part.length)
    ? { version: 1, sampling_protocol: raw.sampling_protocol, partitions, variants_excluded: variants } : undefined;
}

function upper95(errors: number, total: number) {
  if (!total) return null;
  if (errors === total) return 1;
  if (!errors) return -Math.expm1(Math.log(0.05) / total);
  let low = 0, high = 1;
  // 求使 P(X≤错误数) 等于 0.05 的二项分布参数。用对数累加避免尾部概率下溢。
  for (let i = 0; i < 52; i++) {
    const p = (low + high) / 2;
    let term = total * Math.log1p(-p), cumulative = term;
    for (let k = 1; k <= errors; k++) {
      term += Math.log((total - k + 1) / k) + Math.log(p) - Math.log1p(-p);
      const peak = Math.max(cumulative, term);
      cumulative = peak + Math.log1p(Math.exp(-Math.abs(cumulative - term)));
    }
    if (cumulative > Math.log(0.05)) low = p;
    else high = p;
  }
  return high;
}

const ratio = (numerator: number, denominator: number) => ({ numerator, denominator, ratio: denominator ? numerator / denominator : null });
const risk = (errors: number, total: number) => ({ ...ratio(errors, total), upper_95: upper95(errors, total) });
const isA = (sample: Sample) => sample.first?.prediction.level === 'A';
const isDirect = (sample: Sample) => sample.first?.prediction.may_rely_on_scope;
const isUsable = (sample: Sample) => sample.verdict?.usable;

export function calibrationSummary(plan: CalibrationPlan, samples: Sample[], history: Sample[] = []) {
  const byKey = new Map(samples.map(sample => [sample.key, sample]));
  const receiptCounts = new Map<string, number>();
  for (const sample of samples) {
    const receipt = sample.first?.prediction.receipt_digest;
    if (receipt) receiptCounts.set(receipt, (receiptCounts.get(receipt) ?? 0) + 1);
  }
  const oldSources = new Set(history.flatMap(sourceKeys));
  const oldReceipts = new Set(history.flatMap(sample => sample.first?.prediction.receipt_digest ?? []));
  const population = (split: Partition) => plan.partitions[split].map(key => byKey.get(key)!);
  const distinctReceipt = (sample: Sample) => {
    const receipt = sample.first?.prediction.receipt_digest;
    return receipt !== undefined && receiptCounts.get(receipt) === 1;
  };
  const fit = population('calibration');
  const holdout = population('holdout');
  const fitJudged = fit.filter(sample => distinctReceipt(sample) && sample.verdict);
  const freshEnough = (sample: Sample) => !sourceKeys(sample).some(key => oldSources.has(key)) &&
    !oldReceipts.has(sample.first?.prediction.receipt_digest ?? '');
  const fresh = holdout.filter(freshEnough);
  const judged = fresh.filter(sample => distinctReceipt(sample) && sample.verdict);
  const predicted = fresh.filter(distinctReceipt);
  const fitA = fitJudged.filter(isA);
  const holdoutA = judged.filter(isA);
  const direct = judged.filter(isDirect);
  const first_a_errors = risk(holdoutA.filter(criticalError).length, holdoutA.length);
  const direct_false_accepts = risk(direct.filter(criticalError).length, direct.length);
  const actual_unusable = risk(direct.filter(sample => !isUsable(sample)).length, direct.length);
  const probability = (fitA.filter(isUsable).length + 1) / (fitA.length + 2);
  const calibration_error_a = fitA.length && holdoutA.length
    ? Math.abs(probability - holdoutA.filter(isUsable).length / holdoutA.length) : null;
  const risk_coverage = levels.map((level, index) => {
    const accepted = levels.slice(0, index + 1);
    const includes = (sample: Sample) => accepted.some(value => value === sample.first?.prediction.level);
    const includedJudged = judged.filter(includes);
    return { at_least: level, coverage: ratio(predicted.filter(includes).length, holdout.length),
      risk: risk(includedJudged.filter(sample => !isUsable(sample)).length, includedJudged.length) };
  });
  const level_outcomes = levels.map(level => {
    const group = judged.filter(sample => sample.first?.prediction.level === level);
    return { level, unusable: risk(group.filter(sample => !isUsable(sample)).length, group.length) };
  });
  const pending = { calibration: fit.length - fitJudged.length, holdout: fresh.length - judged.length };
  const reason = fresh.length !== holdout.length ? 'HOLDOUT_PREVIOUSLY_EXPOSED'
    : pending.calibration || pending.holdout ? 'INDEPENDENT_VERDICTS_INCOMPLETE'
    : fitA.length < 30 || direct.length < 299 ? 'INSUFFICIENT_SAMPLES'
    : first_a_errors.numerator || actual_unusable.upper_95 === null || actual_unusable.upper_95 >= 0.01 ? 'RISK_GATE_NOT_MET'
    : calibration_error_a === null || calibration_error_a > 0.05 ? 'CALIBRATION_ERROR_TOO_HIGH' : 'ELIGIBLE';
  return {
    version: 1, sampling_protocol: plan.sampling_protocol, confidence: 0.95,
    assumptions: '区间以预先登记的独立同分布抽样为条件；实际是否满足由独立评测方核对。',
    partitions: { development: plan.partitions.development.length, calibration: fit.length, holdout: holdout.length },
    variants_excluded: plan.variants_excluded, previously_exposed: holdout.length - fresh.length, pending,
    calibration_a: fitA.length, calibration_error_a, first_a_errors, direct_false_accepts,
    actual_unusable, direct_coverage: ratio(predicted.filter(isDirect).length, holdout.length), risk_coverage, level_outcomes, reason,
    ...(reason === 'ELIGIBLE' && { display: { version: 1 as const, probability, holdout_direct: direct.length } }),
  };
}
