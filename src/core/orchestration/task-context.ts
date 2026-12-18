import { createHash } from 'node:crypto';
import { digest, object } from '../../schema/knowledge.ts';
import { queryRevisions, validateReplayRequest } from '../knowledge/store.ts';
import { readOptional, validSubmissionId } from '../knowledge/transaction.ts';
import type { QueryHost } from '../query/index.ts';
import { pageQuestions, queryQuestions, validCheckScope, type KnowledgePin, type Question, type TaskBudget } from './task-query.ts';
import { isVerificationPlan, type VerificationPlan } from './task-rule-verification.ts';
import { evidenceCapabilityRequired, evidenceMode } from './evidence-mode.ts';

export const area = (id: string) => '.product-docs/tasks/' + id;
export const requestPath = (id: string) => '.product-docs/inputs/task-' + id;
export const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !!value.trim();
export const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export type Scope = { goal: string; mode: 'read' | 'change'; paths: string[]; purpose: 'development'; host?: 'codex' | 'claude';
  questions?: Question[]; rule_verification?: VerificationPlan; supplement_authorization?: string };

export const fail = (code: string, message: string) => ({ status: 'blocked', code, message });

export class TaskError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function requireTask(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new TaskError(code, message);
}

export async function readJson(root: string, path: string) {
  const text = await readOptional(root, path);
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as unknown; }
  catch { throw new TaskError('TASK_JSON_INVALID', '任务输入或收据无法读取：' + path); }
}

export async function knowledgePin(root: string): Promise<KnowledgePin> {
  const history = await queryRevisions(root, false);
  if (history.failure) {
    const issue = history.failure.diagnostics[0];
    if (issue?.code === 'KNOWLEDGE_NOT_FOUND') return null;
    throw new TaskError(issue?.code ?? 'TASK_KNOWLEDGE_UNAVAILABLE', issue?.message ?? '知识修订不可读');
  }
  const { raw, digest: sha } = history.snapshots[0];
  requireTask(typeof raw.project_id === 'string' && typeof raw.revision === 'number',
    'TASK_KNOWLEDGE_UNAVAILABLE', '知识修订缺少项目身份或修订号');
  return { project_id: raw.project_id, revision: raw.revision, digest: sha };
}

export function scopeRequest(id: string, goal: string, raw: unknown): { scope: Scope; summary?: string } {
  requireTask(isText(goal, 512), 'TASK_GOAL_INVALID', '请提供简短的任务目标或已有任务编号');
  const value = raw === undefined ? {} : raw;
  requireTask(object(value) && Object.keys(value).every(key => ['mode', 'purpose', 'host', 'paths', 'summary', 'questions', 'rule_verification', 'supplement_authorization'].includes(key)),
    'TASK_INPUT_INVALID', '任务输入仅接受模式、用途、宿主、文件范围、简短摘要、子问题、规则核验计划和补查授权');
  const { mode = 'read', purpose = 'development', host, paths = [], summary, questions, rule_verification, supplement_authorization } = value;
  const validPath = (path: unknown): path is string => isText(path, 240) && path.split('/').every(part => part
    && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part) && !windowsDevice.test(part))
    && !/^\.git(?:\/|$)/i.test(path)
    && (!/^\.product-docs(?:\/|$)/i.test(path) || path.startsWith(area(id) + '/evidence/'));
  requireTask((mode === 'read' || mode === 'change') && purpose === 'development'
    && (host === undefined || host === 'codex' || host === 'claude')
    && (summary === undefined || isText(summary, 1000)) && Array.isArray(paths) && paths.length <= 32
    && paths.every(validPath)
    && new Set(paths.map(path => path.toLowerCase())).size === paths.length,
  'TASK_INPUT_INVALID', '任务选项或项目内文件范围无效；本地任务只支持 development 用途');
  requireTask(questions === undefined || Array.isArray(questions) && questions.length > 0 && questions.length <= 32
    && questions.every((item): item is Question => object(item)
      && Object.keys(item).every(key => ['id', 'text', 'lookup', 'purpose', 'domain', 'time', 'checks', 'verify_answer'].includes(key))
      && typeof item.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(item.id) && isText(item.text, 512)
      && (item.lookup === undefined || isText(item.lookup, 512))
      && (item.purpose === 'development' || item.purpose === 'delivery' || item.purpose === 'runtime')
      && (item.domain === undefined || isText(item.domain, 64))
      && (item.checks === undefined || validCheckScope(item.checks))
      && (item.verify_answer === undefined || item.verify_answer === true && mode === 'change' && validCheckScope(item.checks))
      && (item.time === undefined || object(item.time)
        && Object.keys(item.time).every(key => ['valid_at', 'known_at', 'conditions'].includes(key))
        && typeof item.time.valid_at === 'string' && typeof item.time.known_at === 'string'
        && !validateReplayRequest('project', item.time as NonNullable<Question['time']>))),
  'TASK_QUESTIONS_INVALID', '请提供 1 至 32 道包含稳定编号、查询词和用途的子问题');
  requireTask(!questions || new Set(questions.map(item => item.id.toLowerCase())).size === questions.length,
    'TASK_QUESTION_ID_DUPLICATE', '同一任务中的子问题编号不能重复（忽略大小写）');
  requireTask(rule_verification === undefined || mode === 'change' && isVerificationPlan(rule_verification, validPath),
    'TASK_RULE_PLAN_INVALID', '请在开发前固定授权、至少一条必要规则及其影响路径和测试用例');
  requireTask(supplement_authorization === undefined || mode === 'change' && questions && isText(supplement_authorization, 512),
    'TASK_REVIEW_AUTHORIZATION_INVALID', '只有获准的分题变更任务可登记知识候选授权依据');
  return { scope: { goal: goal.trim(), mode, purpose, paths, ...(host ? { host } : {}), ...(questions ? { questions } : {}),
    ...(rule_verification ? { rule_verification } : {}),
    ...(supplement_authorization ? { supplement_authorization } : {}) }, summary };
}

type QuestionConfidence = NonNullable<Awaited<ReturnType<typeof queryQuestions>>['questions'][number]['confidence']>;

export function needsEvidenceReview(confidence?: QuestionConfidence) {
  return confidence && (confidence.assessment?.status === 'suspended' || confidence.level === 'C' ||
    confidence.level === 'D' || confidence.level === 'A' && !confidence.may_rely_on_scope);
}

export type TaskContextRequest = TaskBudget & { taskId: string; goal: string; requireEvidenceMode?: 'strict' };
type AuthorizedContextOptions = { captureProject: (projectId: string) => void; includeDevelopmentTasks: boolean };

export async function readTaskContext(root: string, { taskId, goal, maxTokens, cursor, format, requireEvidenceMode }: TaskContextRequest, host?: QueryHost,
  capture?: AuthorizedContextOptions) {
  if (requireEvidenceMode !== undefined && (requireEvidenceMode !== 'strict' || evidenceMode() !== 'strict')) return evidenceCapabilityRequired;
  return readQuestionContext(root, taskId, goal, host, { maxTokens, cursor, format }, Boolean(host), capture);
}

export function readAuthorizedTaskContext(root: string, id: string, goal: string, authorization: QueryHost, budget?: TaskBudget) {
  if (!authorization?.subject || !authorization.permissionVersion || !Array.isArray(authorization.records)) {
    return Promise.resolve(fail('TASK_AUTHORIZATION_REQUIRED', '请由宿主提供已核验的任务授权'));
  }
  return readQuestionContext(root, id, goal, authorization, budget);
}

async function readQuestionContext(root: string, id: string, goal: string, authorization?: QueryHost, budget?: TaskBudget,
  requireInputGrant = false, capture?: AuthorizedContextOptions) {
  try {
    // 授权由宿主核发。本次读取不接触本地任务收据或安装恢复逻辑。
    requireTask(validSubmissionId(id) && !windowsDevice.test(id), 'TASK_ID_INVALID', '无效的任务编号');
    const host = authorization && cloneQueryHost(authorization);
    const path = requestPath(id) + '.json';
    const unavailable = () => fail('TASK_CONTEXT_UNAVAILABLE', '当前授权无法读取该分题任务');
    const pins = requireInputGrant ? host?.taskContexts?.filter(item => item.id === id) ?? [] : [];
    const pinnedInput = async () => {
      const text = await readOptional(root, path).catch(() => undefined);
      if (text !== undefined && createHash('sha256').update(text).digest('hex') === pins[0]?.sha256.toLowerCase()) return text;
    };
    let raw: unknown;
    if (requireInputGrant) {
      if (pins.length !== 1) return unavailable();
      const text = await pinnedInput();
      if (text === undefined) return unavailable();
      try { raw = JSON.parse(text); }
      catch { return unavailable(); }
    } else {
      raw = await readJson(root, path);
    }
    const { scope } = scopeRequest(id, goal, raw);
    requireTask(scope.questions && (scope.mode === 'read' || requireInputGrant && capture?.includeDevelopmentTasks),
      'TASK_QUESTIONS_INVALID', '请提供只读分题任务');
    const currentPin = () => host ? knowledgePin(root).catch(() => null) : knowledgePin(root);
    const pin = await currentPin();
    const result = budget ? await pageQuestions(root, id, scope.goal, scope.questions, pin, budget, host, scope.host) : undefined;
    const questions = result ? undefined : (await queryQuestions(root, scope.questions, pin, host, scope.host)).questions;
    if (digest(await currentPin()) !== digest(pin)) {
      return fail('TASK_QUERY_CHANGED', '查询期间知识修订已变化，请重试');
    }
    if (requireInputGrant && await pinnedInput() === undefined) return unavailable();
    if (questions?.every(question => question.code === evidenceCapabilityRequired.code)) return evidenceCapabilityRequired;
    if (requireInputGrant && pin) capture?.captureProject(pin.project_id);
    const mode = evidenceMode();
    return result ?? { status: mode !== 'observe' && mode !== 'rollback' && questions?.every(question => question.status === 'hit' && !question.coverage?.code &&
      !needsEvidenceReview(question.confidence))
      ? 'completed' : 'needs_agent', questions };
  } catch (error) {
    if (error instanceof TaskError && error.code !== 'TASK_JSON_INVALID') return fail(error.code, error.message);
    return fail('TASK_ENVIRONMENT_BLOCKED', '当前无法读取任务依据，请重试');
  }
}

function cloneQueryHost({ now, ...grants }: QueryHost) {
  return { ...structuredClone(grants), now };
}
