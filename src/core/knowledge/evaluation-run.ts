import { randomUUID } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { digest, knowledgeInstant, object } from '../../schema/knowledge.ts';
import { reportPin, validateEvaluationReport, type EvaluationReport, type ReliabilityBaseline, type Risk } from '../../schema/reliability.ts';
import type { EvaluationAuthority } from './evaluation.ts';
import { withEvaluationFiles } from './evaluation-files.ts';
import { calibrationSummary, parseCalibration } from './calibration.ts';
import { blindSample, criticalError, evalCases, evaluationSummary, fingerprint, isPrediction, isVerdict,
  keys, words, type Sample } from './evaluation-samples.ts';

type Entry = EvaluationAuthority['entries'][number] & { ledger_id?: string };
type Authority = { version: 1; host?: EvaluationAuthority['host']; entries: Entry[] };
type Run = {
  report: EvaluationReport; baseline: ReliabilityBaseline; scope_digest: string; review_digest: string;
  adjudicator: string; input_digest: string; samples: Sample[]; publication?: EvaluationReport; publication_base?: string; published?: true;
  calibration?: NonNullable<ReturnType<typeof parseCalibration>>;
};
type Ledger = { version: 1; id: string; trust: string; runs: Run[] };
const blocked = (code: string) => ({ status: 'blocked', code });
const complete = { status: 'completed' } as const;
const seal = ({ digest: _digest, ...report }: EvaluationReport) => ({ ...report, digest: digest(report) });
const admin = ['publish', 'flag', 'revoke'];
const operations = ['open', 'freeze', 'blind', 'judge', 'follow-up', 'summary', 'report', ...admin];
const triggersSuspension = (sample: Sample) =>
  sample.flagged || sample.first?.prediction.level === 'A' && criticalError(sample);

async function openRun(raw: Record<string, unknown>, actor: string): Promise<Run | undefined> {
  const risk = raw.risk;
  const required = ['id', 'revision', 'baseline', 'scope', 'risk', 'review_digest', 'benchmark', 'policy', 'expires_at', 'adjudicator', 'cases'];
  if (!(keys(raw, required) || keys(raw, [...required, 'calibration'])) ||
      !words(raw.id) || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(raw.id) || actor !== raw.adjudicator || !fingerprint(raw.review_digest) ||
      !object(raw.baseline) || !keys(raw.baseline, ['project_id', 'revision', 'digest']) || !words(raw.baseline.project_id) ||
      typeof raw.baseline.revision !== 'number' || !Number.isSafeInteger(raw.baseline.revision) || raw.baseline.revision < 1 ||
      !fingerprint(raw.baseline.digest) ||
      !object(risk) || !keys(risk, ['id', 'name', 'severity']) || !words(risk.id) || !words(risk.name) ||
      typeof risk.severity !== 'string' || !['low', 'medium', 'high', 'critical'].includes(risk.severity)) return;
  const samples = evalCases(raw.cases);
  if (!samples) return;
  const now = new Date();
  const calibration = Object.hasOwn(raw, 'calibration') ? parseCalibration(raw.calibration, samples, raw.baseline.project_id, +now) : undefined;
  if (!calibration && (Object.hasOwn(raw, 'calibration') || samples.some(sample => sample.scenario.calibration))) return;
  const expires = typeof raw.expires_at === 'string' ? knowledgeInstant(raw.expires_at) : NaN;
  if (!(expires > +now)) return;
  const report = await validateEvaluationReport({
    version: 1, id: raw.id, revision: raw.revision, digest: digest(null), project_id: raw.baseline.project_id,
    scope: raw.scope, inputs: { version: '1', digest: digest(null) }, policy: raw.policy, benchmark: raw.benchmark,
    adjudicator: 'independent-evaluation', published_at: now.toISOString(), expires_at: raw.expires_at,
    statistics: { samples: 0, adjudicated: 0, critical_false_accepts: 0, false_rejects: 0 },
    limits: ['仅适用于登记的范围和试点样本。', '按业务单元去重。未裁定与故障注入单列。', '本报告未进行概率校准。'],
  });
  if (!report || risk.id !== report.scope.risk) return;
  const baseline = raw.baseline as ReliabilityBaseline;
  return { report, baseline, scope_digest: digest([report.scope, risk as Risk]), review_digest: raw.review_digest,
    adjudicator: actor, input_digest: digest(raw), samples, ...(calibration && { calibration }) } satisfies Run;
}

function updateSample(run: Run, command: string, sample: Sample, raw: Record<string, unknown>, actor: string) {
  if (command === 'freeze') {
    if (actor === run.adjudicator || !isPrediction(raw) || raw.citations.some(citation => sample.scenario.evidence.includes(citation))) {
      return blocked('EVALUATION_PREDICTION_INVALID');
    }
    const first = { actor, prediction: raw };
    if (sample.first && digest(sample.first) !== digest(first)) return blocked('EVALUATION_FIRST_FROZEN');
    sample.first ??= first;
    return complete;
  }
  if (!sample.first) return blocked('EVALUATION_FIRST_REQUIRED');
  if (command === 'follow-up') {
    if (actor !== sample.first.actor || !isPrediction(raw)) return blocked('EVALUATION_FOLLOW_UP_INVALID');
    if (sample.follow_up && digest(sample.follow_up) !== digest(raw)) return blocked('EVALUATION_FOLLOW_UP_FROZEN');
    sample.follow_up ??= raw;
    return complete;
  }
  if (actor !== run.adjudicator) return blocked('EVALUATION_ADJUDICATOR_REQUIRED');
  const blind = blindSample(sample);
  if (command === 'blind') return { ...complete, ...blind };
  if (command === 'flag') {
    if (sample.flagged) return complete;
    if (sample.verdict || !sample.scenario.critical || sample.first.prediction.level !== 'A') return blocked('EVALUATION_FLAG_INVALID');
    sample.flagged = true;
    return complete;
  }
  if (!isVerdict(raw) || raw.blind_digest !== blind.blind_digest ||
      raw.defect_detected && sample.scenario.origin !== 'injection') return blocked('EVALUATION_VERDICT_INVALID');
  if (sample.verdict && digest(sample.verdict) !== digest(raw)) return blocked('EVALUATION_VERDICT_FROZEN');
  sample.verdict ??= raw;
  return complete;
}

function matchingEntry(entry: Entry, run: Run) {
  return object(entry) && object(entry.baseline) && entry.baseline.project_id === run.baseline.project_id && entry.scope_digest === run.scope_digest;
}

function publishable(run: Run, history: Run[], suspended: boolean) {
  const { samples } = run;
  const positive = (sample: Sample) => sample.scenario.origin === 'benchmark' &&
    sample.verdict?.usable && sample.first?.prediction.level === 'A';
  const negative = (sample: Sample) => sample.scenario.origin === 'injection' &&
    sample.verdict?.defect_detected && !sample.first?.prediction.may_rely_on_scope;
  if (!samples.some(positive) || !samples.some(negative) ||
      samples.some(sample => sample.scenario.critical && (!sample.verdict || sample.first?.prediction.level === 'A' && criticalError(sample) ||
        sample.scenario.origin === 'injection' && !negative(sample)))) return false;
  if (!suspended) return true;
  const exposed = history.flatMap(item => item.samples);
  const families = new Set(exposed.map(({ scenario: { unit } }) => digest([unit.scenario, unit.phase, unit.conditions])));
  const oldEvidence = new Set(exposed.flatMap(sample => sample.scenario.evidence));
  const receipts = new Set(exposed.flatMap(sample => sample.first ? [sample.first.prediction.receipt_digest] : []));
  const hasFreshReceipt = (sample: Sample) => {
    const receipt = sample.first?.prediction.receipt_digest;
    return receipt !== undefined && !receipts.has(receipt) &&
      !samples.some(other => other !== sample && other.first?.prediction.receipt_digest === receipt);
  };
  const heldOut = (sample: Sample) => {
    const { unit, evidence } = sample.scenario;
    return hasFreshReceipt(sample) && !families.has(digest([unit.scenario, unit.phase, unit.conditions])) &&
      evidence.every(item => !oldEvidence.has(item));
  };
  const failures = exposed.filter(triggersSuspension);
  const replayed = failures.every(failed => samples.some(sample => sample.key === failed.key &&
    hasFreshReceipt(sample) && sample.verdict && (sample.scenario.origin === 'injection' ? negative(sample) : sample.verdict.usable)));
  return replayed && samples.some(sample => heldOut(sample) && positive(sample)) &&
    samples.some(sample => heldOut(sample) && negative(sample));
}

function summarizeRun(run: Run, history: Run[]) {
  const summary = evaluationSummary(run.samples);
  if (!run.calibration) return summary;
  const { display, ...statistics } = calibrationSummary(run.calibration, run.samples, history.flatMap(previous => previous.samples));
  const calibration = display && !run.report.scope.host
    ? { ...statistics, reason: 'HOST_MODEL_NOT_PINNED' }
    : { ...statistics, ...(display && { display }) };
  return { ...summary, calibration };
}

function makeReport(run: Run, summary: ReturnType<typeof summarizeRun>, prior?: EvaluationReport) {
  const calibration = 'calibration' in summary ? summary.calibration?.display : undefined;
  return seal({ ...run.report, published_at: new Date().toISOString(), status: 'validated',
    inputs: { version: '1', digest: digest([run.input_digest, run.samples]) },
    summary_digest: digest(summary), review_digest: run.review_digest,
    ...(prior && { supersedes: reportPin(prior) }),
    ...(calibration && { calibration, limits: [...run.report.limits.slice(0, -1),
      '概率只用于模型版本与当前范围一致的 A 级结果，且依赖已登记的抽样假设。'] }),
    statistics: { samples: summary.total.samples, adjudicated: summary.total.adjudicated,
      critical_false_accepts: summary.total.critical_false_accepts.numerator, false_rejects: summary.total.false_rejects.numerator },
  });
}

export async function evaluationCommand(root: string, command: string, confirmed: boolean) {
  if (!operations.includes(command) || confirmed !== admin.includes(command)) return blocked('EVALUATION_COMMAND_INVALID');
  const actor = process.env.ONTOWICK_EVALUATION_ACTOR;
  if (!words(actor)) return blocked('EVALUATION_ACTOR_REQUIRED');
  let raw: unknown;
  try { raw = JSON.parse((await buffer(process.stdin)).toString('utf8')); }
  catch { return blocked('EVALUATION_INPUT_INVALID'); }
  if (!object(raw)) return blocked('EVALUATION_INPUT_INVALID');
  return withEvaluationFiles(root, async files => {
    const authority = (files.trust ?? { version: 1, entries: [] }) as Authority;
    const ledger = (files.ledger ?? { version: 1, id: randomUUID(), trust: files.trustPath, runs: [] }) as Ledger;
    if (!object(authority) || authority.version !== 1 || !Array.isArray(authority.entries) ||
        !object(ledger) || ledger.version !== 1 || ledger.trust !== files.trustPath || !Array.isArray(ledger.runs)) {
      return blocked('EVALUATION_STORE_INVALID');
    }
    const previous = ledger.runs.at(-1);
    const run = command === 'open' ? await openRun(raw, actor) : previous;
    if (!run) return blocked('EVALUATION_RUN_REQUIRED');
    const matches = authority.entries.filter(entry => matchingEntry(entry, run));
    const current = matches[0];
    if (matches.length > 1 || current?.ledger_id && current.ledger_id !== ledger.id) return blocked('EVALUATION_AUTHORITY_CONFLICT');
    const prior = current && await validateEvaluationReport(current.report);
    const saveAuthority = (entry: Entry) => files.saveTrust({ ...authority,
      entries: [...authority.entries.filter(item => item !== current), entry] });
    const entryFor = (report: unknown): Entry => ({ baseline: run.baseline, scope_digest: run.scope_digest,
      ledger_id: ledger.id, review_digest: run.review_digest, visibility: 'reference', report });
    const triggerPin = (sample: Sample) => digest([ledger.id, sample.key]);
    const suspend = async (reason: NonNullable<Entry['suspension']>['reason'], sample?: Sample) => {
      if (current?.suspension) return;
      // 先扣留采用权限。中断后重跑同一请求，仍会完成私有记录。
      await saveAuthority({ ...(current ?? entryFor(null)), ledger_id: ledger.id,
        suspension: { reason, digest: digest([ledger.id, run.input_digest, reason]), ...(sample && { trigger: triggerPin(sample) }) } });
    };

    if (command === 'open') {
      if (previous?.input_digest === run.input_digest) return complete;
      if (current?.suspension?.trigger && !ledger.runs.some(item => item.samples.some(sample =>
        triggersSuspension(sample) && triggerPin(sample) === current.suspension!.trigger))) return blocked('EVALUATION_RETRY_REQUIRED');
      if (previous && (run.scope_digest !== previous.scope_digest || run.baseline.project_id !== previous.baseline.project_id ||
          run.report.id !== previous.report.id || run.report.revision !== previous.report.revision + 1 ||
          run.adjudicator !== previous.adjudicator || !(previous.published || current?.suspension ||
            previous.publication && prior?.digest === previous.publication.digest)) ||
          !previous && run.report.revision !== (prior?.revision ?? 0) + 1) return blocked('EVALUATION_REVISION_INVALID');
      if (previous?.publication && prior?.digest === previous.publication.digest) previous.published = true;
      ledger.runs.push(run);
      await files.saveLedger(ledger);
      return complete;
    }

    if (['summary', 'report'].includes(command)) {
      if (actor !== run.adjudicator) return blocked('EVALUATION_ADJUDICATOR_REQUIRED');
      const selected = keys(raw, []) ? run : keys(raw, ['revision']) && ledger.runs.find(item => item.report.revision === raw.revision);
      if (!selected || command === 'report' && !(selected.published || selected.publication && selected.publication.digest === prior?.digest)) {
        return blocked('EVALUATION_REPORT_UNKNOWN');
      }
      const history = ledger.runs.filter(item => item.report.revision < selected.report.revision);
      return { ...complete, ...(command === 'report' && { report: selected.publication }), summary: summarizeRun(selected, history) };
    }

    if (command === 'publish' || command === 'revoke') {
      if (actor !== run.adjudicator || !keys(raw, [])) return blocked('EVALUATION_ADJUDICATOR_REQUIRED');
      if (command === 'revoke') {
        if (!current) return blocked('EVALUATION_PUBLICATION_REQUIRED');
        await suspend('EVALUATION_WITHDRAWN');
        return { ...complete, assessment: 'suspended' };
      }
      const summary = summarizeRun(run, ledger.runs.slice(0, -1));
      if (run.publication && prior?.digest === run.publication.digest) {
        if (!run.published) {
          run.published = true;
          await files.saveLedger(ledger);
        }
        return current?.suspension ? blocked('EVALUATION_REPLACEMENT_REQUIRED') : { ...complete, report: run.publication, summary };
      }
      if (current?.suspension && current.suspension.digest ===
          digest([ledger.id, run.input_digest, current.suspension.reason])) return blocked('EVALUATION_REPLACEMENT_REQUIRED');
      if (current?.suspension && ledger.runs.some(item => item.samples.some(sample => sample.flagged && !sample.verdict))) {
        return blocked('EVALUATION_ADJUDICATION_PENDING');
      }
      if (knowledgeInstant(run.report.expires_at) <= Date.now() ||
          !publishable(run, ledger.runs.slice(0, -1), Boolean(current?.suspension))) return blocked('EVALUATION_GATE_NOT_MET');
      if (run.report.scope.host && authority.host && digest(run.report.scope.host) !== digest(authority.host)) {
        return blocked('EVALUATION_HOST_MISMATCH');
      }
      const publicationBase = digest(current ?? null);
      if (run.publication && run.publication_base !== publicationBase) return blocked('EVALUATION_REPLACEMENT_REQUIRED');
      if (!run.publication) {
        run.publication_base = publicationBase;
        run.publication = makeReport(run, summary, prior);
        await files.saveLedger(ledger);
      }
      const host = run.report.scope.host ?? authority.host;
      await files.saveTrust({ ...authority, ...(host && { host }),
        entries: [...authority.entries.filter(item => item !== current), entryFor(run.publication)] });
      run.published = true;
      await files.saveLedger(ledger);
      return { ...complete, report: run.publication, summary };
    }

    const { revision, ...input } = raw;
    const historical = Object.hasOwn(raw, 'revision');
    const selected = historical ? ledger.runs.find(item => item.report.revision === revision) : run;
    if (!selected || historical && (!(command === 'blind' || command === 'judge') || !current?.suspension || selected === run)) {
      return blocked('EVALUATION_REVISION_INVALID');
    }
    const sample = selected.samples.find(item => item.scenario.id === input.sample);
    if (!sample) return blocked('EVALUATION_SAMPLE_UNKNOWN');
    if (selected.publication || historical && !sample.flagged) return blocked('EVALUATION_RUN_CLOSED');
    if (command === 'freeze' && sample.scenario.origin === 'feedback' && isPrediction(input) &&
        ledger.runs.some(item => item.samples.some(other => other !== sample && other.scenario.origin === 'feedback' &&
          other.first?.prediction.receipt_digest === input.receipt_digest))) return blocked('EVALUATION_FEEDBACK_DUPLICATE');
    const result = updateSample(selected, command, sample, input, actor);
    if (result.status !== 'completed' || command === 'blind') return result;
    if (triggersSuspension(sample)) {
      await suspend('CRITICAL_EVALUATION_FINDING', sample);
    }
    await files.saveLedger(ledger);
    return result;
  });
}
