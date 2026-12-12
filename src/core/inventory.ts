import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SnapshotFile } from '../adapters/sources/selection.ts';
import { digest, object, validateKnowledge } from '../schema/knowledge.ts';
import { workflowKinds } from '../schema/workflow.ts';
import { documentationDirectory } from './config.ts';
import { canonicalProjectPath } from './paths.ts';
import { readOptional, validSubmissionId, writeJsonOnce } from './knowledge/transaction.ts';
import { readRun } from './runs.ts';

const kinds = ['candidates', 'expected', 'questions'] as const;
type Kind = typeof kinds[number];
const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'] as const;
const objectKinds = new Set<string>(['action', 'claim', 'evidence', ...workflowKinds]);
type Data = Record<string, unknown>;
type Revision = { schema_version: '1.0'; kind: Kind; scope: string; revision: number; base_digest: string | null; digest: string };
type Survey = { view: string; status: 'inspected' | 'unreachable' | 'not_applicable'; reason: string };
export type Clue = {
  id: string; view: string; source_id: string; path: string; locator: string; note: string; reason: string;
  disposition: 'included' | 'merged' | 'excluded' | 'pending';
  into?: string; owner_question?: string; derived_from?: string[];
};
type SourceGap = { source_id: string; reason: string };
type SourcePin = Omit<NonNullable<Awaited<ReturnType<typeof readRun>>['task']['source_vector']>[number], 'origin_uri'>;
type Candidates = Revision & {
  run_id: string; views: Survey[]; clues: Clue[];
  sources: SourcePin[];
  unavailable_sources: SourceGap[];
};
export type Target = { id: string; key: string; kind: string; clue_id: string };
export type QuestionCheck = { judgment: Data; required_clues: string[] };
export type ReviewQuestion = { id: string; target_keys: string[]; model_versions: Record<string, string>;
  checks: Record<string, QuestionCheck> };
type Expected = Revision & { candidates_revision: number; candidates_digest: string; targets: Target[] };
type Questions = Revision & { expected_revision: number; expected_digest: string; questions: { id: string }[] };

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const number = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text) && new Set(value).size === value.length;
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const kindName = (value: string): value is Kind => kinds.some(kind => kind === value);

function verify(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function rows(value: unknown, label: string): Data[] {
  verify(Array.isArray(value) && value.every(object), label + '必须是对象数组');
  return value;
}

function unique(items: Data[], field: string, label: string) {
  const keys = items.map(item => item[field]);
  verify(keys.every(text) && new Set(keys).size === keys.length, label + '必须填写唯一的 ' + field);
}

function hasLocator(file: SnapshotFile | undefined, locator: string) {
  return file?.content?.includes(locator) || file?.segments?.some(segment => segment.content?.includes(locator));
}

function originClues(clues: Clue[]) {
  const children = new Map<string, string[]>();
  const outstanding = new Map<string, number>();
  const originals = new Map<string, Set<string>>();
  const ready: string[] = [];
  for (const { id, derived_from = [] } of clues) {
    outstanding.set(id, derived_from.length);
    originals.set(id, new Set(derived_from.length ? [] : [id]));
    if (!derived_from.length) ready.push(id);
    for (const parent of derived_from) {
      const items = children.get(parent) ?? [];
      items.push(id);
      children.set(parent, items);
    }
  }
  for (const id of ready) {
    for (const child of children.get(id) ?? []) {
      for (const original of originals.get(id)!) originals.get(child)!.add(original);
      const remaining = outstanding.get(child)! - 1;
      outstanding.set(child, remaining);
      if (remaining === 0) ready.push(child);
    }
  }
  verify(ready.length === clues.length, '候选线索的原始来源存在循环或缺失');
  return originals;
}

function revisionNumber(value?: string) {
  if (value === undefined) return;
  verify(/^[1-9][0-9]*$/.test(value) && number(Number(value)), '盘点修订号必须是正整数');
  return Number(value);
}

async function shelf(root: string, scope: string, kind: Kind) {
  verify(validSubmissionId(scope), '范围编号只能使用小写字母、数字和连字符');
  return canonicalProjectPath(root, join(await documentationDirectory(root), 'inventory', 'scope-' + scope, kind));
}

async function readRevision(root: string, scope: string, kind: Kind, revision?: number) {
  const directory = await shelf(root, scope, kind);
  let filename = revision && String(revision).padStart(16, '0') + '.json';
  if (!filename) {
    try { filename = (await readdir(directory)).filter(file => /^\d{16}\.json$/.test(file)).sort().at(-1); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  if (!filename) return;
  const source = await readOptional(root, join(directory, filename));
  if (source === undefined) {
    verify(revision === undefined, '指定的盘点修订不存在');
    return;
  }
  const saved: unknown = JSON.parse(source);
  verify(object(saved), '盘点修订格式无效');
  const { digest: pin, ...body } = saved;
  verify(body.schema_version === '1.0' && body.scope === scope && body.kind === kind && body.revision === Number(filename.slice(0, -5)) &&
    hash(pin) && digest(body) === pin, '盘点修订与指定范围、编号或摘要不一致');
  return saved as Data & Revision;
}

async function pinnedCandidates(root: string, scope: string, revision: unknown, pin?: string) {
  verify(number(revision), '应有对象必须固定候选清单修订');
  const saved = await readRevision(root, scope, 'candidates', revision) as Candidates | undefined;
  verify(saved && (pin === undefined || pin === saved.digest), '候选清单修订不存在或摘要不一致');
  return saved;
}

async function pinnedExpected(root: string, scope: string, revision: unknown, pin?: string) {
  verify(number(revision), '能力问题必须固定应有对象清单修订');
  const saved = await readRevision(root, scope, 'expected', revision) as Expected | undefined;
  verify(saved && (pin === undefined || pin === saved.digest), '应有对象清单修订不存在或摘要不一致');
  return saved;
}

async function candidatesBody(root: string, raw: Data) {
  verify(text(raw.run_id), '候选清单必须指定固定来源的任务编号');
  const run = await readRun(root, raw.run_id);
  // 盘点记录只携带可移交的固定版本，避免输出本机来源路径和远程地址。
  const sources = (run.task.source_vector ?? []).map(({ origin_uri: _location, ...pin }) => pin);
  const survey = rows(raw.views, '调查视角');
  unique(survey, 'view', '调查视角');
  verify(views.every(view => survey.some(row => row.view === view)) && survey.every(row =>
    validSubmissionId(row.view) && text(row.status) && ['inspected', 'unreachable', 'not_applicable'].includes(row.status) && text(row.reason)),
  '须逐项说明八个调查视角的结果和理由');
  const unreachable = rows(raw.unavailable_sources, '不可达来源');
  unique(unreachable, 'source_id', '不可达来源');
  verify(unreachable.every(item => text(item.reason)), '不可达来源须登记无法调查的理由');
  const clues = rows(raw.clues, '候选线索');
  unique(clues, 'id', '候选线索');
  const byId = new Map(clues.map(clue => [clue.id, clue]));
  const files = new Map(run.sources.map(source => [source.source_id, new Map(source.files.map(file => [file.path, file]))]));
  for (const clue of clues) {
    const { id, view, source_id, path, locator, note, reason, disposition, into, owner_question, derived_from } = clue;
    verify(survey.some(row => row.view === view && row.status === 'inspected') &&
      text(source_id) && text(path) && text(locator) && text(note) && text(reason), '线索须有已调查视角、固定来源、定位和处理理由：' + id);
    const info = files.get(source_id)?.get(path);
    verify(hasLocator(info, locator), '无法在固定文件中找到线索定位文字：' + id);
    verify(text(disposition) && ['included', 'merged', 'excluded', 'pending'].includes(disposition), '线索尚未登记处置：' + id);
    verify(disposition === 'merged' ? !!byId.get(into) && into !== id && byId.get(into)?.disposition !== 'merged' : into === undefined,
      '合并线索须指向明确处置的另一条候选：' + id);
    verify(disposition === 'pending' ? text(owner_question) : owner_question === undefined, '只为待确认线索登记业务问题：' + id);
    verify(derived_from === undefined || strings(derived_from) && derived_from.every(key => byId.has(key)), '派生线索须指向登记过的原始线索：' + id);
  }
  originClues(clues as Clue[]);
  return { run_id: run.run_id, sources, views: survey, clues, unavailable_sources: unreachable };
}

async function expectedBody(root: string, scope: string, raw: Data) {
  const candidates = await pinnedCandidates(root, scope, raw.candidates_revision);
  const targets = rows(raw.targets, '应有对象');
  unique(targets, 'id', '应有对象');
  unique(targets, 'key', '应有对象');
  const included = new Set(candidates.clues.filter(clue => clue.disposition === 'included').map(clue => clue.id));
  verify(targets.every(target => text(target.kind) && objectKinds.has(target.kind) && text(target.id) &&
    target.id.startsWith(target.kind + '_') && text(target.clue_id) && included.has(target.clue_id)), '应有对象须固定对象编号、类型、业务键及纳入的原始候选');
  verify([...included].every(id => targets.some(target => target.clue_id === id)), '每项纳入候选须至少登记一个应有对象');
  return { candidates_revision: candidates.revision, candidates_digest: candidates.digest, targets };
}

async function questionsBody(root: string, scope: string, raw: Data) {
  const expected = await pinnedExpected(root, scope, raw.expected_revision);
  const candidates = await pinnedCandidates(root, scope, expected.candidates_revision, expected.candidates_digest);
  const keys = new Set(expected.targets.map(target => target.key));
  const clues = new Set(candidates.clues.map(clue => clue.id));
  const questions = rows(raw.questions, '能力问题');
  unique(questions, 'id', '能力问题');
  for (const item of questions) {
    verify(number(item.revision) && text(item.domain) && text(item.role) && text(item.prompt) && text(item.expected) &&
      strings(item.target_keys) && item.target_keys.length && item.target_keys.every(key => keys.has(key)) &&
      strings(item.required_clues) && item.required_clues.length && item.required_clues.every(id => clues.has(id)) &&
      strings(item.prerequisites) && strings(item.forbidden_inferences) && strings(item.variants) &&
      object(item.model_versions) && Object.keys(item.model_versions).length && Object.values(item.model_versions).every(text),
    '能力问题须填写业务条件、期望、所需原始线索、固定模型版本及禁止推断：' + item.id);
    if (item.checks === undefined) continue;
    const variants = ['base', ...(item.variants as string[])];
    verify(object(item.checks) && new Set(variants).size === variants.length && Object.keys(item.checks).length === variants.length &&
      variants.every(variant => {
        const check = (item.checks as Data)[variant];
        return object(check) && Object.keys(check).length === 2 && object(check.judgment) && Object.keys(check.judgment).length > 0 &&
          strings(check.required_clues) && check.required_clues.length > 0 && check.required_clues.every(id =>
            candidates.clues.some(clue => clue.id === id && !clue.derived_from?.length));
      }) && digest([...((item.checks.base as QuestionCheck).required_clues)].sort()) === digest([...(item.required_clues as string[])].sort()),
    '能力问题及每个变体须固定结构化结论和直接引用的原始线索：' + item.id);
  }
  return { expected_revision: expected.revision, expected_digest: expected.digest, questions };
}

export async function saveInventory(root: string, kind: string, raw: unknown) {
  verify(kindName(kind) && object(raw) && text(raw.scope) && (raw.base_digest === null || hash(raw.base_digest)), '须提供盘点类别、范围编号与基础摘要');
  const scope = raw.scope;
  const previous = await readRevision(root, scope, kind);
  verify(raw.base_digest === (previous?.digest ?? null), '基础修订已变化，请读回盘点清单后重新核对');
  const data = kind === 'candidates' ? await candidatesBody(root, raw)
    : kind === 'expected' ? await expectedBody(root, scope, raw) : await questionsBody(root, scope, raw);
  const body = { schema_version: '1.0', kind, scope, revision: (previous?.revision ?? 0) + 1, base_digest: raw.base_digest, ...data };
  const saved = { ...body, digest: digest(body) };
  const target = join(await shelf(root, scope, kind), String(body.revision).padStart(16, '0') + '.json');
  if (!await writeJsonOnce(root, target, saved)) {
    const concurrent = await readRevision(root, scope, kind, body.revision);
    verify(concurrent?.digest === saved.digest, '盘点修订已被并发更新，请读回后重新核对');
  }
  return saved;
}

export async function readInventory(root: string, kind: string, scope: string, revision?: string) {
  verify(kindName(kind), '盘点类别必须是 candidates、expected 或 questions');
  const saved = await readRevision(root, scope, kind, revisionNumber(revision));
  verify(saved, '尚未登记该范围的盘点修订');
  return saved;
}

function metric(numerator: number, denominator: number) {
  return { numerator, denominator, ratio: denominator ? numerator / denominator : null };
}

export async function auditInventory(root: string, scope: string, raw: unknown, revision?: string) {
  const questions = await readInventory(root, 'questions', scope, revision) as unknown as Questions;
  const expected = await pinnedExpected(root, scope, questions.expected_revision, questions.expected_digest);
  const candidates = await pinnedCandidates(root, scope, expected.candidates_revision, expected.candidates_digest);
  let stale = false;
  if (revision === undefined) {
    const [latestCandidates, latestExpected] = await Promise.all([
      readRevision(root, scope, 'candidates'), readRevision(root, scope, 'expected'),
    ]);
    stale = latestCandidates?.digest !== candidates.digest || latestExpected?.digest !== expected.digest;
  }
  verify(object(raw) && raw.schema_version === '2.0' && Array.isArray(raw.records) && Array.isArray(raw.inventory) && Array.isArray(raw.domains),
    '请提供要对账的 2.0 知识候选，空清单也须显式登记');
  const validation = await validateKnowledge(root, raw);
  const found = new Map<string, { data: Data; location: string }[]>();
  for (const [index, record] of raw.records.entries()) {
    if (object(record) && text(record.id)) {
      const matches = found.get(record.id) ?? [];
      matches.push({ data: record, location: '/records/' + index });
      found.set(record.id, matches);
    }
  }
  const uncovered = expected.targets.flatMap(target => {
    const matches = found.get(target.id) ?? [];
    const first = matches[0];
    let code: string | undefined;
    if (!first) code = 'MISSING_TARGET';
    else if (matches.length > 1) code = 'DUPLICATE_ID';
    else if (!text(first.data.kind)) code = 'MISSING_TYPE';
    else if (first.data.kind !== target.kind) code = 'INVALID_TYPE';
    else if (target.kind === 'claim' && first.data.key !== target.key) code = 'INVENTORY_MISMATCH';
    else if (first.data.lifecycle !== 'active') code = 'INACTIVE_TARGET';
    else if (!validation.records.has(target.id) || validation.diagnostics.some(issue =>
      issue.target === target.id || issue.target === target.key || issue.affected_claims?.includes(target.id) ||
      issue.location === first.location || issue.location.startsWith(first.location + '/'))) code = 'INVALID_TARGET';
    return code ? [{ ...target, code }] : [];
  });
  const groups = candidates.clues.filter(clue => clue.disposition !== 'merged').map(clue => ({
    ...clue, merged: candidates.clues.filter(item => item.into === clue.id).map(item => item.id),
  }));
  const originals = originClues(candidates.clues);
  const originalLocations = new Map(candidates.clues.filter(clue => !clue.derived_from?.length)
    .map(clue => [clue.id, JSON.stringify([clue.source_id, clue.path, clue.locator])]));
  const pending = groups.filter(item => item.disposition === 'pending');
  const included = groups.filter(item => item.disposition === 'included');
  const missing = new Set(uncovered.map(target => target.clue_id));
  const sourceGaps = new Map<string, string[]>(candidates.unavailable_sources.map(gap => [gap.source_id, [gap.reason]]));
  const recoveredFiles = new Map<string, Map<string, SnapshotFile>>();
  function gap(source: string, reason: string) {
    sourceGaps.set(source, [...new Set([...(sourceGaps.get(source) ?? []), reason])]);
  }
  try {
    const run = await readRun(root, candidates.run_id);
    const pins = new Map((run.task.source_vector ?? []).map(({ origin_uri: _location, ...pin }) => [pin.source_id, digest(pin)]));
    for (const fixed of candidates.sources) {
      const source = pins.get(fixed.source_id) === digest(fixed) ? run.sources.find(item => item.source_id === fixed.source_id) : undefined;
      if (!source) gap(fixed.source_id, '固定来源版本无法取回');
      else {
        recoveredFiles.set(source.source_id, new Map(source.files.map(file => [file.path, file])));
        for (const item of source.unavailable ?? []) gap(source.source_id, item.path + '：' + item.reason);
        for (const item of run.diagnostics.filter(item => item.code === 'source_content_unavailable' && item.location === source.source_id)) {
          gap(source.source_id, item.file + '：固定正文无法恢复');
        }
        for (const file of source.files) if (file.uncovered?.length) gap(source.source_id, file.path + '：固定正文只覆盖部分区间');
      }
    }
  } catch {
    for (const source of candidates.sources) gap(source.source_id, '固定任务清单无法取回');
  }
  const missingOriginals = new Set(candidates.clues.filter(clue => originalLocations.has(clue.id) &&
    !hasLocator(recoveredFiles.get(clue.source_id)?.get(clue.path), clue.locator)).map(clue => clue.id));
  const unavailable_clues = candidates.clues.flatMap(clue => {
    const missingIds = [...originals.get(clue.id)!].filter(id => missingOriginals.has(id));
    return missingIds.length ? [{ id: clue.id, originals: missingIds }] : [];
  });
  return {
    status: 'completed', scope, stale,
    revisions: { candidates: candidates.revision, expected: expected.revision, questions: questions.revision },
    digests: { candidates: candidates.digest, expected: expected.digest, questions: questions.digest, knowledge: digest(raw) },
    coverage: metric(included.length - missing.size, included.length),
    uncovered_candidates: metric(missing.size, included.length),
    uncovered_targets: metric(uncovered.length, expected.targets.length),
    pending_candidates: metric(pending.length, groups.length),
    unreachable_sources: metric(sourceGaps.size, new Set([...candidates.sources.map(source => source.source_id), ...sourceGaps.keys()]).size),
    ability_questions: { expected: questions.questions.length, executed: 0 },
    groups: groups.map(group => ({
      id: group.id, disposition: group.disposition, reason: group.reason, clues: [group.id, ...group.merged],
      root_count: new Set([group.id, ...group.merged].flatMap(id => [...originals.get(id)!].map(original => originalLocations.get(original)))).size,
    })),
    unavailable: [...sourceGaps].map(([source_id, reasons]) => ({ source_id, reasons })),
    unavailable_clues,
    views: candidates.views,
    uncovered,
    business_questions: pending.map(item => ({ id: item.id, question: item.owner_question, reason: item.reason, clues: [item.id, ...item.merged] })),
    knowledge_diagnostics: validation.diagnostics,
  };
}
