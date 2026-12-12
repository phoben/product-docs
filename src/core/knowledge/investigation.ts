import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { digest, object } from '../../schema/knowledge.ts';
import { readInventory } from '../inventory.ts';
import { canonicalProjectPath } from '../paths.ts';
import { inspectRun, type RunRecord } from '../runs.ts';
import { queryRevisions } from './store.ts';
import { pinReview, reviewCandidate, reviewInput, reviewScope, type ReviewBook, type ReviewedRecord, type ReviewInput, type ReviewScope } from './investigation-review.ts';
import { checkKnowledgeQuality, loadQualityVersion } from './quality.ts';
import { readOptional, validSubmissionId, worktreePin, writeJsonOnce } from './transaction.ts';

type Source = { source_id: string; path: string; locator: string };
type Candidate = { findings: unknown[]; digest: string; submitted_by: string; submitted_at: string; review?: ReviewInput };
type ReviewReport = Awaited<ReturnType<typeof reviewCandidate>>['report'];
type Release = { status: 'published'; scope: string; plan_id: string; inventory_digest: string; questions_digest: string;
  candidate_digest: string; answer_digest: string; records: ReviewedRecord[]; sources: Record<string, string>;
  quality?: { receipt: string; check_set: { version: string; stage: string; digest: string } };
  metrics: Pick<ReviewReport, 'questions' | 'modeled' | 'verified'> };
type Scope = {
  id: string; title: string; requires: string[]; full: boolean; attempts: number;
  lease?: { hash: string; host: string; expires: number; priority: boolean };
  result?: { token_hash: string; candidate: Candidate };
  review?: ReviewScope;
  release?: Release;
  corrected_answers?: Record<string, unknown>[];
  question_todos?: ReviewReport['todos'];
};
type Plan = {
  version: 1; id: string; worktree: string; sequence: number; run_id: string;
  sources: Record<string, string>; knowledge: string | null;
  inventory: { scope: string; revision: number; digest: string; candidates_digest: string };
  max_items: number; lease_seconds: number; spent: number; paused: boolean; full_due: boolean;
  scopes: Scope[]; urgent: string[]; review?: ReviewBook;
};
type Input = (name: 'investigation', optional?: boolean, root?: string) => Promise<unknown>;

const directory = '.product-docs/investigation';
const filename = (sequence: number) => directory + '/' + String(sequence).padStart(16, '0') + '.json';
const resultInput = (hash: string) => '.product-docs/inputs/investigation-results/' + hash + '.json';
const isText = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const isPositive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function load(root: string): Promise<Plan | undefined> {
  let files: string[];
  try { files = await readdir(await canonicalProjectPath(root, directory)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const file = files.filter(file => /^\d{16}\.json$/.test(file)).sort().at(-1);
  if (!file) return;
  const raw = JSON.parse((await readOptional(root, directory + '/' + file))!);
  requireValue(object(raw.body) && raw.body.version === 1 && raw.body.worktree === await worktreePin(root) &&
    raw.body.sequence === Number(file.slice(0, -5)) && raw.digest === digest(raw.body), '调查检查点的工作树、版本或摘要无效');
  return raw.body as Plan;
}

// 检查点与候选一起写入，竞争同一修订时只有一方获胜，另一方读回后重新判断。
async function mutate(root: string, action: (plan: Plan | undefined) => Promise<{ plan?: Plan; reply: unknown }>) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const previous = await load(root);
    const sequence = (previous?.sequence ?? 0) + 1;
    const { plan, reply } = await action(previous);
    if (!plan) return reply;
    const body = { ...plan, sequence };
    if (await writeJsonOnce(root, filename(sequence), { body, digest: digest(body) })) return reply;
  }
  throw new Error('调查检查点正在并发更新，请稍后重试');
}

async function knowledgePin(root: string) {
  const revisions = await queryRevisions(root, false);
  if (revisions.failure) {
    requireValue(revisions.failure.diagnostics[0]?.code === 'KNOWLEDGE_NOT_FOUND', '当前知识修订不可读');
    return null;
  }
  return revisions.snapshots[0].digest;
}

async function inventoryPin(root: string, scope: string, runId: string) {
  const expected = await readInventory(root, 'expected', scope);
  const candidates = await readInventory(root, 'candidates', scope);
  requireValue(expected.candidates_digest === candidates.digest && candidates.run_id === runId,
    '盘点应有对象与最新线索或固定来源任务不一致');
  return { scope, revision: expected.revision, digest: expected.digest, candidates_digest: candidates.digest };
}

function checkSource(run: RunRecord) {
  requireValue(!run.source_drift?.length, '固定调查来源已变化或不可达，请核对后建立新计划');
  requireValue(run.content_status === 'available', '固定调查正文未能完整恢复，请修复来源缺口后接续');
}

async function recheck(root: string, plan: Plan) {
  requireValue(await knowledgePin(root) === plan.knowledge, '知识修订已变化，请核对后建立新调查计划');
  const inventory = await inventoryPin(root, plan.inventory.scope, plan.run_id);
  requireValue(inventory.digest === plan.inventory.digest, '独立盘点修订已变化，请核对后建立新调查计划');
  if (plan.review) {
    const questions = await readInventory(root, 'questions', plan.inventory.scope);
    requireValue(questions.digest === plan.review.digest, '能力问题集已变化，请核对后建立新调查计划');
  }
  const run = await inspectRun(root, plan.run_id);
  requireValue(digest(run.task.source_versions) === digest(plan.sources), '固定调查来源版本已变化');
  checkSource(run);
  return run;
}

function addScope(value: unknown, existing: Scope[], full: boolean): Scope {
  requireValue(object(value) && validSubmissionId(value.id) && isText(value.title), '调查范围须填写编号和标题');
  requireValue(!existing.some(scope => scope.id === value.id), '调查范围编号已存在');
  const requires: unknown = Object.hasOwn(value, 'requires') ? value.requires : [];
  requireValue(Array.isArray(requires) && new Set(requires).size === requires.length &&
    requires.every(id => existing.some(scope => scope.id === id)), '前置范围须事先登记且不能重复');
  return { id: value.id, title: value.title, requires, full, attempts: 0 };
}

function scopeById(plan: Plan, id: string) {
  const scope = plan.scopes.find(scope => scope.id === id);
  requireValue(scope, '当前计划未登记该调查范围');
  return scope;
}

function live(scope: Scope, now: number) { return scope.lease && scope.lease.expires > now ? scope.lease : undefined; }

function report(plan: Plan, now: number) {
  const full = plan.scopes.filter(scope => scope.full);
  return {
    plan_id: plan.id, run_id: plan.run_id, paused: plan.paused, sources: plan.sources, inventory: plan.inventory, knowledge_digest: plan.knowledge,
    full: { completed: full.filter(scope => scope.result).length, total: full.length },
    ...(plan.review ? { publication: { published: full.filter(scope => scope.release).length, total: full.length },
      questions: plan.review } : {}),
    budget: { spent: plan.spent, max_items: plan.max_items, urgent_slots: 1 }, urgent: plan.urgent,
    scopes: plan.scopes.map(scope => {
      const lease = live(scope, now);
      return { id: scope.id, title: scope.title, requires: scope.requires, full: scope.full, attempts: scope.attempts,
        status: scope.result ? 'candidate_submitted' : lease ? 'claimed' : 'pending',
        ...(lease ? { host: lease.host, expires_at: new Date(lease.expires).toISOString() } : {}),
        ...(scope.result ? { candidate_digest: scope.result.candidate.digest } : {}),
        ...(plan.review ? { published: !!scope.release } : {}) };
    }),
  };
}

function urgentGroup(head: string | undefined, scopes: Map<string, Scope>) {
  const ids = new Set<string>();
  const queued = head ? [head] : [];
  for (const id of queued) {
    if (ids.has(id)) continue;
    ids.add(id);
    queued.push(...scopes.get(id)!.requires);
  }
  return ids;
}

function nextScope(plan: Plan, now: number) {
  const scopes = new Map(plan.scopes.map(scope => [scope.id, scope]));
  const urgent = urgentGroup(plan.urgent[0], scopes);
  const ready = (scope: Scope) => !scope.result && !live(scope, now) &&
    scope.requires.every(id => plan.review ? scopes.get(id)?.release : scopes.get(id)?.result);
  const oldest = plan.full_due ? plan.scopes.find(scope => scope.full && ready(scope)) : undefined;
  if (oldest) return plan.spent < plan.max_items ? { scope: oldest, urgent: false } : undefined;
  const full = plan.scopes.find(scope => scope.full && !urgent.has(scope.id) && ready(scope));
  const urgentActive = plan.scopes.some(scope => urgent.has(scope.id) && live(scope, now));
  const priority = urgentActive ? undefined : plan.scopes.find(scope => urgent.has(scope.id) && ready(scope));
  if (priority) return { scope: priority, urgent: true };
  return full && plan.spent < plan.max_items ? { scope: full, urgent: false } : undefined;
}

function candidateFindings(run: RunRecord, value: unknown, reviewed: boolean) {
  requireValue(object(value) && Array.isArray(value.findings) && value.findings.length &&
    (reviewed || Object.keys(value).length === 1), '提交内容须包含调查发现 findings');
  for (const finding of value.findings) {
    requireValue(object(finding) && isText(finding.title) && isText(finding.detail) &&
      ['rule', 'field_linkage', 'decision_table', 'state', 'workflow'].some(kind => kind === finding.kind) &&
      ['supported', 'unknown', 'not_applicable'].some(state => state === finding.state) && Array.isArray(finding.sources), '调查发现须填写类别、标题、说明、状态及来源');
    requireValue(finding.kind === 'decision_table' && finding.state === 'supported'
      ? ['Unique', 'Any', 'First', 'Collect'].some(policy => policy === finding.hit_policy) : finding.hit_policy === undefined,
    '已获支持的决策表须声明命中策略');
    requireValue(finding.state !== 'supported' || finding.sources.length, '有依据的调查发现须引用固定来源');
    requireValue(finding.sources.every((source: unknown): source is Source => {
      if (!object(source) || !isText(source.source_id) || !isText(source.path) || !isText(source.locator)) return false;
      const file = run.sources.find(snapshot => snapshot.source_id === source.source_id)?.files.find(file => file.path === source.path);
      const locator = source.locator;
      return Boolean(file?.content?.includes(locator) || file?.segments?.some(segment => segment.content?.includes(locator)));
    }), '无法在固定来源中定位调查依据');
  }
  return value.findings as unknown[];
}

async function readCandidate(root: string, tokenHash: string) {
  const file = resultInput(tokenHash);
  const text = await readOptional(root, file);
  requireValue(text !== undefined, '请按认领回执准备当前范围的输入文件：' + file);
  try { return JSON.parse(text) as unknown; }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('调查候选输入须为有效 JSON：' + file);
    throw error;
  }
}

async function create(root: string, raw: unknown, previous?: Plan) {
  requireValue(object(raw) && isText(raw.run_id) && validSubmissionId(raw.inventory_scope) &&
    isPositive(raw.max_items) && isPositive(raw.lease_seconds) && raw.lease_seconds <= 86_400 &&
    Array.isArray(raw.scopes) && raw.scopes.length, '须提供固定来源任务、独立盘点范围、预算、租约时长和全量范围清单');
  const run = await inspectRun(root, raw.run_id);
  checkSource(run);
  const inventory = await inventoryPin(root, raw.inventory_scope, raw.run_id);
  const knowledge = await knowledgePin(root);
  const scopes: Scope[] = [];
  for (const scope of raw.scopes) scopes.push(addScope(scope, scopes, true));
  let review: ReviewBook | undefined;
  if (raw.questions_revision !== undefined) {
    requireValue(isPositive(raw.questions_revision), '审核须填写能力问题集修订编号');
    const reviewed = raw.scopes.map((scope: Record<string, unknown>) => reviewScope(scope, run.task.source_versions!));
    review = await pinReview(root, inventory.scope, raw.questions_revision, inventory.digest, reviewed);
    scopes.forEach((scope, index) => { scope.review = reviewed[index]; });
  } else {
    requireValue(!raw.scopes.some(scope => Object.hasOwn(scope, 'target_keys') || Object.hasOwn(scope, 'pending_clues') ||
      Object.hasOwn(scope, 'operations')), '审核范围须固定能力问题集修订');
  }
  const samePins = previous && previous.run_id === raw.run_id && previous.knowledge === knowledge &&
    previous.inventory.digest === inventory.digest;
  if (samePins && previous.max_items === raw.max_items && previous.lease_seconds === raw.lease_seconds &&
    digest(previous.review ?? null) === digest(review ?? null) &&
    digest(previous.scopes.filter(scope => scope.full).map(({ id, title, requires, review }) => ({ id, title, requires, review: review ?? null }))) ===
    digest(scopes.map(({ id, title, requires, review }) => ({ id, title, requires, review: review ?? null })))) {
    return { reply: { status: 'existing', ...report(previous, Date.now()) } };
  }
  if (previous && previous.scopes.some(scope => previous.review ? !scope.release : !scope.result)) {
    requireValue(previous.paused && (!samePins || !!(review && previous.review && previous.review.digest !== review.digest)),
      '当前调查仍有待办。继续原计划，或暂停后按已变更的版本建立新计划');
  }
  const plan: Plan = {
    version: 1, sequence: 0, id: randomUUID(), worktree: await worktreePin(root), run_id: raw.run_id,
    sources: run.task.source_versions!, knowledge, inventory,
    max_items: raw.max_items, lease_seconds: raw.lease_seconds, spent: 0, paused: false, full_due: false, scopes, urgent: [],
    ...(review ? { review } : {}),
  };
  return { plan, reply: { status: 'created', ...report(plan, Date.now()) } };
}

export async function investigate(root: string, args: string[], input: Input) {
  const [command, target, token] = args;
  const counts: Record<string, number[]> = { create: [1], prioritize: [1], pause: [1], resume: [1],
    claim: [2], renew: [3], submit: [3], investigation: [1, 2], check: [2], retry: [3], 'publish-scope': [2], released: [2] };
  requireValue(counts[command]?.includes(args.length), '领域调查命令参数不完整或包含多余参数');
  const raw = ['create', 'prioritize', 'retry'].includes(command) ? await input('investigation', false, root) : undefined;
  return mutate(root, async plan => {
    if (command === 'create') return create(root, raw, plan);
    requireValue(plan, '当前工作树没有领域调查计划');
    let now = Date.now();
    const reply = (status: string) => ({ status, ...report(plan, now) });
    if (command === 'investigation') {
      const scope = target ? scopeById(plan, target) : undefined;
      return { reply: { ...reply('recorded'), ...(scope?.result ? { candidate: scope.result.candidate } : {}),
        ...(scope?.corrected_answers ? { corrected_answers: scope.corrected_answers } : {}),
        ...(scope?.question_todos ? { question_todos: scope.question_todos } : {}),
        ...(scope?.release ? { release: scope.release } : {}) } };
    }
    if (command === 'pause') {
      if (plan.paused) return { reply: reply('paused') };
      plan.paused = true;
      for (const scope of plan.scopes) delete scope.lease;
      return { plan, reply: reply('paused') };
    }
    const run = await recheck(root, plan);
    now = Date.now();
    if (['check', 'retry', 'publish-scope', 'released'].includes(command)) {
      const scope = scopeById(plan, target);
      requireValue(plan.review && scope.review, '当前范围没有固定的发布审核清单');
      const dependencies = scope.requires.filter(id => !scopeById(plan, id).release);
      const candidate = scope.result?.candidate;
      if (!candidate?.review) return { reply: { status: 'blocked', scope: target, dependencies, code: 'CANDIDATE_MISSING' } };
      if (command === 'released' && !scope.release) return { reply: { status: 'blocked', scope: target, code: 'SCOPE_NOT_PUBLISHED' } };
      const reviewBook = plan.review;
      const targets = scope.review;
      const input = candidate.review;
      const related = new Set(scope.requires);
      const dependencyRecords = [] as ReviewedRecord[];
      for (const id of related) {
        const prereq = scopeById(plan, id);
        if (prereq.release) dependencyRecords.push(...prereq.release.records);
        for (const parent of prereq.requires) related.add(parent);
      }
      const answers = scope.corrected_answers ?? candidate.review.answers;
      const answerDigest = scope.corrected_answers ? digest({ candidate: candidate.digest, answers }) : candidate.digest;
      const stage = command === 'check' || command === 'retry' ? 'candidate' : 'delivery';
      const unknown = candidate.findings.some(finding => object(finding) && finding.state === 'unknown');
      const check = (currentAnswers: ReviewInput['answers']) => checkKnowledgeQuality(root, input.knowledge, stage, {
        scope: target, sources: plan.sources,
        bindings: { inventory: plan.inventory, questions: reviewBook, scope: targets, candidate: candidate.digest,
          answers: currentAnswers, dependencies: [...related].map(id => scopeById(plan, id).release?.quality?.receipt ?? null) },
        review: async version => {
          const checked = await reviewCandidate(root, plan.inventory.scope, reviewBook, targets, run,
            { ...input, answers: currentAnswers }, candidate.findings, dependencyRecords);
          const outdated = [...related].filter(id => scopeById(plan, id).release?.quality?.check_set.version !== version);
          return { ...checked, passed: checked.passed && !unknown && !outdated.length, outdated };
        },
      });
      const result = await check(answers);
      if ('code' in result) return { reply: { ...result, scope: target } };
      const { review: checked, ...quality } = result;
      requireValue(checked, '范围检查缺少审核结果');
      if (command === 'released') {
        const release = scope.release!;
        if (!quality.receipt || release.quality?.receipt !== quality.receipt) return { reply: {
          status: 'blocked', scope: target, code: 'QUALITY_RECEIPT_STALE', quality, dependencies: checked.outdated,
          follow_up: '按当前检查集重新运行 knowledge publish-scope',
        } };
        const records = input.knowledge.records.filter(record => object(record) &&
          release.records.some(released => released.id === record.id && released.digest === digest(record)));
        return { reply: { status: release.status, scope: release.scope, plan_id: release.plan_id, records } };
      }
      if (command === 'retry') {
        const reject = (code: string) => ({ reply: { status: 'blocked', scope: target, code, answer_digest: answerDigest } });
        if (scope.release?.quality?.check_set.version === quality.check_set.version || plan.paused) return reject('RETRY_NOT_OPEN');
        if (!object(raw) || raw.base_digest !== answerDigest) return reject('RETRY_BASE_CHANGED');
        const todo = checked.report.todos.find(question => question.id === token);
        if (!todo) return reject('QUESTION_NOT_PENDING');
        const corrections = raw.answers;
        const failed = new Set(todo.checks.filter(check => check.code).map(check => check.variant));
        if (Object.keys(raw).length !== 2 || !Array.isArray(corrections) || (!corrections.length && !todo.code) ||
          !corrections.every(answer => object(answer) && answer.question_id === token && failed.has(answer.variant as string)) ||
          new Set(corrections.map(answer => answer.variant)).size !== corrections.length) return reject('RETRY_OUTSIDE_QUESTION');
        const preserved = new Set(todo.checks.filter(check => !failed.has(check.variant) || !corrections.some(answer =>
          answer.variant === check.variant)).map(check => check.variant));
        scope.corrected_answers = [...answers.filter(answer => answer.question_id !== token || preserved.has(answer.variant as string)), ...corrections];
        const updated = await check(scope.corrected_answers);
        if ('code' in updated) return { reply: { ...updated, scope: target } };
        requireValue(updated.review, '范围检查缺少补查结果');
        scope.question_todos = updated.review.report.todos;
        return { plan, reply: { status: 'retried', scope: target, question_id: token,
          answer_digest: digest({ candidate: candidate.digest, answers: scope.corrected_answers }), ...updated.review.report } };
      }
      const todosChanged = digest(scope.question_todos ?? null) !== digest(checked.report.todos);
      scope.question_todos = checked.report.todos;
      if (command === 'check' || !quality.receipt || plan.paused) return { ...(todosChanged ? { plan } : {}),
        reply: { status: quality.receipt && !plan.paused ? 'ready' : 'blocked', scope: target, dependencies,
          review_dependencies: checked.outdated, paused: plan.paused,
          unknown_findings: unknown, answer_digest: answerDigest, quality, ...checked.report } };
      if (scope.release?.quality?.receipt === quality.receipt) return { reply: scope.release };
      await recheck(root, plan);
      if (await loadQualityVersion(root).catch(() => null) !== quality.check_set.version) return { reply: {
        status: 'blocked', scope: target, code: 'QUALITY_VERSION_CHANGED', follow_up: '核对检查集配置后重新运行发布',
      } };
      const { questions, modeled, verified } = checked.report;
      const release: Release = { status: 'published', scope: target, plan_id: plan.id, inventory_digest: plan.inventory.digest,
        questions_digest: plan.review.digest, candidate_digest: candidate.digest, answer_digest: answerDigest,
        records: checked.records, sources: plan.sources, metrics: { questions, modeled, verified },
        quality: { check_set: quality.check_set, receipt: quality.receipt } };
      scope.release = release;
      return { plan, reply: release };
    }
    if (command === 'resume') {
      const expired = plan.scopes.filter(scope => scope.lease && !live(scope, now));
      for (const scope of expired) delete scope.lease;
      const nextWindow = plan.spent >= plan.max_items && !plan.scopes.some(scope => scope.lease && !scope.lease.priority);
      if (!plan.paused && !expired.length && !nextWindow) return { reply: reply('resumed') };
      plan.paused = false;
      if (nextWindow) plan.spent = 0;
      return { plan, reply: reply('resumed') };
    }
    if (command === 'prioritize') {
      requireValue(object(raw) && validSubmissionId(raw.id), '紧急任务须指定调查范围编号');
      let scope = plan.scopes.find(scope => scope.id === raw.id);
      if (!scope) {
        requireValue(!plan.review, '审核计划只接受已由独立清单登记的紧急范围');
        scope = addScope(raw, plan.scopes, false);
        plan.scopes.push(scope);
      }
      if (scope.result) return { reply: { ...reply('reused'), candidate_digest: scope.result.candidate.digest } };
      const status = live(scope, now) ? 'shared' : 'prioritized';
      if (plan.urgent.includes(scope.id)) return { reply: reply(status) };
      plan.urgent.push(scope.id);
      return { plan, reply: reply(status) };
    }
    if (command === 'claim') {
      requireValue(validSubmissionId(target), '宿主名称只能使用小写字母、数字和连字符');
      if (plan.paused) return { reply: reply('paused') };
      const next = nextScope(plan, now);
      if (!next) return { reply: reply(plan.spent >= plan.max_items ? 'budget_exhausted' : 'no_ready_scope') };
      const issued = randomUUID();
      const { scope, urgent } = next;
      scope.lease = { hash: digest(issued), host: target, expires: now + plan.lease_seconds * 1000, priority: urgent };
      scope.attempts++;
      if (!urgent) {
        plan.spent++;
        plan.full_due = false;
      }
      const status = reply('claimed');
      return { plan, reply: { ...status, token: issued, scope: status.scopes.find(item => item.id === scope.id),
        result_input: resultInput(scope.lease.hash),
        checks: ['规则', '字段联动', '决策表', '状态', '跨域流程', '未确认事项'] } };
    }
    const scope = scopeById(plan, target);
    const tokenHash = digest(token);
    if (command === 'submit' && scope.result) {
      requireValue(scope.result.token_hash === tokenHash, '此令牌不能提交另一份候选');
      const candidate = await readCandidate(root, tokenHash);
      requireValue(object(candidate) && (plan.review ? digest(candidate) === scope.result.candidate.digest :
        Object.keys(candidate).length === 1 && digest(candidate.findings ?? null) === scope.result.candidate.digest),
        '此令牌不能提交另一份候选');
      return { reply: { ...reply('candidate_submitted'), candidate_digest: scope.result.candidate.digest } };
    }
    const lease = live(scope, now);
    requireValue(!plan.paused && lease?.hash === tokenHash, '认领令牌已经失效或不属于当前范围');
    if (command === 'renew') {
      lease.expires = now + plan.lease_seconds * 1000;
      return { plan, reply: reply('renewed') };
    }
    const rawCandidate = await readCandidate(root, tokenHash);
    const findings = candidateFindings(run, rawCandidate, !!plan.review);
    const review = plan.review ? reviewInput(rawCandidate as Record<string, unknown>) : undefined;
    now = Date.now();
    requireValue(lease.expires > now, '认领令牌在读取候选期间已失效');
    const candidate = { findings, digest: digest(review ? rawCandidate : findings), submitted_by: lease.host,
      submitted_at: new Date(now).toISOString(), ...(review ? { review } : {}) };
    scope.result = { token_hash: tokenHash, candidate };
    delete scope.lease;
    if (plan.urgent.includes(scope.id)) {
      plan.urgent = plan.urgent.filter(id => id !== scope.id);
      plan.full_due = true;
    }
    return { plan, reply: { ...reply('candidate_submitted'), candidate_digest: candidate.digest } };
  });
}
