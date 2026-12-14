import { randomUUID } from 'node:crypto';
import { readOptional, worktreePin } from '../knowledge/transaction.ts';
import type { QueryHost } from '../query/access.ts';
import { digest, object } from '../../schema/knowledge.ts';
import { summarizeTaskContribution, type ContributionDeliveryReceipt, type ContributionQueryReceipt,
  type ContributionScope, type ContributionSummary } from './task-contribution.ts';
import { type TaskContextRequest, readTaskContext } from './task-context.ts';

export type DeliveryTask = Pick<TaskContextRequest, 'taskId' | 'goal'>;
type ReceiptInput<T> = T extends ContributionDeliveryReceipt ? Omit<T, 'id' | 'scope'> : never;
export type DeliveryReceipt = ReceiptInput<ContributionDeliveryReceipt>;

async function preference(root: string) {
  try {
    const config: unknown = JSON.parse(await readOptional(root, 'product-docs.config.json') ?? '{}');
    if (object(config) && (config.delivery_summary === 'risks' || config.delivery_summary === 'off')) return config.delivery_summary;
    if (object(config) && (config.delivery_summary === undefined || config.delivery_summary === 'helpful')) return 'helpful';
  } catch {
    // 项目偏好暂不可读时保留主答复的缺口提示。
  }
  return 'off';
}

function plainQuestion(text: string) {
  const chars = Array.from(text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim());
  return (chars.length <= 64 ? chars.join('') : chars.slice(0, 63).join('') + '…')
    .replace(/[\\`*_{}\[\]<>~]/gu, '\\$&');
}

function render({ counts, items }: ContributionSummary, mode: Awaited<ReturnType<typeof preference>>) {
  const pending = items.find(item => item.purpose === 'runtime' && item.code === 'RUNTIME_OBSERVATION_REQUIRED') ??
    items.find(item => item.status === 'pending');
  const summary: string[] = [];
  const showCounts = mode === 'helpful' && counts.available > 0;
  if (showCounts) summary.push(`本轮 ${counts.available} 项有据可用${counts.adopted === undefined ? '' : `，${counts.adopted} 项实际采用`}。`);
  const missingObservation = pending?.code === 'RUNTIME_OBSERVATION_REQUIRED';
  const question = pending && plainQuestion(pending.question);
  const gap = question ? `还有 ${counts.pending} 项待核实。${counts.pending > 1 ? '其中一项为' : ''}${question}` +
    (/[。？！?!]$/.test(question) ? '' : '。') +
    (missingObservation ? '请补查目标部署的运行观察。' : '请核对适用范围及当前依据。') : null;
  if (mode !== 'off' && gap) summary.push(gap);
  const required_gap = mode === 'off' ? gap : null;
  // 用 UTF-8 字节独立记录模板输入和送达文本。模板本身没有模型输入或输出 token。
  const input = [...(showCounts ? [counts.available, counts.adopted] : []),
    ...(pending ? [counts.pending, pending.question, pending.code] : [])];
  return { status: 'completed' as const, summary, required_gap, usage: {
    model_calls: 0, input_tokens: 0, output_tokens: 0,
    input_bytes: input.length ? Buffer.byteLength(JSON.stringify(input)) : 0,
    output_bytes: Buffer.byteLength((required_gap ? [required_gap] : summary).join('\n')),
  } };
}

export function createDeliverySession(root: string, includeDevelopmentTasks = false) {
  const sessionId = randomUUID();
  const receipts = new Map<string, Map<string, ContributionQueryReceipt>>();
  const key = ({ taskId, goal }: DeliveryTask) => JSON.stringify([taskId, goal.trim()]);
  const scope = async (taskId: string, projectId: string, host: QueryHost): Promise<ContributionScope | undefined> => {
    const grant = host.taskContexts?.find(grant => grant.id === taskId);
    if (grant) return { taskId, projectId, sessionId, subject: host.subject, worktreeId: await worktreePin(root),
      taskInputSha256: grant.sha256.toLowerCase() };
  };

  async function context(request: TaskContextRequest, host: QueryHost) {
    let projectId: string | undefined;
    const result = await readTaskContext(root, request, host, { includeDevelopmentTasks, captureProject: id => { projectId = id; } });
    if (projectId && (result.status === 'completed' || result.status === 'needs_agent')) {
      const binding = await scope(request.taskId, projectId, host).catch(() => undefined);
      if (binding) return { result, receipt: { id: randomUUID(), scope: binding, result: structuredClone(result) } };
    }
    return { result };
  }

  function record(task: DeliveryTask, receipt: ContributionQueryReceipt) {
    const taskKey = key(task);
    const history = receipts.get(taskKey) ?? new Map<string, ContributionQueryReceipt>();
    const hash = digest([receipt.scope, receipt.result]);
    if (!history.has(hash)) history.set(hash, receipt);
    receipts.set(taskKey, history);
  }

  async function details(task: DeliveryTask, authorization: QueryHost, draft?: DeliveryReceipt) {
    const queries = [...(receipts.get(key(task))?.values() ?? [])];
    const grant = authorization.taskContexts?.find(item => item.id === task.taskId);
    const binding = queries.findLast(({ scope }) => scope.taskInputSha256 === grant?.sha256.toLowerCase())?.scope;
    if (!binding) return { counts: { available: 0, pending: 0 }, items: [] } satisfies ContributionSummary;
    const delivery = draft && { ...draft, scope: binding, id: digest([binding, draft.kind,
      draft.kind === 'answer' ? draft.answerEvidence : object(draft.result) && Number.isSafeInteger(draft.result.checkpoint)
        ? draft.result.checkpoint : null]) };
    return summarizeTaskContribution(root, { ...task, scope: binding, authorization, queries, delivery });
  }

  return { context, record, details, clear: () => receipts.clear(),
    async prepare(task: DeliveryTask, authorization: QueryHost, draft?: DeliveryReceipt) {
      const [contribution, mode] = await Promise.all([details(task, authorization, draft), preference(root)]);
      return render(contribution, mode);
    } };
}
