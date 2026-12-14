import { readFile } from 'node:fs/promises';
import { Ajv } from 'ajv';
import type { EvidencePerspective } from './knowledge-evidence.ts';
import { digest, object, type Diagnostic } from './knowledge.ts';

type Reference = { id: string; revision: number };
type SealedReference = Reference & { digest: string };
type VersionPin = { version: string; digest: string };
export type ReliabilityBaseline = { project_id: string; revision: number; digest: string };
export type Risk = { id: string; severity: 'low' | 'medium' | 'high' | 'critical'; name: string };
export type Phase = { id: string; scope: string; domain: string; name: string };
export type CheckItem = {
  id: string; name: string; phase: string; action: string; risk: string; template_version: string;
  conditions: Record<string, unknown>; evidence_types: EvidencePerspective[]; leads: Reference[];
};
export type CheckRelation = Reference & {
  type: 'checks_rule' | 'phase_successor' | 'requires' | 'exception' | 'conflict' | 'co_impact' | 'related';
  from: string; to: string; conditions: Record<string, unknown>; evidence: string[];
};
export type ReliabilityScope = {
  id: string; domain: string; domain_model: VersionPin; risk: string;
  purpose: 'development' | 'runtime' | 'delivery'; template_version: string; judge_version: string; retrieval_version: string;
  host?: { id: string; model: string; guidance: VersionPin };
  deployment?: { build: string; role: string; configuration: string };
};
type ScopeItem =
  | { check: string; status: 'verified'; rules: string[]; evidence: string[] }
  | { check: string; status: 'not_applicable'; reason: string; evidence: string[]; review_when: string }
  | { check: string; status: 'uninvestigated' | 'unreachable' | 'permission_limited'; reason: string; evidence?: string[] };
export type ScopeReport = SealedReference & {
  version: 1; baseline: ReliabilityBaseline; scope: ReliabilityScope; reviewed_at: string;
  inventory: { independence: 'independent' | 'unknown'; candidates?: VersionPin; expected?: VersionPin; questions?: VersionPin };
  sources: SealedReference[]; items: ScopeItem[]; evaluation?: SealedReference;
};
export type EvaluationReport = SealedReference & {
  version: 1; project_id: string; scope: ReliabilityScope; inputs: VersionPin; policy: VersionPin; benchmark: VersionPin;
  adjudicator: string; published_at: string; expires_at: string; status?: string; limits: string[]; supersedes?: SealedReference;
  summary_digest?: string; review_digest?: string;
  calibration?: { version: 1; probability: number; holdout_direct: number };
  statistics: { samples: number; adjudicated: number; critical_false_accepts: number; false_rejects: number };
};
export type ReliabilityBundle = {
  version: 1; digest: string; baseline: ReliabilityBaseline; risks: Risk[]; phases: Phase[]; checks: CheckItem[];
  relations: CheckRelation[]; scope_reports: ScopeReport[]; evaluations: EvaluationReport[];
};
export type RelationGraph = Pick<ReliabilityBundle, 'risks' | 'phases' | 'checks' | 'relations'>;

const schema = readFile(new URL('../../schemas/knowledge/reliability.schema.json', import.meta.url), 'utf8').then(JSON.parse);
function loadValidator() {
  return schema.then(value => new Ajv({ allErrors: true, strictRequired: false, ownProperties: true }).compile<ReliabilityBundle>(value));
}

let validator: ReturnType<typeof loadValidator> | undefined;
let graphValidator: Promise<import('ajv').ValidateFunction<RelationGraph>> | undefined;
let evaluationValidator: Promise<import('ajv').ValidateFunction<EvaluationReport>> | undefined;

export async function validateEvaluationReport(raw: unknown) {
  const validate = await (evaluationValidator ??= schema.then(value =>
    new Ajv({ ownProperties: true }).compile<EvaluationReport>({ ...value, $ref: '#/$defs/evaluation' })));
  return validate(raw) ? raw : undefined;
}

export async function parseRelationGraph(raw: unknown) {
  const validate = await (graphValidator ??= schema.then(value =>
    new Ajv({ allErrors: true, ownProperties: true }).compile<RelationGraph>({ ...value, $ref: '#/$defs/graph' })));
  return validate(raw) ? raw : undefined;
}

function sealed(value: { digest: string }) {
  const { digest: saved, ...body } = value;
  return digest(body) === saved;
}

export function reportPin({ id, revision, digest }: SealedReference) {
  return { id, revision, digest };
}

export async function parseReliability(raw: unknown, location: string): Promise<{ bundle: ReliabilityBundle } | { diagnostics: Diagnostic[] }> {
  const invalid = (code: string, path: string, message: string) => ({
    diagnostics: [{ code, target: location, location: path, message }],
  });
  if (object(raw) && raw.version !== 1) {
    return invalid('UNKNOWN_RELIABILITY_VERSION', '/version', '可信回执协议版本不受支持');
  }
  const validate = await (validator ??= loadValidator());
  if (!validate(raw)) {
    const errors = validate.errors ?? [];
    const unknown = errors.find(error => error.keyword === 'const' &&
      /^\/(scope_reports|evaluations)\/\d+\/version$/.test(error.instancePath));
    if (unknown) return invalid('UNKNOWN_RELIABILITY_VERSION', unknown.instancePath, '报告协议版本不受支持');
    const exclusion = errors.find(error => {
      const match = /^\/scope_reports\/(\d+)\/items\/(\d+)(\/evidence)?$/.exec(error.instancePath);
      if (!match || !(match[3] || error.params.missingProperty === 'evidence')) return false;
      const report = object(raw) && Array.isArray(raw.scope_reports) ? raw.scope_reports[Number(match[1])] : undefined;
      return report?.items?.[Number(match[2])]?.status === 'not_applicable';
    });
    const error = exclusion ?? errors[0];
    return invalid(exclusion ? 'UNSUPPORTED_EXCLUSION' : 'INVALID_RELIABILITY', error?.instancePath || '/',
      exclusion ? '排除检查项须提供可核对的依据' : '内容不符合可信回执格式');
  }
  if (!sealed(raw)) return invalid('RELIABILITY_DIGEST_MISMATCH', '/digest', '可信回执包内容与摘要不符');
  for (const [field, reports] of [['scope_reports', raw.scope_reports], ['evaluations', raw.evaluations]] as const) {
    for (const [index, report] of reports.entries()) {
      if (!sealed(report)) return invalid('RELIABILITY_DIGEST_MISMATCH', `/${field}/${index}/digest`, '报告内容与摘要不符');
    }
  }
  return { bundle: raw };
}
