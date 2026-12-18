import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { digest, object } from '../../schema/knowledge.ts';
import { documentationDirectory, sourceSettings } from '../config.ts';
import { recoverInterruptedInstallation, registeredPlatforms } from '../install.ts';
import { validSubmissionId, worktreePin, writeJsonOnce } from '../knowledge/transaction.ts';
import { canonicalProjectPath } from '../paths.ts';
import { describeWatchManifests } from '../sync/journal.ts';
import { captureWatchManifests, watchSources } from '../sync/reconcile.ts';
import { compactHit, type sourceLocation } from '../query/answer.ts';
import { queryLocalKnowledge } from '../query/index.ts';
import { pageQuestions, queryQuestions, type KnowledgePin, type TaskBudget } from './task-query.ts';
import { evidenceCapabilityRequired, evidenceMode } from './evidence-mode.ts';
import { ruleSnapshotDigest, snapshotRuleFiles, verifyRules, type VerificationPlan } from './task-rule-verification.ts';
import { assessAdoption, validAnswerEvidence, type AnswerEvidence } from './task-adoption.ts';
import { area, requestPath, isText, windowsDevice, fail, TaskError, requireTask, readJson, knowledgePin, scopeRequest,
  needsEvidenceReview, type Scope } from './task-context.ts';

export { readAuthorizedTaskContext } from './task-context.ts';

const git = promisify(execFile);
type Status = 'completed' | 'needs_agent' | 'needs_user' | 'blocked';
type Todo = { code: string; message: string };
type Next = { action: 'locate' | 'context' | 'finish' | 'recover' | 'decision'; args: string[] };
type FilePins = Record<string, string | null>;
type Report = { status: Status; pending: Todo[]; next: Next | null; user_summary?: string };
type Source = ReturnType<typeof sourceLocation>;
type Basis = Source & { roots?: Source[] };
type SourceReview = Source & { code: string; current_sha256?: string };

const next = (action: Next['action'], ...args: string[]): Next => ({ action, args });
const seal = (body: unknown) => digest(JSON.parse(JSON.stringify(body)));

async function filePin(root: string, location: string): Promise<string | null> {
  const file = await canonicalProjectPath(root, location);
  try {
    requireTask((await lstat(file)).isFile(), 'TASK_PATH_INVALID', '任务范围须定位到文件：' + location);
    return createHash('sha256').update(await readFile(file)).digest('hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function pinFiles(root: string, paths: string[]): Promise<FilePins> {
  return Object.fromEntries(await Promise.all(paths.map(async path => [path, await filePin(root, path)])));
}

const gitUnavailable = { code: 'TASK_GIT_HEAD_UNAVAILABLE', message: '当前环境无法启动 Git 来固定版本。可核对只读依据，恢复 Git 后再准备写任务或提交收尾。' };
const installationPending = { code: 'INSTALL_RECOVERY_REQUIRED', message: '项目接入的中断现场需要核实。已有依据仍可查看，接入状态核实后可继续写任务。' };

async function head(root: string, allowUnpinned: boolean) {
  try { return (await git('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root })).stdout.trim(); }
  catch (error) {
    const code = (error as { code: string | number }).code;
    if ([128, 'ENOENT'].includes(code)) return null;
    if (code === 'EPERM' || code === 'EACCES') {
      if (allowUnpinned) return undefined;
      throw new TaskError(gitUnavailable.code, gitUnavailable.message);
    }
    throw error;
  }
}

async function branch(root: string) {
  try { return (await git('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd: root })).stdout.trim(); }
  catch (error) {
    if ((error as { code: string | number }).code === 1) return null;
    throw error;
  }
}

async function prepare(root: string, allowUnpinned = false) {
  const [worktree_id, commit, configuration, platforms, knowledge, journal] = await Promise.all([
    worktreePin(root), head(root, allowUnpinned), filePin(root, 'product-docs.config.json'), registeredPlatforms(root),
    knowledgePin(root), filePin(root, '.product-docs/install-journal.json'),
    documentationDirectory(root), sourceSettings(root),
  ]);
  return {
    worktree_id, git_head: commit ?? null, ...(commit === undefined ? { git_head_status: 'unavailable' as const } : {}),
    git_ref: commit ? await branch(root) : null, configuration, platforms, knowledge,
    capabilities: {
      project_assets: journal ? 'recovery_required' : platforms.length ? 'registered' : 'unregistered',
      knowledge: knowledge ? 'available' : 'unavailable', reconciliation: 'on_demand',
    },
  };
}

async function queryContext(root: string, scope: Scope, pin: KnowledgePin) {
  if (scope.questions) {
    const { questions, changes, index, source_check } = await queryQuestions(root, scope.questions, pin, undefined, scope.host);
    const evidence = questions.flatMap(question => question.evidence);
    return { ...await pinEvidence(root, evidence, changes), questions, index, source_check, evidence,
      ambiguity: questions.some(question => question.status === 'ambiguous') };
  }
  if (!pin) return { evidence: [], source_review: [], evidenceFiles: {}, ambiguity: false,
    index: { status: 'unavailable' }, questions: undefined, source_check: undefined };
  const result = await queryLocalKnowledge(root, { text: scope.goal, locate: true, purpose: scope.purpose });
  requireTask('ambiguous' in result && 'digest' in result && result.digest === pin.digest && 'results' in result,
    'TASK_QUERY_CHANGED', '查询期间知识修订不可用或已变化，请重试');
  const evidence = result.results.slice(0, 12).map(compactHit);
  return { ...await pinEvidence(root, evidence, result.reconciliation?.changes), evidence, ambiguity: result.ambiguous,
    index: result.index, questions: undefined, source_check: result.source_check };
}

async function pinEvidence(root: string, evidence: object[], changes: SourceReview[] = []) {
  const sources = evidence.flatMap(hit => {
    const { sources, basis, conflicting_claims } = hit as {
      sources?: Source[]; basis?: Basis[]; conflicting_claims?: { basis: Basis[] }[];
    };
    return [...sources ?? [], ...[...basis ?? [], ...(conflicting_claims ?? []).flatMap(item => item.basis)]
      .flatMap(item => [item, ...item.roots ?? []])];
  });
  const sourceIds = new Set(sources.map(item => item.id));
  const source_review = [...new Map(changes.filter(item => sourceIds.has(item.id)).map(item => [item.id, item])).values()];
  const reviews = new Map(source_review.map(item => [item.id, item]));
  const evidenceFiles = await pinFiles(root, [...new Set(sources.map(item => item.path))]);
  requireTask(sources.every(item => {
    const review = reviews.get(item.id);
    return evidenceFiles[item.path] === (review?.code === 'EVIDENCE_UNAVAILABLE' ? null : review?.current_sha256 ?? item.sha256);
  }), 'TASK_QUERY_CHANGED', '查询期间相关来源已变化，请重试');
  return { source_review, evidenceFiles };
}

async function makeContext(root: string, id: string, goal: string) {
  const { scope, summary } = scopeRequest(id, goal, await readJson(root, requestPath(id) + '.json'));
  const mode = evidenceMode();
  requireTask(mode && (mode !== 'strict' || scope.questions), evidenceCapabilityRequired.code, evidenceCapabilityRequired.message);
  const allowUnpinned = scope.mode === 'read';
  const project = await prepare(root, allowUnpinned);
  const files = await pinFiles(root, scope.paths);
  const plan = scope.rule_verification;
  requireTask(!plan || project.git_head, 'TASK_RULE_BASELINE_REQUIRED', '规则核验需要固定 Git 提交及当前工作树文件');
  if (plan) requireTask(!(await git('git', ['rev-parse', '--show-prefix'], { cwd: root })).stdout.trim(),
    'TASK_RULE_BASELINE_REQUIRED', '请在 Git 工作树根目录准备规则核验');
  const rule_baseline = plan ? await snapshotRuleFiles(root, plan, pinFiles) : undefined;
  const { evidence, source_review, evidenceFiles, ambiguity, index, source_check, questions } = await queryContext(root, scope, project.knowledge);
  requireTask(!questions?.every(question => question.code === evidenceCapabilityRequired.code),
    evidenceCapabilityRequired.code, evidenceCapabilityRequired.message);
  requireTask(digest(await prepare(root, allowUnpinned)) === digest(project) && digest(await pinFiles(root, scope.paths)) === digest(files),
    'TASK_INPUT_CHANGED', '准备期间项目输入已变化，请重试');
  requireTask(!plan || rule_baseline && ruleSnapshotDigest(rule_baseline) === ruleSnapshotDigest(await snapshotRuleFiles(root, plan, pinFiles)),
    'TASK_INPUT_CHANGED', '准备期间规则基线已变化，请重试');
  const pending: Todo[] = [];
  if (questions?.some(question => question.code === evidenceCapabilityRequired.code)) {
    pending.push({ code: evidenceCapabilityRequired.code, message: evidenceCapabilityRequired.message });
  }
  if (questions && (mode === 'observe' || mode === 'rollback')) {
    pending.push({ code: 'TASK_EVIDENCE_REVIEW', message: '当前模式须由人工独立复核关键依据。' });
  }
  if (!evidence.length && !questions?.every(question => question.confidence?.level === 'A' &&
      question.confidence.dimensions.verification === 'not_applicable')) {
    pending.push({ code: 'EVIDENCE_REQUIRED', message: '请核对原始依据，补齐当前目标的知识缺口' });
  }
  else if (questions?.some(question => question.status === 'gap')) pending.push({ code: 'EVIDENCE_REQUIRED', message: '请补查缺少可用依据的子问题' });
  if (questions?.some(({ coverage }) => coverage && (coverage.code || coverage.not_built !== 0 || coverage.not_fetched !== 0))) {
    pending.push({ code: 'CHECKS_INCOMPLETE', message: '请核对分题的独立检查清单及依据缺口' });
  }
  if (source_review.length) pending.push({ code: 'RECONCILE_REQUIRED', message: '相关来源已变化，请核对待复核依据' });
  else if (source_check?.status === 'review_required' || source_check?.status === 'degraded' || source_check?.status === 'unknown') {
    pending.push({ code: 'RECONCILE_REQUIRED', message: '存在尚未确认的来源变化或监听缺口，请补查后再使用知识' });
  }
  const suspended = questions?.find(question => question.confidence?.assessment.status === 'suspended');
  const confidenceGap = suspended ?? questions?.find(question => needsEvidenceReview(question.confidence));
  if (confidenceGap || ambiguity || evidence.some(hit => 'conflict' in hit && hit.conflict || 'freshness' in hit && hit.freshness !== 'effective')) {
    const message = confidenceGap?.confidence?.next_action ?? '请核对适用范围、时效或冲突说法';
    if (suspended) pending.unshift({ code: 'TASK_EVALUATION_SUSPENDED', message });
    else pending.push({ code: 'TASK_EVIDENCE_REVIEW', message });
  }
  const investigate = pending.length > 0;
  const unresolved = confidenceGap ?? questions?.find(question => question.status !== 'hit');
  const followup = scope.questions?.find(question => question.id === unresolved?.id);
  if (project.git_head_status === 'unavailable') pending.push(gitUnavailable);
  if (scope.mode === 'change') pending.push({ code: 'TASK_RESULT_REQUIRED', message: '请提交本任务经核验的结果' });
  const report: Report = {
    status: pending.length ? 'needs_agent' : 'completed', pending,
    next: investigate ? next('locate', followup?.lookup ?? followup?.text ?? scope.goal)
      : scope.mode === 'change' ? next('finish', id) : null,
    ...(summary ? { user_summary: summary } : {}),
  };
  return {
    ...report, task_id: id, scope, project, inputs: { knowledge: project.knowledge, files, evidence_files: evidenceFiles,
      ...(rule_baseline ? { rule_baseline } : {}) },
    evidence, source_review, index, ...(source_check ? { source_check } : {}), ...(questions ? { questions } : {}), checkpoint: 0,
  };
}

type Context = Awaited<ReturnType<typeof makeContext>>;
async function currentQuestionDecision(root: string, context: Pick<Context, 'scope' | 'questions'>, requireAssessment = false) {
  const declared = context.scope.questions;
  const checked = new Set(declared?.filter(question => question.checks).map(question => question.id));
  const mode = evidenceMode();
  requireTask(mode && (mode !== 'strict' || context.scope.questions), evidenceCapabilityRequired.code, evidenceCapabilityRequired.message);
  if (!declared || mode === 'compatible' && !checked.size) return;
  const pin = await knowledgePin(root);
  const { questions } = await queryQuestions(root, declared, pin, undefined, context.scope.host);
  if (questions.some(question => question.code === evidenceCapabilityRequired.code)) {
    return { questions, pending: { code: evidenceCapabilityRequired.code, message: evidenceCapabilityRequired.message } };
  }
  if (mode === 'observe' || mode === 'rollback') {
    return { questions, pending: { code: 'TASK_EVIDENCE_REVIEW', message: '当前模式须由人工独立复核关键依据。' } };
  }
  const suspended = questions.find(question => question.confidence?.assessment.status === 'suspended');
  const previous = new Map(context.questions?.map(question => [question.id, question.confidence]));
  const previouslyChecked = new Set(context.questions?.filter(question => question.adoption_checks).map(question => question.id));
  for (const question of questions) {
    if (!question.adoption_checks && previouslyChecked.has(question.id)) {
      question.adoption_checks = { verify_answer: false, items: [], missing: [] };
    }
  }
  const unavailable = questions.find(question => (previous.get(question.id)?.may_rely_on_scope || requireAssessment && checked.has(question.id)) &&
    question.confidence?.assessment.status !== 'validated');
  const blocking = suspended ?? unavailable;
  const pending = blocking && { code: suspended ? 'TASK_EVALUATION_SUSPENDED' : 'TASK_EVALUATION_REVIEW',
    message: blocking.confidence?.next_action ?? '请重新查询并独立核对本次操作的关键原件。' };
  return { questions, pending };
}

function evaluationPins(questions: Context['questions']) {
  return Object.fromEntries((questions ?? []).flatMap(({ id, confidence }) =>
    confidence?.assessment.status === 'validated' && confidence.assessment.report ? [[id, confidence.assessment.report]] as const : []));
}

function evaluationPinsChanged(recorded: unknown, current: Context['questions']) {
  if (!object(recorded)) return false;
  const active = evaluationPins(current);
  return Object.entries(recorded).some(([id, pin]) => digest(pin) !== digest(active[id] ?? null));
}

export async function checkReceiptAssessment(root: string, id: string, { goal, ...submitted }: Record<string, unknown>,
  pins?: unknown, receiptQuestions?: unknown, receiptAdoption?: unknown) {
  requireTask(isText(goal, 512), 'TASK_GOAL_INVALID', '请核对收据固定的任务目标');
  const { scope } = scopeRequest(id, goal, submitted);
  const decision = await currentQuestionDecision(root, { scope, questions: undefined }, true);
  const previous = pins ?? (Array.isArray(receiptQuestions) && Object.fromEntries(receiptQuestions.flatMap(question =>
    object(question) && isText(question.id, 128) && object(question.confidence) &&
    object(question.confidence.assessment) && question.confidence.assessment.status === 'validated' && object(question.confidence.assessment.report)
      ? [[question.id, question.confidence.assessment.report]] : [])));
  const supplied = Array.isArray(receiptAdoption) ? receiptAdoption.map(entry =>
    object(entry) ? { question: entry.question, rules: entry.evidence } : null) : [];
  const adoption = assessAdoption(decision?.questions, validAnswerEvidence(supplied) ? supplied : []);
  return decision?.pending?.code ?? (evaluationPinsChanged(previous, decision?.questions) ? 'TASK_EVALUATION_VERSION_CHANGED'
    : adoption.some(item => item.status === 'review_required') ? 'TASK_ADOPTION_REVIEW' : undefined);
}
type Check = { path: string; expected: string; actual: string };
type Submission = { checkpoint: number; status: Status; summary: string; files: FilePins; checks: Check[]; answer_evidence?: AnswerEvidence };
type Change = { path: string; before: string | null; after: string | null };
type FinishReport = Report & {
  checkpoint: number; changes: Change[]; checks: Check[]; separate_pending: string[];
  rule_verification?: Awaited<ReturnType<typeof verifyRules>>;
  evaluation_pins?: ReturnType<typeof evaluationPins>;
  adoption?: ReturnType<typeof assessAdoption>;
};
type Entry = { attempt: string; request_digest: string; context_digest: string; report: FinishReport };

function adoptionPending(adoption: ReturnType<typeof assessAdoption>): Todo[] {
  return adoption.flatMap(item => item.gaps.map(gap => ({ code: gap.code, message: item.question + '：' + gap.message })));
}

function refreshCompletedAdoption<T extends { status: string; adoption?: FinishReport['adoption'] }>(report: T, goal: string,
  questions?: Context['questions']) {
  if (report.status !== 'completed' || !questions) return report;
  const submitted = report.adoption?.map(item => ({ question: item.question, rules: item.evidence }));
  const adoption = assessAdoption(questions, submitted);
  const pending = adoptionPending(adoption);
  return pending.length ? { ...report, status: 'blocked' as const, adoption, pending, next: next('context', goal) } : report;
}

async function readContext(root: string, id: string): Promise<Context | undefined> {
  const saved = await readJson(root, area(id) + '/context.json');
  if (saved === undefined) return;
  requireTask(object(saved) && object(saved.body) && object(saved.body.scope) && saved.digest === digest(saved.body)
    && saved.version === (saved.body.scope.rule_verification ? 2 : 1)
    && saved.body.task_id === id && object(saved.body.project) && saved.body.project.worktree_id === await worktreePin(root),
  'TASK_RECEIPT_INVALID', '任务收据损坏或不属于当前工作树');
  return saved.body as Context;
}

export async function taskReviewGaps(root: string, id: string) {
  requireTask(validSubmissionId(id) && !windowsDevice.test(id), 'TASK_ID_INVALID', '任务编号无效');
  const context = await readContext(root, id);
  requireTask(context?.scope.questions, 'REVIEW_TASK_NOT_FOUND', '请先用 context 登记分题任务');
  const { mode, paths, supplement_authorization } = context.scope;
  const input = async () => {
    const raw = await readJson(root, requestPath(id) + '.json');
    requireTask(raw !== undefined || !supplement_authorization, 'REVIEW_TASK_INPUT_CHANGED', '原任务的候选授权无法复核');
    if (raw !== undefined) {
      const current = scopeRequest(id, context.scope.goal, raw);
      requireTask(seal(current.scope) === seal(context.scope), 'REVIEW_TASK_INPUT_CHANGED', '任务范围或授权已变化，请登记新任务');
    }
  };
  await input();
  const pin = async () => {
    const [project, manifests] = await Promise.all([prepare(root),
      watchSources(root).then(sources => captureWatchManifests(root, sources))]);
    return { worktree: project.worktree_id, head: project.git_head, branch: project.git_ref,
      configuration: project.configuration, knowledge: project.knowledge, sources: seal(describeWatchManifests(manifests)) };
  };
  const baseline = await pin();
  requireTask(baseline.head === context.project.git_head && baseline.branch === context.project.git_ref,
    'REVIEW_BASELINE_CHANGED', 'Git 版本或分支已变化，请登记新任务');
  const { questions, plans } = await queryQuestions(root, context.scope.questions, baseline.knowledge, undefined, context.scope.host);
  requireTask(seal(baseline) === seal(await pin()), 'REVIEW_BASELINE_CHANGED', '补查准备期间来源或知识已变化，请重试');
  await input();
  const gaps = new Map<string, { id: string; question_ids: string[]; check?: string; code: string }>();
  const permissions = { mode, paths: [...paths].sort(), supplement_authorization };
  for (const [index, { id: question_id, ...question }] of context.scope.questions.entries()) {
    const { status, code, confidence } = questions[index];
    const { plan, coverage, missing_checks } = plans[index];
    const reasons: { check?: string; code: string }[] = [...missing_checks ?? []];
    const questionGap = status === 'ambiguous' ? 'EVIDENCE_CONFLICT'
      : code === 'RECONCILE_REQUIRED' ? code : question.checks && coverage.code;
    if (questionGap) reasons.push({ code: questionGap });
    if (!reasons.length && (status === 'gap' || needsEvidenceReview(confidence))) {
      reasons.push({ code: code ?? confidence?.reason ?? 'EVIDENCE_REQUIRED' });
    }
    for (const reason of reasons) {
      // 独立检查项已固定业务范围，检索短词和题号变化不产生新缺口。
      const scope = reason.check ? { purpose: question.purpose, domain: question.domain, checks: question.checks }
        : { question, evidence: questions[index].evidence, confidence };
      const key = seal({ version: 1, baseline, permissions, scope, report: plan?.digest, reason });
      const existing = gaps.get(key);
      if (existing) existing.question_ids.push(question_id);
      else gaps.set(key, { id: key, question_ids: [question_id], ...reason });
    }
  }
  return { baseline: seal(baseline), versions: baseline, gaps: [...gaps.values()], authorization: supplement_authorization };
}

const checkpointsPath = (id: string) => area(id) + '/checkpoints';
const numberName = (number: number) => String(number).padStart(12, '0') + '.json';

/** 读取当前工作树已经固化的开发基线和正式收据，供后续维护追溯。 */
export async function readDevelopmentCloseout(root: string, id: string) {
  if (!validSubmissionId(id) || windowsDevice.test(id)) return;
  const context = await readContext(root, id);
  if (context?.scope.mode !== 'change') return;
  const completed = (await checkpoints(root, context)).at(-1);
  const receipt = completed?.report.status === 'completed' ? {
    attempt: completed.attempt, checkpoint: completed.report.checkpoint, digest: seal(completed),
    changes: completed.report.changes, checks: completed.report.checks,
    rule_checks: completed.report.rule_verification?.rules.flatMap(rule => {
      const plan = context.scope.rule_verification?.rules.find(candidate => candidate.id === rule.id);
      return plan ? rule.tests.flatMap(test => test.actual === 'pass' && test.test_sha256
        ? [{ rule_id: rule.id, paths: plan.paths, path: test.path, name: test.name, sha256: test.test_sha256 }] : []) : [];
    }) ?? [],
  } : undefined;
  const ruleFiles = Object.fromEntries(context.scope.rule_verification?.rules.flatMap(rule =>
    [...rule.paths, ...rule.tests.map(test => test.path)].map(path => [path, context.inputs.rule_baseline?.files[path] ?? null])) ?? []);
  return { context_digest: seal(context), files: { ...context.inputs.files, ...ruleFiles }, receipt,
    git_head: context.project.git_head, git_ref: context.project.git_ref ?? null };
}

async function checkpoints(root: string, context: Context): Promise<Entry[]> {
  const directory = checkpointsPath(context.task_id);
  const path = await canonicalProjectPath(root, directory);
  let names;
  try { names = (await readdir(path)).filter(name => /^\d{12}\.json$/.test(name)).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const entries = [];
  const mark = seal(context);
  for (const [index, name] of names.entries()) {
    const saved = await readJson(root, directory + '/' + name);
    requireTask(name === numberName(index + 1) && object(saved) && saved.version === 1 && object(saved.body)
      && saved.digest === digest(saved.body) && saved.body.context_digest === mark && validSubmissionId(saved.body.attempt)
      && object(saved.body.report) && saved.body.report.checkpoint === index + 1,
    'TASK_RECEIPT_INVALID', '收尾检查点缺失、损坏或不属于当前任务');
    entries.push(saved.body as Entry);
  }
  return entries;
}

function parseSubmission(raw: unknown, context: Context): Submission {
  requireTask(object(raw) && Object.keys(raw).every(key => ['checkpoint', 'status', 'summary', 'files', 'checks', 'answer_evidence'].includes(key)),
    'TASK_RESULT_INVALID', '收尾请求须包含当前检查点、本次状态和结果摘要');
  const { checkpoint, status, summary, files = {}, checks = [], answer_evidence } = raw;
  requireTask(typeof checkpoint === 'number' && Number.isSafeInteger(checkpoint) && checkpoint >= 0 &&
    (status === 'completed' || status === 'needs_agent' || status === 'needs_user' || status === 'blocked') && isText(summary, 1000)
    && object(files) && Object.entries(files).every(([path, sha]) => Object.hasOwn(context.inputs.files, path)
      && (sha === null || typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha)))
    && Array.isArray(checks) && checks.length <= 32 && checks.every(check => object(check)
      && Object.keys(check).every(key => ['path', 'expected', 'actual'].includes(key))
      && typeof check.path === 'string' && typeof files[check.path] === 'string'
      && isText(check.expected, 1000) && isText(check.actual, 1000)),
  'TASK_RESULT_INVALID', '收尾结果、核验记录或文件范围无效');
  requireTask(answer_evidence === undefined || validAnswerEvidence(answer_evidence) &&
    answer_evidence.every(item => context.scope.questions?.some(question => question.id === item.question && question.verify_answer)),
  'TASK_ANSWER_EVIDENCE_INVALID', '答复核验须按已登记的问题编号提交规则和原件编号');
  return { checkpoint, status, summary, files: files as FilePins, checks, answer_evidence };
}

async function observedInputs(root: string, context: Context) {
  const [current, files] = await Promise.all([
    prepare(root), pinFiles(root, [...new Set([...context.scope.paths, ...Object.keys(context.inputs.evidence_files)])]),
  ]);
  const { project } = context;
  const moved = current.git_head !== project.git_head || current.git_ref !== (project.git_ref ?? null) ||
    current.configuration !== project.configuration ||
    digest(current.knowledge) !== digest(project.knowledge);
  return { moved, files, recover: current.capabilities.project_assets === 'recovery_required' };
}

function independentChanges(context: Context, observed: FilePins, attributed: FilePins) {
  const baseline = { ...context.inputs.evidence_files, ...context.inputs.files };
  return Object.keys(baseline).filter(path => (Object.hasOwn(attributed, path) ? attributed[path] : baseline[path]) !== observed[path]);
}

async function currentReport(root: string, context: Context, latest?: FinishReport) {
  const observed = await observedInputs(root, context);
  const verification = latest?.rule_verification;
  const plan = context.scope.rule_verification;
  const attributed = Object.fromEntries((latest?.changes ?? []).map(change => [change.path, change.after]));
  const independent = independentChanges(context, observed.files, attributed);
  if (verification && plan && (observed.moved || observed.recover || independent.length || verification.node_version !== process.version ||
    verification.snapshot_digest !== ruleSnapshotDigest(await snapshotRuleFiles(root, plan, pinFiles, context.inputs.rule_baseline)))) {
    return { ...context, ...latest, status: 'blocked' as const, rule_verification: { ...verification, receipt_state: 'stale' as const },
      pending: [{ code: 'TASK_RULE_EVIDENCE_STALE', message: '被测代码或固定输入已变化，请重新固定范围并运行核验' }, ...latest.pending],
      next: observed.recover ? next('recover') : next('context', context.scope.goal) };
  }
  if (!observed.moved && !observed.recover && !independent.length) return { ...context, ...latest };
  const status = observed.recover || observed.moved ? 'blocked' : 'needs_agent';
  const code = observed.recover ? 'INSTALL_RECOVERY_REQUIRED' : observed.moved ? 'TASK_INPUT_CHANGED' : 'TASK_UNATTRIBUTED_CHANGES';
  const message = observed.recover ? installationPending.message
    : '任务输入或相关文件已变化，请保留原收据，用新任务编号重新固定范围';
  return { ...context, ...latest, status, separate_pending: independent, pending: [
    { code, message },
    ...(latest?.pending ?? context.pending).filter(item => item.code !== code),
  ], next: observed.recover ? next('recover') : next('context', context.scope.goal) };
}

async function evaluate(root: string, context: Context, request: Submission, adoption: ReturnType<typeof assessAdoption>): Promise<FinishReport> {
  const observed = await observedInputs(root, context);
  const pending: Todo[] = [];
  const changes: Change[] = [];
  const verified: FilePins = Object.create(null);
  const plan = context.scope.rule_verification;
  const baseline = context.inputs.rule_baseline;
  let rule_verification: FinishReport['rule_verification'];
  for (const [path, after] of Object.entries(request.files)) {
    const before = context.inputs.files[path];
    if (observed.files[path] !== after || before === after) {
      pending.push({ code: 'TASK_RESULT_NOT_VERIFIED', message: '文件内容与任务提交不符或没有本次变化：' + path });
    } else {
      verified[path] = after;
      changes.push({ path, before, after });
    }
  }
  if (plan && baseline && !observed.recover && !observed.moved) {
    const snapshot = await snapshotRuleFiles(root, plan, pinFiles, baseline);
    rule_verification = await verifyRules(root, plan, baseline, snapshot);
    for (const change of rule_verification.changes) {
      verified[change.path] = change.after;
      if (!changes.some(item => item.path === change.path)) changes.push(change);
    }
    if (rule_verification.unmapped_paths.length) {
      pending.push({ code: 'TASK_RULE_IMPACT_UNMAPPED', message: '存在无法归入规则清单的实际改动，请保留原收据并补查影响' });
    }
    if (rule_verification.unexpected_test_failures.length) {
      pending.push({ code: 'TASK_RULE_TEST_RUN_FAILED', message: '有测试文件运行失败，需核对未归入规则的失败或执行环境' });
    }
    if (rule_verification.rules.some(rule => rule.outcome !== 'preserved' && rule.outcome !== 'approved_change')) {
      pending.push({ code: 'TASK_RULE_VERIFICATION_REQUIRED', message: '请逐项处理规则回归、冲突或证据缺口' });
    }
  }
  const separate_pending = independentChanges(context, observed.files, verified);
  const checks = request.checks.filter(check => Object.hasOwn(verified, check.path));
  let status = request.status;
  let action: Next | null = next('finish', context.task_id);
  if (observed.recover || observed.moved) {
    status = 'blocked';
    pending.unshift({ code: observed.recover ? 'INSTALL_RECOVERY_REQUIRED' : 'TASK_INPUT_CHANGED',
      message: '项目状态已变化，须核对固定输入并从原检查点接续' });
    action = observed.recover ? next('recover') : next('context', context.scope.goal);
  } else {
    if (status === 'completed') pending.push(...adoptionPending(adoption));
    if (separate_pending.length) pending.push({ code: 'TASK_UNATTRIBUTED_CHANGES', message: '存在未归属本任务的相关变化，需单独核对' });
    if (status === 'completed' && ((!plan && !checks.length) || checks.some(check => check.actual !== check.expected))) {
      pending.push({ code: 'TASK_VERIFICATION_REQUIRED', message: '须提交可核对的文件摘要、预期和实际结果' });
    }
    if (status === 'completed' && pending.length) status = 'needs_agent';
    if (status === 'completed') action = null;
    else if (status === 'needs_user') action = next('decision');
    if (status !== 'completed') pending.push({ code: 'TASK_' + status.toUpperCase(), message: request.summary });
  }
  return { status, checkpoint: request.checkpoint + 1, changes, checks, separate_pending, pending, next: action,
    user_summary: request.summary, ...(rule_verification ? { rule_verification } : {}),
    ...(adoption.length ? { adoption } : {}) };
}

async function finish(root: string, context: Context, attempt: string, decision?: Awaited<ReturnType<typeof currentQuestionDecision>>) {
  requireTask(validSubmissionId(attempt), 'TASK_ATTEMPT_INVALID', '无效的收尾提交编号');
  const id = context.task_id;
  const inputPath = requestPath(id) + '.' + attempt + '.json';
  const raw = await readJson(root, inputPath);
  const context_digest = seal(context);
  for (let pass = 0; pass < 2; pass++) {
    const entries = await checkpoints(root, context);
    const existing = entries.find(item => item.attempt === attempt);
    const previous = existing ?? entries.at(-1);
    if (existing) {
      requireTask(raw === undefined || digest(raw) === existing.request_digest,
        'TASK_ATTEMPT_CONFLICT', '同一提交编号已有不同的输入，请使用新编号');
    }
    requireTask(!evaluationPinsChanged(previous?.report.evaluation_pins ?? evaluationPins(context.questions), decision?.questions),
      'TASK_EVALUATION_VERSION_CHANGED', '评测报告已替换，请重新核对当前范围并登记新任务');
    if (existing) {
      const current = context.scope.rule_verification ? await currentReport(root, context, existing.report) : { ...context, ...existing.report };
      return refreshCompletedAdoption(current, context.scope.goal, decision?.questions);
    }
    requireTask(context.scope.mode === 'change', 'TASK_READ_ONLY', '只读任务可直接结束');
    requireTask(raw !== undefined, 'TASK_RESULT_REQUIRED', '缺少任务收尾输入：' + inputPath);
    requireTask(entries.at(-1)?.report.status !== 'completed', 'TASK_ALREADY_COMPLETED', '任务已完成，请读取原收据');
    const request = parseSubmission(raw, context);
    requireTask(request.checkpoint === entries.length, 'TASK_CHECKPOINT_CONFLICT', '检查点已更新，请读回当前任务后接续');
    const adoption = assessAdoption(decision?.questions, request.answer_evidence);
    const report = await evaluate(root, context, request, adoption);
    if (decision) report.evaluation_pins = evaluationPins(decision.questions);
    const body: Entry = { attempt, request_digest: digest(raw), context_digest, report };
    if (await writeJsonOnce(root, checkpointsPath(id) + '/' + numberName(report.checkpoint),
      { version: 1, digest: seal(body), body }, report.rule_verification || decision ? async () => {
        if (report.rule_verification) {
          const current = await currentReport(root, context, report);
          requireTask(current.rule_verification?.receipt_state === 'current' && current.status === report.status,
            'TASK_RULE_EVIDENCE_STALE', '核验期间工作树已变化，恢复稳定后使用原检查点重试');
        }
        if (decision) {
          const current = await currentQuestionDecision(root, context);
          requireTask(!current?.pending && seal(evaluationPins(current?.questions)) === seal(report.evaluation_pins),
            current?.pending?.code ?? 'TASK_EVALUATION_VERSION_CHANGED', '核验期间评测状态已变化，请从当前范围重新核对');
          requireTask(seal(assessAdoption(current?.questions, request.answer_evidence)) === seal(adoption),
            'TASK_ADOPTION_REVIEW', '核验期间必要规则或答复引用已变化，请重新核对。');
        }
      } : undefined)) return { ...context, ...report };
  }
  return fail('TASK_CHECKPOINT_CONFLICT', '收尾期间检查点已更新，请读回当前任务后接续');
}

export async function orchestrateTask(root: string, command: 'prepare' | 'context' | 'finish', args: string[],
  requestedId?: string, attempt?: string, budget?: TaskBudget, preview = false) {
  let recovery: Awaited<ReturnType<typeof recoverInterruptedInstallation>>;
  const report = <T extends object>(value: T) => ({ ...value, ...(recovery && {
    installation_recovery: { attempts: 1, reason: 'interrupted_installation', status: recovery },
  }) });
  try {
    if (command === 'prepare' && args.length === 0 && requestedId === undefined) {
      recovery = await recoverInterruptedInstallation(root);
      const project = await prepare(root);
      const pending = project.capabilities.project_assets === 'recovery_required';
      return report({ status: pending ? 'blocked' : 'completed', project, task_id: null, scope: null, evidence: [],
        pending: pending ? [installationPending] : [], next: pending ? next('recover') : null });
    }
    const [goal, ...terms] = args;
    requireTask((args.length <= 1 || preview && !requestedId && terms.length <= 32) &&
      (command === 'context' || command === 'prepare' && !args.length || command === 'finish' && args.length),
      'TASK_ARGUMENT_INVALID', '请按帮助提供任务目标或编号');
    const id = (command === 'finish' ? args[0] : requestedId) ?? randomUUID();
    requireTask(validSubmissionId(id) && !windowsDevice.test(id), 'TASK_ID_INVALID', '任务编号须为非保留的小写字母、数字或连字符组合');
    if (budget || preview) {
      requireTask(command === 'context' && (requestedId || preview) && goal,
        'TASK_ARGUMENT_INVALID', '分题续查须使用同一目标和分题短词或任务编号');
      const inline = terms.map((text, index) => ({ id: `q${index + 1}`, text, purpose: 'development' }));
      const raw = requestedId ? await readJson(root, requestPath(id) + '.json') : inline.length ? { questions: inline } : undefined;
      const { scope } = scopeRequest(id, goal, raw);
      requireTask(scope.mode === 'read' && (scope.questions || preview && !requestedId), 'TASK_QUESTIONS_INVALID', '请提供只读分题任务');
      const questions = scope.questions ?? [{ id: 'q1', text: scope.goal, purpose: scope.purpose }];
      const checkout = preview ? { gitHead: await head(root, true) ?? null } : undefined;
      const pin = await knowledgePin(root);
      const result = await pageQuestions(root, requestedId ?? 'read-only', scope.goal, questions, pin,
        budget ?? { maxTokens: 3000 }, undefined, scope.host, checkout);
      requireTask(digest(await knowledgePin(root)) === digest(pin) && (!checkout || (await head(root, true) ?? null) === checkout.gitHead),
        'TASK_QUERY_CHANGED', '查询期间知识修订或 Git 提交已变化，请重试');
      return result;
    }
    let context = await readContext(root, id);
    const resumed = Boolean(context);
    requireTask(context || command === 'context' && args.length, 'TASK_NOT_FOUND', '当前工作树没有此任务收据');
    recovery = await recoverInterruptedInstallation(root);
    if (!context && command === 'context' && args.length) {
      const body = await makeContext(root, id, args[0]);
      if (body.project.git_head_status === 'unavailable') {
        const unpinned = { ...body, task_id: null, checkpoint: null };
        return report(body.project.capabilities.project_assets === 'recovery_required'
          ? { ...unpinned, status: 'blocked', pending: [installationPending, ...body.pending], next: next('recover') }
          : unpinned);
      }
      context = await writeJsonOnce(root, area(id) + '/context.json',
        { version: body.scope.rule_verification ? 2 : 1, digest: seal(body), body })
        ? body : await readContext(root, id);
    }
    requireTask(context, 'TASK_NOT_FOUND', '当前工作树没有此任务收据');
    requireTask(command !== 'context' || !args.length || context.scope.goal === args[0].trim(),
      'TASK_ID_CONFLICT', '该编号已有不同的任务目标');
    if (command === 'context' && args.length) {
      const raw = await readJson(root, requestPath(id) + '.json');
      if (raw !== undefined) {
        const submitted = scopeRequest(id, args[0], raw);
        requireTask(digest(submitted.scope) === digest(context.scope) && submitted.summary === context.user_summary,
          'TASK_ID_CONFLICT', '该编号已有不同的任务范围或摘要');
      }
    }
    const decision = resumed && await currentQuestionDecision(root, context);
    if (decision && decision.pending && recovery !== 'deferred') {
      const latest = (await checkpoints(root, context)).at(-1)?.report;
      const current = context.scope.rule_verification ? await currentReport(root, context, latest) : { ...context, ...latest };
      const pending = decision.pending;
      const manualReview = command === 'context' && pending.code === 'TASK_EVIDENCE_REVIEW';
      return report({ ...current, questions: decision.questions, status: manualReview ? 'needs_agent' : 'blocked',
        pending: [pending, ...current.pending.filter(item => item.code !== pending.code)],
        next: next('context', context.scope.goal) });
    }
    const refresh = <T extends object>(value: T) => decision ? { ...value, questions: decision.questions } : value;
    if (attempt !== undefined && recovery !== 'deferred') return report(refresh(await finish(root, context, attempt, decision || undefined)));
    const entries = await checkpoints(root, context);
    const latest = entries.at(-1)?.report;
    if (recovery === 'deferred') {
      return report(refresh({ ...context, ...latest, status: 'blocked',
        pending: [installationPending, ...(latest?.pending ?? context.pending).filter(item => item.code !== installationPending.code)],
        next: next('recover') }));
    }
    if (decision && (context.scope.mode === 'change' || latest?.status === 'completed')) {
      requireTask(!evaluationPinsChanged(latest?.evaluation_pins ?? evaluationPins(context.questions), decision.questions),
        'TASK_EVALUATION_VERSION_CHANGED', '评测报告已替换，请重新核对当前范围并登记新任务');
    }
    const current = await currentReport(root, context, latest);
    if (decision && !latest && current.status === 'needs_agent' &&
      decision.questions.every(question => question.status === 'hit' && !needsEvidenceReview(question.confidence))) {
      const pending = current.pending.filter(item => item.code !== 'TASK_EVIDENCE_REVIEW' && item.code !== 'TASK_EVALUATION_SUSPENDED');
      if (pending.length !== current.pending.length && pending.every(item => item.code === 'TASK_RESULT_REQUIRED')) {
        return report(refresh({ ...current, pending, status: pending.length ? 'needs_agent' : 'completed',
          next: pending.length ? next('finish', id) : null }));
      }
    }
    return report(refresh(refreshCompletedAdoption(current, context.scope.goal, decision ? decision.questions : undefined)));
  } catch (error) {
    if (error instanceof TaskError) return fail(error.code, error.message);
    return fail('TASK_ENVIRONMENT_BLOCKED', (error as Error).message);
  }
}
