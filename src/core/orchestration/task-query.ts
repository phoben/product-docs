import { knowledgeInstant, object } from '../../schema/knowledge.ts';
import type { CheckItem } from '../../schema/reliability.ts';
import { assessEvaluation, localEvaluationAuthority, reuseDecision } from '../knowledge/evaluation.ts';
import { conditionMatch, expandRequiredRelations } from '../knowledge/relation-expansion.ts';
import { queryRevisions, readQueryChecks } from '../knowledge/store.ts';
import { accessView, visibleForPurpose } from '../query/access.ts';
import { compactHit, type sourceLocation } from '../query/answer.ts';
import { cursorBinding, cursorError, paginate, validateBudget } from '../query/budget.ts';
import { queryTaskEvidence, type QueryHost, type QueryRequest } from '../query/index.ts';
import { judgeConfidence, runtimeVerification } from './task-confidence.ts';
import { evidenceCapabilityRequired, evidenceMode } from './evidence-mode.ts';

export type CheckScope = { report: string; action: string; phase: string; conditions: Record<string, unknown> };

export function validCheckScope(input: unknown): input is CheckScope {
  const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max && Boolean(value.trim());
  return object(input) && Object.keys(input).every(key => ['report', 'action', 'phase', 'conditions'].includes(key)) &&
    [input.report, input.action, input.phase].every(value => text(value, 128)) &&
    object(input.conditions) && Object.entries(input.conditions).every(([key, value]) =>
      text(key, 128) && (text(value, 256) || typeof value === 'boolean' || Number.isFinite(value)));
}
export type Question = { id: string; text: string; lookup?: string; purpose: 'development' | 'delivery' | 'runtime';
  domain?: string; time?: QueryRequest['time']; checks?: CheckScope; verify_answer?: true };
export type KnowledgePin = { project_id: string; revision: number; digest: string } | null;
export type TaskBudget = Pick<QueryRequest, 'maxTokens' | 'cursor'> & { format?: 'conclusions' };
type Answer = Awaited<ReturnType<typeof queryTaskEvidence>>;
type Hit = Extract<Answer, { ambiguous: boolean }>['results'][number];
const accessPurpose = (purpose: Question['purpose']) => purpose === 'delivery' ? 'delivery' : 'development';

async function checkReports(root: string, pin: KnowledgePin) {
  const history = await queryRevisions(root, false);
  const snapshot = history.snapshots?.[0];
  if (snapshot?.digest === pin?.digest && snapshot) return readQueryChecks(root, snapshot);
}

function planChecks(book: Awaited<ReturnType<typeof checkReports>>, question: Question, at: number, host?: QueryHost) {
  const request = question.checks;
  if (!book || !request || question.time || question.purpose === 'delivery' && !host) return;
  if (host && !host.checkReports?.some(grant => grant.id === request.report && grant.bundleDigest === book.report.digest)) return;
  const picked = book.report.questions.find(item => item.id === request.report && item.purpose === question.purpose && knowledgeInstant(item.reviewed_at) <= at &&
    (!question.domain || item.scope.domain === question.domain));
  const phase = book.report.phases.find(item => item.id === request.phase &&
    item.scope === picked?.scope.id && item.domain === picked.scope.domain);
  if (!picked || !phase) return;
  const relevant = new Set(picked.items.map(item => item.check));
  const phases = book.report.phases.filter(item => item.scope === phase.scope && item.domain === phase.domain);
  const phaseIds = new Set(phases.map(item => item.id));
  const checks = book.report.checks.filter(item => relevant.has(item.id));
  if (!checks.some(item => item.action === request.action && item.phase === request.phase)) return;
  const relations = book.report.relations.filter(link => link.type === 'phase_successor'
    ? phaseIds.has(link.from) && phaseIds.has(link.to)
    : relevant.has(link.from) && (link.type === 'checks_rule' || relevant.has(link.to)));
  if (host) {
    const required = new Set([...checks.flatMap(check => [check.action, ...check.leads.map(lead => lead.id)]),
      ...relations.flatMap(link => [...link.evidence, ...(link.type === 'checks_rule' ? [link.to] : [])]),
      ...picked.evidence.map(source => source.id)]);
    const visible = accessView(host, accessPurpose(question.purpose))!;
    for (const id of required) {
      const item = book.records.get(id);
      if (!item || !visible.has(JSON.stringify([item.id, item.revision])) || !visibleForPurpose(item, accessPurpose(question.purpose))) return;
      if (item.kind === 'claim') for (const source of item.evidence_ids as string[]) required.add(source);
      if (Array.isArray(item.derived_from)) for (const source of item.derived_from as { id: string }[]) required.add(source.id);
    }
  }
  const independent = picked.inventory.independence === 'independent' && Boolean(picked.inventory.expected);
  const expanded = expandRequiredRelations({ phases, checks, relations, rules: book.rules },
    { ...request, expected: independent ? checks : [] });
  const exclusions = picked.items.flatMap(item => {
    if (item.status !== 'not_applicable' || conditionMatch([checks.find(check => check.id === item.check)!.conditions], request.conditions)?.length !== 0) return [];
    return [{ check: item.check, reason: item.reason, review_when: item.review_when,
      evidence: picked.evidence.filter(source => item.evidence.includes(source.id)) }];
  });
  const excluded = new Set(exclusions.map(item => item.check));
  const applicableLinks = expanded.relations.filter(item => !excluded.has(item.from));
  // 保留仍待确认的条件，规则的不同适用路径随同一条证据交付。
  const byRule = new Map<string, { conditions: Record<string, unknown>[]; priority: number }>();
  const exceptional = new Set(expanded.relations.filter(item => item.type === 'exception' || item.type === 'conflict')
    .flatMap(item => [item.from, item.to]));
  const critical = new Set(checks.filter(item => book.report.risks.some(risk => risk.id === item.risk && risk.severity === 'critical'))
    .map(item => item.id));
  for (const item of expanded.rules) {
    if (!applicableLinks.some(link => link.type === 'checks_rule' && link.to === item.id)) continue;
    const urgent = expanded.relations.some(link => link.type === 'checks_rule' && link.to === item.id &&
      (exceptional.has(link.from) || critical.has(link.from)));
    const entry = byRule.get(item.id) ?? { conditions: [], priority: 1 };
    entry.conditions.push(item.conditions);
    if (urgent) entry.priority = 0;
    byRule.set(item.id, entry);
  }
  const built = new Map<string, { check: CheckItem; rules: string[] }>();
  const rulesById = new Map(book.rules.map(rule => [rule.id, rule]));
  for (const check of checks) {
    const rules = relations.flatMap(link => {
      if (link.type !== 'checks_rule' || link.from !== check.id) return [];
      const rule = rulesById.get(link.to);
      return rule && conditionMatch([check.conditions, link.conditions, rule.conditions ?? {}], request.conditions) !== undefined ? [rule.id] : [];
    });
    built.set(check.id, { check, rules: [...new Set(rules)] });
  }
  const applicable = new Set([...expanded.checks.map(item => item.id), ...expanded.unresolved
    .filter(item => built.has(item.id)).map(item => item.id)].filter(id => !excluded.has(id)));
  const excludedRules = new Set(relations.filter(item => item.type === 'checks_rule' && excluded.has(item.from) && !byRule.has(item.to))
    .map(item => item.to));
  const known = independent && expanded.expected_count > 0 && !expanded.boundary;
  return { byRule, known, partial: Boolean(expanded.boundary || expanded.unresolved.some(issue => !excluded.has(issue.id))),
    boundary: expanded.boundary?.reason, checks: [...applicable].map(id => built.get(id)!), links: applicableLinks,
    digest: book.report.digest, scope: picked.scope, exclusions, excludedRules,
    review: book.scopeReports?.find(report => report.id === picked.id),
    risk: book.report.risks.find(risk => risk.id === picked.scope.risk) };
}

function coverage(plan: ReturnType<typeof planChecks>, hits: Hit[], unavailable: ReadonlySet<string>) {
  const byId = new Map(hits.map(hit => [hit.record.id, hit]));
  if (!plan?.known) return { expected: null, not_built: null, not_fetched: null,
    code: plan?.boundary ?? 'UNKNOWN_DENOMINATOR', missing_checks: [] };
  const notBuilt = plan.checks.filter(item => !item.rules.length);
  const notFetched = plan.checks.filter(({ check, rules }) => rules.length &&
    (check.leads.some(item => unavailable.has(item.id)) || rules.some(id => {
      const hit = byId.get(id);
      return !hit || !plan.links.some(link => link.type === 'checks_rule' && link.from === check.id && link.to === id &&
        !link.evidence.some(source => unavailable.has(source))) ||
        check.evidence_types.some(kind => !hit.basis?.some(item => item.relation === 'supports' &&
          (item.perspective ?? hit.record.perspective) === kind));
    })));
  return { expected: plan.checks.length, not_built: notBuilt.length, not_fetched: notFetched.length,
    ...(plan.partial ? { code: 'CHECKS_INCOMPLETE' } : {}),
    missing_checks: [
      ...notBuilt.map(({ check }) => ({ check: check.id, code: 'CHECK_NOT_BUILT' })),
      ...notFetched.map(({ check }) => ({ check: check.id, code: 'CHECK_EVIDENCE_REQUIRED' })),
    ] };
}

function priority(hit: Hit, necessary: boolean, preferred: boolean) {
  if ('conflict' in hit && hit.conflict) return necessary ? 0 : 1;
  const atomic = hit.record.atomic_rule as { severity?: string } | undefined;
  if (preferred || atomic?.severity === 'blocking') return 1;
  return necessary ? 2 : hit.record.kind === 'claim' ? 3 : 4;
}

async function verifyPurpose(root: string, question: Question, pin: KnowledgePin, plan: ReturnType<typeof planChecks>, hits: Hit[], at: number):
  Promise<'met' | 'unknown' | 'failed'> {
  if (!plan?.byRule.size || !pin || !question.checks) return 'unknown';
  const { report: _report, ...input } = question.checks;
  const byId = new Map(hits.map(hit => [hit.record.id, hit]));
  const results = [];
  for (const id of plan.byRule.keys()) {
    const hit = byId.get(id);
    const supporting = hit?.basis?.filter(item => item.relation === 'supports') ?? [];
    const original = supporting.flatMap(item => item.original ? [item] : item.roots ?? []);
    const implementation = original.filter(item => (item.perspective ?? hit?.record.perspective) === 'implemented');
    if (question.purpose === 'delivery') results.push(original.some(item =>
      (item.perspective ?? hit?.record.perspective) === 'required') ? 'met' : 'unknown');
    else if (question.purpose !== 'runtime') results.push(implementation.length ? 'met' : 'unknown');
    else if (hit) results.push(await runtimeVerification(root, plan.scope, input, pin.revision, at, hit.record,
      original.filter(item => (item.perspective ?? hit.record.perspective) === 'observed'), implementation));
    else results.push('unknown');
  }
  return results.includes('failed') ? 'failed' : results.every(item => item === 'met') ? 'met' : 'unknown';
}

export async function queryQuestions(root: string, input: Question[], pin: KnowledgePin, host?: QueryHost, declaredHost?: string,
  strictReadOnly = false) {
  const mode = evidenceMode();
  const at = (host?.now?.() ?? new Date()).getTime();
  const needsChecks = mode && mode !== 'rollback' &&
    input.some(item => item.checks && (!host || host.checkReports?.some(grant => grant.id === item.checks?.report)));
  const book = needsChecks && pin ? await checkReports(root, pin) : undefined;
  const localAuthority = book && await localEvaluationAuthority(root);
  const authority = host ? host.evaluationAuthority : localAuthority;
  const questions = [], changes = [], plans = [];
  let index: { status: string } = { status: 'unavailable' };
  let source_check: Extract<Answer, { ambiguous: boolean }>['source_check'];
  for (const question of input) {
    const { id, text, lookup, purpose, domain, time } = question;
    const plan = planChecks(book, question, at, host);
    if (!mode || mode === 'strict' && (!plan || !plan.known ||
        plan.scope.judge_version !== '1' || plan.scope.retrieval_version !== '1')) {
      questions.push({ id, purpose, status: 'gap', evidence: [], code: evidenceCapabilityRequired.code });
      plans.push({ plan: undefined, coverage: coverage(undefined, [], new Set()), confidenceInput: undefined });
      continue;
    }
    const allowed = host || purpose !== 'delivery';
    const result = pin && allowed
      ? await queryTaskEvidence(root, { text: lookup ?? text, purpose: accessPurpose(purpose), domain, time, locate: true },
        { at, digest: pin.digest, rules: new Set(plan?.byRule.keys()), strictReadOnly,
          excludedRules: plan?.excludedRules, exclusionSources: plan?.exclusions.flatMap(item => item.evidence.map(source => source.id)),
          facts: question.checks?.conditions ?? (object(time?.conditions) ? time.conditions : undefined) }, host)
      : undefined;
    const succeeded = result && 'ambiguous' in result && 'results' in result;
    const hits = succeeded ? result.results : [];
    const evidence = hits.map(compactHit);
    const health = succeeded ? result.task_health : undefined;
    const exclusions = health?.exclusion === 'met' ? plan?.exclusions : undefined;
    const excluded = Boolean(exclusions?.length && plan?.known && !plan.checks.length && !plan.partial);
    const status = succeeded && (result.ambiguous || evidence.some(hit => 'conflict' in hit && hit.conflict)) ? 'ambiguous'
      : evidence.length || excluded ? 'hit' : 'gap';
    if (succeeded) {
      if (index.status === 'unavailable' || index.status === 'ready' && !('recovery' in index)) index = result.index;
      if (result.source_check && (!source_check || source_check.status === 'checked')) source_check = result.source_check;
      changes.push(...result.reconciliation?.changes ?? []);
    } else if (pin && allowed) {
      index = { status: 'degraded' };
    }
    const unavailable = new Set(succeeded ? result.reconciliation?.changes?.map(item => item.id) : []);
    const needsReview = Boolean(health?.stale || hits.some(hit => hit.review_required));
    const { missing_checks, ...counts } = coverage(plan, hits, unavailable);
    const report = { ...counts, ...(needsReview ? { code: 'RECONCILE_REQUIRED' } : {}) };
    const verification = mode === 'rollback' ? 'unknown' : await verifyPurpose(root, question, pin, plan, hits, at);
    const confidenceInput = mode !== 'rollback' && (mode === 'observe' || question.checks || purpose === 'runtime') ? { purpose, coverage: report,
      pinned: Boolean(pin), scope: Boolean(plan && !plan.partial && (!plan.exclusions.length || exclusions)),
      evidence: excluded || Boolean(plan?.byRule.size && report.not_fetched === 0), excluded,
      ambiguous: status === 'ambiguous', conflict: Boolean(health?.conflict) || verification === 'failed', verification,
      invalid: Boolean(health?.invalid || health?.exclusion === 'failed'), stale: needsReview,
      optional: Boolean(health?.optional),
    } : undefined;
    const assessment = confidenceInput && await assessEvaluation(authority, plan?.review, plan?.risk, at, declaredHost, localAuthority);
    const judged = confidenceInput && judgeConfidence(confidenceInput);
    const confidence = (mode === 'compatible' || mode === 'strict') && judged && assessment ? { ...judged, ...reuseDecision(judged.level, assessment, purpose),
      ...(exclusions?.length ? { exclusions } : {}) } : undefined;
    const observation = mode === 'observe' && judged && assessment
      ? { level: judged.level, assessment: assessment.status, may_rely_on_scope: false as const } : undefined;
    const adoption_checks = (question.verify_answer || plan?.risk?.severity === 'critical') ? {
      verify_answer: Boolean(question.verify_answer),
      items: plan?.checks.map(({ check, rules }) => ({ id: check.id, name: check.name, types: check.evidence_types, rules })) ?? [],
      missing: missing_checks,
    } : undefined;
    questions.push({ id, purpose, status, evidence, ...(needsReview ? { code: 'RECONCILE_REQUIRED' }
      : status === 'gap' ? { code: 'EVIDENCE_REQUIRED' } : {}),
      ...(question.checks ? { coverage: report } : {}), ...(confidence ? { confidence } : {}),
      ...(adoption_checks ? { adoption_checks } : {}), ...(observation ? { observation } : {}) });
    plans.push({ plan, coverage: report, confidenceInput, missing_checks });
  }
  return { questions, plans, changes, index, source_check, at, mode };
}

export async function pageQuestions(root: string, id: string, goal: string, input: Question[], pin: KnowledgePin,
  options: TaskBudget, host?: QueryHost, declaredHost?: string, preview?: { gitHead: string | null }) {
  const invalid = validateBudget(options, host);
  if (invalid) return invalid;
  const { questions, plans, index, source_check, at, mode } = await queryQuestions(root, input, pin, host, declaredHost);
  if (questions.every(question => question.code === evidenceCapabilityRequired.code)) {
    return options.cursor ? cursorError() : evidenceCapabilityRequired;
  }
  const manual = mode === 'observe' || mode === 'rollback';
  const ranked = questions.flatMap(({ id, evidence }, i) => evidence.map(hit => {
    const necessary = manual ? undefined : plans[i].plan?.byRule.get(hit.record.id);
    return { priority: priority(hit, Boolean(necessary), necessary?.priority === 0),
      item: { ...hit, question_id: id, ...(necessary ? { required_conditions: necessary.conditions } : {}) } };
  })).sort((a, b) => a.priority - b.priority);
  const results = ranked.map(({ item }) => item);
  const permission = host ? [...new Set(input.flatMap(item => [...accessView(host, accessPurpose(item.purpose))!]))] : undefined;
  const watch = source_check && {
    status: source_check.status, sequence: source_check.sequence, merged_sequence: source_check.merged_sequence,
    compensation: source_check.compensation, code: source_check.code,
  };
  const seal = await cursorBinding(root, {}, host, permission && new Set(permission), pin ? [pin.digest] : [], [], at, {
    contract: 'task-questions-v1', id, goal, input, results, ...(preview && { preview }),
    ...(options.format && { format: options.format }),
    ...(mode !== 'compatible' && { mode }),
    plans: plans.map((item, i) => [item.plan?.digest, item.coverage, questions[i].confidence]),
    permissions: host && input.map(item => [...accessView(host, accessPurpose(item.purpose))!].sort()),
    report_grants: host?.checkReports?.map(grant => JSON.stringify([grant.id, grant.bundleDigest])).sort(),
    watch,
  });
  const remaining = (next: number) => {
    const counts = new Map<string, number>();
    const waiting = new Map<string, Set<string>>();
    for (const hit of results.slice(next)) {
      counts.set(hit.question_id, (counts.get(hit.question_id) ?? 0) + 1);
      const rules = waiting.get(hit.question_id) ?? new Set<string>();
      rules.add(hit.record.id);
      waiting.set(hit.question_id, rules);
    }
    const summaries = questions.map(({ evidence: _evidence, ...question }, i) => {
      if (question.code === evidenceCapabilityRequired.code) return question;
      const { plan, confidenceInput, coverage } = plans[i];
      const remainingRules = waiting.get(question.id);
      const notDelivered = Boolean(remainingRules && plan && [...plan.byRule.keys()].some(id => remainingRules.has(id)));
      const revised = confidenceInput && notDelivered && judgeConfidence({ ...confidenceInput, notDelivered });
      return { ...question, ...(preview && { lookup: input[i].lookup ?? input[i].text }),
        coverage: { ...coverage, not_delivered: counts.get(question.id) ?? 0 },
        ...(revised && question.observation ? { observation: { ...question.observation, level: revised.level } } : {}),
        ...(revised && question.confidence ? { confidence: { ...question.confidence, ...revised,
          ...reuseDecision(revised.level, question.confidence.assessment, question.purpose) } } : {}) };
    });
    const more_required = next < results.length;
    const output = options.format === 'conclusions' ? summaries.map(question => {
      if (!question.confidence) return question;
      const { dimensions: _dimensions, ...confidence } = question.confidence;
      return { ...question, confidence };
    }) : summaries;
    return { questions: output, more_required, status: manual || more_required || preview?.gitHead === null || watch && watch.status !== 'checked' ||
      summaries.some(question => question.status !== 'hit' || question.confidence?.level === 'C' || question.confidence?.level === 'D' ||
      question.confidence?.assessment.status === 'suspended' || question.confidence?.level === 'A' && !question.confidence.may_rely_on_scope ||
      question.coverage?.not_built !== 0 || question.coverage?.not_fetched !== 0 || question.coverage?.code) ? 'needs_agent' : 'completed',
    ...(more_required ? { next_action: 'CONTINUE_QUERY' } : {}) };
  };
  const summary = { status: 'needs_agent', ...(host ? {} : { revision: pin?.revision, index,
    ...(watch && watch.status !== 'checked' ? { source_check: watch, code: 'RECONCILE_REQUIRED' } : {}) }),
    ...(preview && { goal, task_id: null, checkpoint: null, git_head: preview.gitHead,
      ...(preview.gitHead === null && { git_head_status: 'unavailable', limitations: ['TASK_GIT_HEAD_UNAVAILABLE'] }) }),
    ...(host && index.status !== 'ready' ? { index: { status: index.status } } : {}) };
  if (options.cursor && !results.length) return cursorError();
  // 一条规则连同条件、反例和引用作为一个分页单元。过小的预算可用原游标加大后重试。
  const output = options.format === 'conclusions' ? results.map(conclusionHit) : results;
  return Object.assign({ status: 'needs_agent' }, paginate(summary, output, undefined, options.maxTokens, options.cursor, seal, remaining));
}

function conclusionHit(hit: Hit & { question_id: string; required_conditions?: unknown }) {
  if (hit.record.kind !== 'claim') return hit;
  const { kind, id, revision: ruleRevision, name, value, conditions, calculation, perspective, valid_time, record_time, atomic_rule, conclusion } = hit.record;
  const { revision, question_id, required_conditions, basis, conflict, conflicting_claims, review_required, source_review } = hit;
  return { revision, question_id, record: { id, kind, revision: ruleRevision, name, value, conditions, calculation, perspective, valid_time, record_time, atomic_rule,
    ...(basis?.some(item => item.relation === 'supports') && typeof conclusion === 'string' ? { conclusion } : {}) },
    required_conditions, basis: basis?.map(conclusionCitation), ...(conflict ? { conflict } : {}),
    ...(conflicting_claims?.length ? { conflicting_claims: conflicting_claims.map(item =>
      ({ ...item, basis: item.basis.map(conclusionCitation) })) } : {}),
    ...('freshness' in hit ? { freshness: hit.freshness } : {}), review_required, source_review };
}

function conclusionLocation({ id, revision, path, locator, source_version, source_commit }: ReturnType<typeof sourceLocation>) {
  return { id, revision, path, locator, evidence_version: source_version,
    ...(source_commit ? { source_commit } : {}) };
}

function conclusionCitation(item: ReturnType<typeof sourceLocation> & {
  relation: 'supports' | 'refutes'; roots?: ReturnType<typeof sourceLocation>[];
}) {
  return { ...conclusionLocation(item), relation: item.relation,
    ...(item.roots?.length ? { roots: item.roots.map(conclusionLocation) } : {}) };
}
