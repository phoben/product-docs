import { mkdir, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { digest, object } from '../../schema/knowledge.ts';
import { artifactImpact } from '../artifacts/references.ts';
import { readOptional, validSubmissionId, worktreePin } from '../knowledge/transaction.ts';
import { canonicalProjectPath } from '../paths.ts';

type Mode = 'auto' | 'collaborative' | 'professional';
type Item = { id: string; goal: string; paths: string[] };
type UrgentItem = Item & { prerequisites: string[] };
type Option = { id: string; consequence: string };
type Question = { key: string; id: string; scope: string; version: string; items: string[]; prompt: string;
  options: Option[]; recommendation: string; answer?: string };
type Notice = { object: string; version: string; summary: string };
type Flow = {
  mode: Mode;
  revision: number;
  state: 'running' | 'paused';
  items: Item[];
  urgent: UrgentItem[];
  budget: number;
  remaining: number;
  active: string | null;
  progress: Record<string, { checkpoint: string; done: boolean }>;
  questions: Question[];
  notices: Notice[];
  notice_versions: string[];
};

const area = '.product-docs/flows';
const inputActions = new Set(['start', 'mode', 'interrupt', 'record', 'question', 'answer', 'notice']);
const actions = new Set(['status', 'pause', 'continue', 'take', 'ask', 'close', ...inputActions]);
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const blocked = (code: string) => ({ status: 'blocked', code });

function item(value: unknown): Item {
  if (!object(value) || !validSubmissionId(value.id) || !isText(value.goal, 512) || !Array.isArray(value.paths) ||
    value.paths.length > 32 || !value.paths.every(path => isText(path, 240) &&
      !/^\.(?:git|product-docs)(?:\/|$)/i.test(path) && path.split('/').every(segment =>
        segment && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(segment) && !windowsDevice.test(segment)))) {
    throw new Error('分流项的编号、目标或范围无效');
  }
  return { id: value.id, goal: value.goal.trim(), paths: [...new Set(value.paths as string[])].sort() };
}

function priorityOrder(flow: Flow) {
  const byId = new Map([...flow.items, ...flow.urgent].map(entry => [entry.id, entry]));
  const dependencies = new Map(flow.urgent.map(entry => [entry.id, entry.prerequisites]));
  const stack = new Set<string>();
  const ordered = new Map<string, Item>();
  const visit = (id: string) => {
    if (ordered.has(id)) return;
    if (stack.has(id)) throw new Error('急件的前置任务不能循环依赖');
    stack.add(id);
    for (const prerequisite of dependencies.get(id) ?? []) visit(prerequisite);
    stack.delete(id);
    ordered.set(id, byId.get(id)!);
  };
  for (const { id } of [...flow.urgent, ...flow.items]) visit(id);
  return { ordered: [...ordered.values()], dependencies };
}

function view(id: string, flow: Flow) {
  const { notice_versions, ...report } = flow;
  return { status: 'completed', flow_id: id, ...report };
}

function registerQuestion(input: Record<string, unknown>, flow: Flow): Question {
  const { id, scope, version, items, prompt, options, recommendation } = input;
  const ids = new Set([...flow.items, ...flow.urgent].map(entry => entry.id));
  if (!validSubmissionId(id) || !isText(scope, 200) || !isText(version, 200) ||
    !isText(prompt, 1000) || !isText(recommendation, 1000) ||
    !Array.isArray(items) || !items.length || items.length > ids.size || !items.every(value => ids.has(value)) ||
    !Array.isArray(options) || options.length < 2 || options.length > 4 ||
    !options.every(value => object(value) && validSubmissionId(value.id) && isText(value.consequence, 1000)) ||
    new Set(options.map(value => value.id)).size !== options.length) throw new Error('业务问题须包含受影响范围、选项后果和建议');
  return { key: digest([id, scope, version, options.map(value => value.id).sort()]), id, scope, version, items: [...new Set(items as string[])], prompt,
    options: options.map(({ id, consequence }) => ({ id, consequence })), recommendation };
}

async function artifactNotices(root: string): Promise<Notice[] | undefined> {
  const report = await artifactImpact(root);
  if (!report || !('reminders' in report)) return;
  return report.reminders.map(({ id, title, path, version, causes }) => {
    const locations = [...new Set(causes.flatMap(({ chapter, page, scene }) => {
      const location = [chapter, page && `第 ${page} 页`, scene && `第 ${scene} 个场景`].filter(Boolean).join(' ');
      return location ? [location] : [];
    }))];
    const detail = locations.length ? `（${locations.join('、')}）` : '';
    return { object: id, version, summary: `《${title}》${detail}（${path}）引用的规则或依据已变化，请复核。` };
  });
}

function run(db: DatabaseSync, worktree: string, action: string, id: string | undefined, input: Record<string, unknown>, artifacts: Notice[]) {
  const response = db.prepare('SELECT answer FROM flow_answers WHERE worktree = ? AND key = ?');
  const applyAnswer = (question: Question) => {
    const option = response.get(worktree, question.key)?.answer;
    return typeof option === 'string' ? { ...question, answer: option } : question;
  };
  const readFlow = (body: unknown) => {
    const flow = JSON.parse(String(body)) as Flow;
    flow.questions = flow.questions.map(applyAnswer);
    return flow;
  };
  if (!id) return { status: 'completed', flows: db.prepare('SELECT id, body FROM flows WHERE worktree = ? ORDER BY rowid')
    .all(worktree).map(row => view(String(row.id), readFlow(row.body))) };
  const saved = db.prepare('SELECT body FROM flows WHERE worktree = ? AND id = ?').get(worktree, id);
  let flow: Flow;
  if (action === 'start') {
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 1000 ||
      typeof input.budget !== 'number' || !Number.isSafeInteger(input.budget) || input.budget < 1 || input.budget > 1000) {
      throw new Error('须提供完整任务清单和有效工作预算');
    }
    const items = input.items.map(item);
    if (new Set(items.map(entry => entry.id)).size !== items.length) throw new Error('任务项编号重复');
    if (saved) {
      flow = readFlow(saved.body);
      return JSON.stringify(flow.items) === JSON.stringify(items) && flow.budget === input.budget
        ? view(id, flow) : blocked('FLOW_SCOPE_LOCKED');
    }
    flow = { items, urgent: [], budget: input.budget, remaining: input.budget, revision: 0,
      mode: 'auto', state: 'running', active: null, progress: {}, questions: [], notices: [], notice_versions: [] };
    db.prepare('INSERT INTO flows(worktree, id, body) VALUES (?, ?, ?)').run(worktree, id, JSON.stringify(flow));
    return view(id, flow);
  }
  if (!saved) return blocked('FLOW_NOT_FOUND');
  flow = readFlow(saved.body);
  if (action === 'status') return view(id, flow);
  if (inputActions.has(action) && input.revision !== flow.revision) return blocked('FLOW_CHECKPOINT_CHANGED');

  let step: Item | undefined;
  let notifications: Notice[] | undefined;
  const deliver = (kind: string, key: string) => db.prepare(
    'INSERT OR IGNORE INTO flow_deliveries(worktree, kind, key) VALUES (?, ?, ?)',
  ).run(worktree, kind, key).changes > 0;
  if (action === 'mode') {
    if (input.mode !== 'auto' && input.mode !== 'collaborative' && input.mode !== 'professional') return blocked('FLOW_MODE_INVALID');
    if (input.mode === flow.mode) return view(id, flow);
    flow.mode = input.mode;
  } else if (action === 'pause' || action === 'continue') {
    const state = action === 'pause' ? 'paused' : 'running';
    const renew = action === 'continue' && !flow.active && flow.remaining === 0;
    if (flow.state === state && !renew) return view(id, flow);
    flow.state = state;
    if (renew) flow.remaining = flow.budget;
  } else if (action === 'interrupt') {
    const urgent = item(input);
    const allowed = new Set(flow.items.flatMap(entry => entry.paths));
    if (urgent.paths.some(path => !allowed.has(path))) return blocked('FLOW_SCOPE_EXCEEDED');
    const enrolled = [...flow.items, ...flow.urgent];
    const prior = enrolled.find(entry => entry.id === urgent.id);
    if (prior && digest(item(prior)) !== digest(urgent)) return blocked('FLOW_ITEM_EXISTS');
    if (flow.progress[urgent.id]?.done || flow.active === urgent.id) return view(id, flow);
    const prerequisites = input.prerequisites ?? [];
    const known = new Set(enrolled.filter(entry => entry.id !== urgent.id).map(entry => entry.id));
    if (!Array.isArray(prerequisites) || prerequisites.length > 32 || !prerequisites.every(id => known.has(id))) {
      return blocked('FLOW_PREREQUISITES_INVALID');
    }
    flow.urgent = [{ ...urgent, prerequisites: [...new Set(prerequisites as string[])] }, ...flow.urgent.filter(entry => entry.id !== urgent.id)];
    priorityOrder(flow);
    flow.active = null;
  } else if (action === 'take') {
    const { ordered, dependencies } = priorityOrder(flow);
    const unfinished = ordered.filter(entry => !flow.progress[entry.id]?.done);
    const pending = unfinished.find(entry => (dependencies.get(entry.id) ?? []).every(id => flow.progress[id]?.done)
      && !flow.questions.some(question => !question.answer && question.items.includes(entry.id)));
    const reason = flow.state === 'paused' ? 'paused' : flow.active ? 'active' : !unfinished.length ? 'complete'
      : !pending ? 'decision' : !flow.remaining ? 'budget' : null;
    if (reason || !pending) return { ...view(id, flow), reason };
    step = pending;
    flow.active = step.id;
    flow.remaining--;
  } else if (action === 'record') {
    if (!flow.active || input.id !== flow.active) return blocked('FLOW_ITEM_NOT_ACTIVE');
    if (!isText(input.checkpoint, 2000) || input.done !== undefined && typeof input.done !== 'boolean') {
      return blocked('FLOW_CHECKPOINT_INVALID');
    }
    flow.progress[flow.active] = { checkpoint: input.checkpoint.trim(), done: input.done === true };
    if (input.done) flow.active = null;
  } else if (action === 'question') {
    const question = applyAnswer(registerQuestion(input, flow));
    const existing = flow.questions.find(current => current.key === question.key);
    if (existing) question.items = [...new Set([...existing.items, ...question.items])];
    if (!question.answer && flow.active && question.items.includes(flow.active)) flow.active = null;
    flow.questions = flow.questions.filter(current => current.id !== question.id || current.scope !== question.scope);
    flow.questions.push(question);
  } else if (action === 'ask') {
    const questions = flow.questions.filter(question => !question.answer && deliver('question', question.key));
    return { ...view(id, flow), questions };
  } else if (action === 'answer') {
    const question = flow.questions.find(question => question.key === input.key);
    if (!question || typeof input.option !== 'string' || !question.options.some(option => option.id === input.option)) {
      return blocked('FLOW_ANSWER_INVALID');
    }
    if (question.answer === input.option) return view(id, flow);
    if (question.answer) return blocked('FLOW_ANSWER_EXISTS');
    if (!db.prepare('INSERT OR IGNORE INTO flow_answers(worktree, key, answer) VALUES (?, ?, ?)')
      .run(worktree, question.key, input.option).changes) return blocked('FLOW_ANSWER_EXISTS');
    question.answer = input.option;
  } else if (action === 'notice') {
    if (input.kind === 'quiet') return view(id, flow);
    const { object, version, summary } = input;
    if (input.kind !== 'impact' || !isText(object, 200) || !isText(version, 200) || !isText(summary, 1000)) {
      return blocked('FLOW_NOTICE_INVALID');
    }
    const key = digest([object, version]);
    if (flow.notice_versions.includes(key)) return view(id, flow);
    flow.notice_versions.push(key);
    flow.notices = flow.notices.filter(notice => notice.object !== object);
    flow.notices.push({ object, version, summary });
  } else if (action === 'close') {
    const emitted = new Map<string, Notice>();
    for (const notice of [...artifacts, ...flow.notices]) {
      if (!emitted.has(notice.object) && deliver('impact', digest([notice.object, notice.version]))) emitted.set(notice.object, notice);
    }
    notifications = [...emitted.values()];
    if (!flow.notices.length) return { ...view(id, flow), notifications };
    flow.notices = [];
  }
  flow.revision++;
  db.prepare('UPDATE flows SET body = ? WHERE worktree = ? AND id = ?').run(JSON.stringify(flow), worktree, id);
  return { ...view(id, flow), ...(step ? { step } : {}), ...(notifications ? { notifications } : {}) };
}

export async function flowCommand(root: string, args: string[], attempt?: string, includeArtifacts = false) {
  const [action, id] = args;
  if (!actions.has(action) || args.length > 2 || (id === undefined ? action !== 'status' : !validSubmissionId(id)) ||
    attempt !== undefined && (!inputActions.has(action) || !validSubmissionId(attempt)) || includeArtifacts && action !== 'close') {
    return blocked('FLOW_ARGUMENT_INVALID');
  }
  try {
    const file = await canonicalProjectPath(root, area + '/checkpoints.sqlite');
    if (action !== 'start' && !await stat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })) return id ? blocked('FLOW_NOT_FOUND') : { status: 'completed', flows: [] };
    const inputFile = '.product-docs/inputs/flow-' + id + (attempt ? '.' + attempt : '') + '.json';
    const input: unknown = inputActions.has(action) ? JSON.parse(await readOptional(root, inputFile) ?? 'null') : {};
    if (!object(input)) return blocked('FLOW_INPUT_INVALID');
    if (action === 'start' && Array.isArray(input.items) && input.items.length <= 1000) {
      for (const value of input.items) {
        for (const path of item(value).paths) await canonicalProjectPath(root, path);
      }
    }
    const worktree = await worktreePin(root);
    if (action === 'start') await mkdir(await canonicalProjectPath(root, area), { recursive: true });
    const db = new DatabaseSync(file, { timeout: 15000 });
    try {
      let artifacts: Notice[] = [];
      if (includeArtifacts) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'flows'").get() ||
            !db.prepare('SELECT 1 FROM flows WHERE worktree = ? AND id = ?').get(worktree, id!)) return blocked('FLOW_NOT_FOUND');
        const current = await artifactNotices(root);
        if (!current) return blocked('FLOW_ARTIFACT_IMPACT_UNAVAILABLE');
        artifacts = current;
      }
      db.exec(action === 'status' ? 'BEGIN' : 'BEGIN IMMEDIATE');
      if (action === 'start') db.exec(`
        CREATE TABLE IF NOT EXISTS flows (
          worktree TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY (worktree, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS flow_answers (
          worktree TEXT, key TEXT, answer TEXT NOT NULL, PRIMARY KEY (worktree, key)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS flow_deliveries (
          worktree TEXT, kind TEXT, key TEXT, PRIMARY KEY (worktree, kind, key)
        ) STRICT;
      `);
      else if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'flows'").get()) {
        return id ? blocked('FLOW_NOT_FOUND') : { status: 'completed', flows: [] };
      }
      const result = run(db, worktree, action, id, input, artifacts);
      db.exec('COMMIT');
      return result;
    } finally { db.close(); }
  } catch (error) {
    return { ...blocked('FLOW_INPUT_OR_STORAGE_ERROR'), message: (error as Error).message };
  }
}
