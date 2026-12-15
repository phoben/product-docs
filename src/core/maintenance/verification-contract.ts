import { object } from '../../schema/knowledge.ts';

export type MaterialVersion = 'before' | 'after';
type Citation = { path: string; version: MaterialVersion; line: number };
type TestResult = { evidence_id: string; result: 'passed' | 'failed' | 'pending' };
export type VerificationEvidence = {
  summary: string; conditions: string[]; exceptions: string[];
  citations: Citation[]; tests: TestResult[]; pending: string[];
};
const verificationEfforts = ['low', 'medium', 'high', 'xhigh'] as const;
export type VerificationEffort = typeof verificationEfforts[number];
export const isVerificationEffort = (value: unknown): value is VerificationEffort =>
  verificationEfforts.some(effort => effort === value);
export const verificationTokenFields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'] as const;
export type VerificationTokenUsage = Partial<Record<typeof verificationTokenFields[number], number>>;
export type VerificationUsage = {
  session_id: string;
  observed?: VerificationTokenUsage;
  final?: { tokens: VerificationTokenUsage; confirmed: boolean };
};
export function readVerificationTokens(value: unknown, complete = false): VerificationTokenUsage | undefined {
  if (!object(value)) return;
  const usage: VerificationTokenUsage = {};
  const values: number[] = [];
  for (const field of verificationTokenFields) {
    const count = value[field];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
      usage[field] = count;
      values.push(count);
    } else if (complete) return;
  }
  const total = values.reduce((sum, count) => sum + count, 0);
  if (values.length && Number.isSafeInteger(total) && (!complete || total > 0)) return usage;
}
export type VerificationCall = { host: 'codex' | 'claude'; model: string; effort?: VerificationEffort;
  session_id: string; turn_id?: string; version?: string; usage?: VerificationTokenUsage };
export type VerificationHandoff = {
  goal: string; scope_id: string; model: string; effort?: VerificationEffort; materials: string[];
  baseline_versions: Record<string, string>;
  changes: { path: string; source_id: string; source_version: string; before: string | null; after: string | null }[];
  rules: string[]; evidence: string[];
  prior_evidence?: VerificationEvidence;
};
export type ReadVerificationMaterial = (path: string, version: MaterialVersion) => Promise<string | undefined>;
export type ObserveVerificationUsage = (usage: VerificationUsage) => Promise<void>;
export type VerificationHostResult =
  | { status: 'completed' | 'checkpoint'; call: VerificationCall; output: unknown }
  // 只有明确未执行模型回合时才报告 charge: false。未提供或 true 都不能证明应释放额度。
  | { status: 'paused'; reason: 'host_unavailable' | 'independent_context_unavailable' | 'timeout' | 'host_quota' |
      'host_failed' | 'authentication_failed' | 'model_mismatch' | 'effort_mismatch' | 'effort_not_allowed'; charge?: boolean };
export type VerificationHost = (handoff: VerificationHandoff, read: ReadVerificationMaterial,
  signal: AbortSignal, observeUsage?: ObserveVerificationUsage) => Promise<VerificationHostResult>;

const text = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\x00-\x1f\x7f]/u.test(value);
const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 64 && value.every(item => text(item, 512));
const keys = (value: Record<string, unknown>, expected: string[]) =>
  Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));

export function readCall(value: unknown, model: string, effort?: VerificationEffort): VerificationCall | undefined {
  if (!object(value) || value.model !== model || (value.host !== 'codex' && value.host !== 'claude') ||
      (effort !== undefined && value.effort !== effort) ||
      (value.effort !== undefined && value.effort !== (effort ?? 'low')) ||
      !text(value.session_id, 160) || (value.turn_id !== undefined && !text(value.turn_id, 160)) ||
      (value.version !== undefined && !text(value.version, 100))) return;
  const usage = readVerificationTokens(value.usage, true);
  if (value.usage !== undefined && !usage) return;
  return { host: value.host, model, session_id: value.session_id,
    ...(usage ? { usage } : {}),
    ...(isVerificationEffort(value.effort) ? { effort: value.effort } : {}),
    ...(value.turn_id ? { turn_id: value.turn_id } : {}), ...(value.version ? { version: value.version } : {}) };
}

export function readEvidence(value: unknown, opened: Map<string, number>, evidenceIds: string[]): VerificationEvidence | undefined {
  if (!object(value) || !keys(value, ['summary', 'conditions', 'exceptions', 'citations', 'tests', 'pending']) ||
      !text(value.summary, 300) || !texts(value.conditions) || !texts(value.exceptions) || !texts(value.pending) ||
      !Array.isArray(value.citations) || !value.citations.length || value.citations.length > 64 ||
      !Array.isArray(value.tests) || value.tests.length > 64) return;
  const citations: Citation[] = [];
  for (const citation of value.citations) {
    if (!object(citation) || !keys(citation, ['path', 'version', 'line']) || !text(citation.path, 512) ||
        (citation.version !== 'before' && citation.version !== 'after') || typeof citation.line !== 'number' ||
        !Number.isSafeInteger(citation.line) || citation.line < 1 ||
        citation.line > (opened.get(JSON.stringify([citation.path, citation.version])) ?? 0)) return;
    citations.push({ path: citation.path, version: citation.version, line: citation.line });
  }
  const tests: TestResult[] = [];
  for (const test of value.tests) {
    if (!object(test) || !keys(test, ['evidence_id', 'result']) || typeof test.evidence_id !== 'string' ||
        !evidenceIds.includes(test.evidence_id) ||
        (test.result !== 'passed' && test.result !== 'failed' && test.result !== 'pending')) return;
    tests.push({ evidence_id: test.evidence_id, result: test.result });
  }
  if (!tests.length && !value.pending.length) return;
  return { summary: value.summary, conditions: value.conditions, exceptions: value.exceptions, citations, tests, pending: value.pending };
}

export function mergeEvidence(prior: VerificationEvidence | undefined, next: VerificationEvidence): VerificationEvidence {
  if (!prior) return next;
  return {
    ...next,
    conditions: [...new Set([...prior.conditions, ...next.conditions])],
    exceptions: [...new Set([...prior.exceptions, ...next.exceptions])],
    citations: [...new Map([...prior.citations, ...next.citations].map(citation => [JSON.stringify(citation), citation])).values()],
    tests: [...new Map([...prior.tests, ...next.tests].map(test => [test.evidence_id, test])).values()],
  };
}
