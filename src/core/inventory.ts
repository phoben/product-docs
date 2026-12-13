import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ByteRange, SnapshotFile } from '../adapters/sources/selection.ts';
import { digest, object, validateKnowledge } from '../schema/knowledge.ts';
import { workflowKinds } from '../schema/workflow.ts';
import { documentationDirectory } from './config.ts';
import { auditOperationTemplate, freezeOperationTemplate, validCheck, type CheckStage, type OperationKind } from './inventory-template.ts';
import { canonicalProjectPath } from './paths.ts';
import { readOptional, validSubmissionId, writeJsonOnce } from './knowledge/transaction.ts';
import { readRun } from './runs.ts';

const routes = ['entry', 'write'] as const;
type Route = typeof routes[number];
const kinds = ['candidates', 'expected', 'questions', ...routes] as const;
type Kind = typeof kinds[number];
const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'] as const;
const objectKinds = new Set<string>(['action', 'claim', 'evidence', ...workflowKinds]);
type Data = Record<string, unknown>;
type Revision = { schema_version: '1.0'; kind: Kind; scope: string; revision: number; base_digest: string | null; digest: string };
type Original = { source_id: string; path: string; locator: string; file_sha256: string };
const surveyStates = ['inspected', 'unreachable', 'uninvestigated', 'permission_limited', 'not_applicable'] as const;
type Survey = {
  view: string; status: typeof surveyStates[number]; reason: string;
  evidence?: Original; recheck?: string;
};
const dimensions = ['entry', 'submit', 'requirement', 'implementation', 'persistence', 'rejection', 'transaction'] as const;
type RouteClue = Original & {
  id: string; view: string; note: string; goal: string; object: string; action: string; phase: string;
  dimension: typeof dimensions[number];
  operation_kind?: OperationKind; check?: CheckStage; applicability?: 'not_applicable';
};
type Pin = { revision: number; digest: string };
type Truncation = { source_id: string; path: string; ranges: ByteRange[] };
type RouteRevision = Revision & {
  run_id: string; sources: SourcePin[]; views: Survey[]; clues: RouteClue[];
  unavailable_sources: SourceGap[]; truncated: Truncation[];
};
type FrozenClue = Clue & RouteClue & { route: Route; recheck?: string };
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
  routes?: Record<Route, Pin>;
  operation_template?: ReturnType<typeof freezeOperationTemplate>;
};
export type Target = { id: string; key: string; kind: string; clue_id: string };
export type QuestionCheck = { judgment: Data; required_clues: string[] };
export type ReviewQuestion = { id: string; target_keys: string[]; model_versions: Record<string, string>;
  checks: Record<string, QuestionCheck>; relation_check?: {
    action: string; phase: string; conditions: Data; expected: { id: string; conditions: Data }[];
  } };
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

function isRoute(kind: Kind): kind is Route {
  return kind === 'entry' || kind === 'write';
}

function onlyFields(value: Data, fields: string, label: string) {
  const allowed = fields.split(' ');
  verify(Object.keys(value).every(key => allowed.includes(key)), label + '含有未登记的字段');
}

function filesBySource(run: Awaited<ReturnType<typeof readRun>>) {
  return new Map(run.sources.map(source => [source.source_id, new Map(source.files.map(file => [file.path, file]))]));
}

function sourcePins(run: Awaited<ReturnType<typeof readRun>>) {
  return (run.task.source_vector ?? []).map(({ origin_uri: _location, ...pin }) => pin);
}

function knowledgeExport(file: SnapshotFile) {
  if (!file.content?.trimStart().startsWith('{')) return false;
  try {
    const data: unknown = JSON.parse(file.content);
    return object(data) && data.schema_version === '2.0' &&
      (Array.isArray(data.records) && Array.isArray(data.inventory) || text(data.kind) && objectKinds.has(data.kind) && text(data.id));
  } catch { return false; }
}

function pinOriginal(value: Data, files: ReturnType<typeof filesBySource>): Original {
  const { source_id, path, locator } = value;
  verify(text(source_id) && text(path) && text(locator), '须登记独立原件的来源、相对路径和定位文字');
  const file = files.get(source_id)?.get(path);
  verify(file && hasLocator(file, locator), '无法在固定文件中找到线索定位文字：' + path);
  verify(!knowledgeExport(file), '待审知识结论不能作为应检清单的原件');
  return { source_id, path, locator, file_sha256: file.hash };
}

async function routeBody(root: string, route: Route, raw: Data) {
  onlyFields(raw, 'scope base_digest run_id views clues unavailable_sources model_versions', '调查输入');
  verify(text(raw.run_id), '调查须指定固定来源的任务编号');
  const models = raw.model_versions;
  verify(models === undefined || object(models) && Object.values(models).every(text), '须填写调查所用模型的固定版本');
  const run = await readRun(root, raw.run_id);
  const files = filesBySource(run);
  const survey = rows(raw.views, '调查视角');
  unique(survey, 'view', '调查视角');
  verify(survey.length === views.length && views.every(view => survey.some(row => row.view === view)),
    '须逐项说明八个调查视角的结果和理由');
  const reviewedViews = survey.map(row => {
    const { view, status, reason, recheck, evidence } = row;
    onlyFields(row, 'view status reason recheck evidence', '调查视角');
    verify(text(reason) && surveyStates.some(value => value === status),
      '视角须填写调查状态和理由');
    if (status === 'not_applicable') {
      verify(object(evidence) && text(recheck), '不适用须提供固定原件及复核条件');
      onlyFields(evidence, 'source_id path locator', '不适用原件');
      return { view, status, reason, recheck, evidence: pinOriginal(evidence, files) };
    }
    verify(evidence === undefined && recheck === undefined, '仅不适用视角填写排除原件和复核条件');
    return { view, status, reason };
  }) as Survey[];
  const clues = rows(raw.clues, '调查线索');
  unique(clues, 'id', '调查线索');
  const pinnedClues = clues.map(clue => {
    onlyFields(clue, 'id view source_id path locator note goal object action phase dimension operation_kind check applicability', '调查线索');
    const { id, view, note, goal, object: subject, action, phase, dimension, operation_kind, check, applicability } = clue;
    verify(survey.some(row => row.view === view && row.status === 'inspected') &&
      [note, goal, subject, action, phase].every(text) && dimensions.some(value => value === dimension),
    '线索须来自已调查视角，并登记目标、对象、动作、阶段和维度：' + id);
    verify(route === 'entry' || !['entry', 'submit'].some(value => value === dimension), '入口线索须由入口路线冻结');
    verify(operation_kind === undefined || operation_kind === 'write' || operation_kind === 'read' && !['submit', 'persistence'].includes(String(dimension)),
      '提交或持久化线索属于写操作，操作类型须为 read 或 write');
    verify(check === undefined || validCheck(check, operation_kind), '操作模板阶段与操作类型不符');
    verify(applicability === undefined || applicability === 'not_applicable' && check !== undefined,
      '不适用原件须指明核查阶段');
    return { id, view, note, goal, object: subject, action, phase, dimension,
      ...(operation_kind ? { operation_kind } : {}), ...(check ? { check } : {}), ...(applicability ? { applicability } : {}),
      ...pinOriginal(clue, files) } as RouteClue;
  });
  const unavailable = rows(raw.unavailable_sources, '不可达来源');
  unique(unavailable, 'source_id', '不可达来源');
  for (const row of unavailable) {
    onlyFields(row, 'source_id reason', '不可达来源');
    verify(text(row.reason), '不可达来源须登记无法调查的理由');
  }
  const truncated = run.sources.flatMap(({ source_id, files }) => files.flatMap(({ path, uncovered }) =>
    uncovered?.length ? [{ source_id, path, ranges: uncovered }] : []));
  return { run_id: run.run_id, sources: sourcePins(run), views: reviewedViews, clues: pinnedClues,
    unavailable_sources: unavailable, truncated, model_versions: models ?? {},
    ...(run.impact_baseline?.checked_at ? { captured_at: run.impact_baseline.checked_at } : {}) };
}

async function pinnedRoute(root: string, scope: string, route: Route, pin: unknown) {
  verify(object(pin) && number(pin.revision) && hash(pin.digest), '须固定两路调查的修订号和摘要');
  onlyFields(pin, 'revision digest', '调查修订');
  const saved = await readRevision(root, scope, route, pin.revision);
  verify(saved && pin.digest === saved.digest, '调查修订不存在或摘要不一致：' + route);
  return saved as RouteRevision;
}

function phaseKey(clue: RouteClue) {
  return JSON.stringify([clue.goal, clue.object, clue.action, clue.phase]);
}

const writeDimensions = new Set(['persistence', 'rejection', 'transaction', 'implementation']);

function unpairedClues(clues: FrozenClue[]) {
  const dispositions = new Map(clues.map(clue => [clue.id, clue.disposition]));
  const applicable = clues.filter(clue => dispositions.get(clue.into ?? clue.id) !== 'excluded');
  const entries = applicable.filter(clue => clue.route === 'entry' && clue.dimension === 'submit');
  const writes = applicable.filter(clue => clue.route === 'write' && writeDimensions.has(clue.dimension));
  const direct = (clue: FrozenClue) => !clue.derived_from?.length && dispositions.get(clue.into ?? clue.id) === 'included';
  const pairs = (items: FrozenClue[]) => {
    const indexed = new Map<string, Set<string>>();
    for (const clue of items.filter(direct)) {
      const phase = phaseKey(clue);
      const originals = indexed.get(phase) ?? new Set();
      originals.add(JSON.stringify([clue.file_sha256, clue.locator]));
      indexed.set(phase, originals);
    }
    return indexed;
  };
  const missing = (items: FrozenClue[], opposite: ReturnType<typeof pairs>, code: string) =>
    items.flatMap(clue => {
      const matches = opposite.get(phaseKey(clue));
      return matches && matches.size > Number(matches.has(JSON.stringify([clue.file_sha256, clue.locator])))
        ? [] : [{ clue_id: clue.id, code }];
    });
  return {
    submit_found: entries.some(direct),
    unpaired: [...missing(entries, pairs(writes), 'WRITE_PATH_MISSING'), ...missing(writes, pairs(entries), 'ENTRY_PATH_MISSING')],
  };
}

async function mergeRoutes(root: string, scope: string, raw: Data) {
  onlyFields(raw, 'scope base_digest routes reviewer decisions', '候选归并');
  verify(object(raw.routes) && text(raw.reviewer), '须登记两路调查修订和审核者');
  onlyFields(raw.routes, 'entry write', '调查路线');
  const [entry, write] = await Promise.all(routes.map(route => pinnedRoute(root, scope, route, (raw.routes as Data)[route])));
  verify(entry.run_id === write.run_id && digest(entry.sources) === digest(write.sources), '两路调查须使用同一固定任务和来源版本');
  const indexed = new Map([...entry.clues, ...write.clues].map(clue => [clue.id, clue]));
  verify(indexed.size === entry.clues.length + write.clues.length, '两路调查线索编号不能重复');
  const decisions = rows(raw.decisions, '归并决定');
  unique(decisions, 'id', '归并决定');
  verify(decisions.length === indexed.size && decisions.every(row => text(row.id) && indexed.has(row.id)), '须逐一处置两路已冻结的线索');
  for (const row of decisions) {
    onlyFields(row, 'id reason disposition into owner_question derived_from recheck', '归并决定');
    const clue = indexed.get(row.id as string)!;
    const target = indexed.get(row.into as string);
    verify(row.disposition !== 'merged' || target && phaseKey(target) === phaseKey(clue), '只可归并同一目标、对象、动作和阶段的线索');
    verify(row.derived_from === undefined || row.disposition === 'merged' && strings(row.derived_from) && row.derived_from.length,
      '转述须归入原件所在的候选，不能另立应检项');
    verify(row.disposition === 'excluded' ? text(row.recheck) && row.derived_from === undefined : row.recheck === undefined,
      '排除须有直接原件、理由及复核条件');
    verify(clue.applicability !== 'not_applicable' || row.disposition === 'excluded', '不适用原件须按排除处置并登记复核条件');
  }
  const combinedViews = entry.views.map(view => view.status === 'inspected' ? view : write.views.find(item => item.view === view.view) ?? view);
  const decisionsById = new Map(decisions.map(row => [row.id, row]));
  const merged = [...entry.clues.map(clue => ({ ...clue, route: 'entry' })), ...write.clues.map(clue => ({ ...clue, route: 'write' }))]
    .map(clue => ({ ...clue, ...decisionsById.get(clue.id) })) as FrozenClue[];
  const unavailable = new Map<string, Set<string>>();
  for (const gap of [...entry.unavailable_sources, ...write.unavailable_sources]) {
    const reasons = unavailable.get(gap.source_id) ?? new Set();
    reasons.add(gap.reason);
    unavailable.set(gap.source_id, reasons);
  }
  const data = await candidatesBody(root, {
    run_id: entry.run_id, views: combinedViews, clues: merged,
    unavailable_sources: [...unavailable].map(([source_id, reasons]) => ({ source_id, reason: [...reasons].join('；') })),
  }, true);
  verify(digest(data.sources) === digest(entry.sources), '归并任务的来源版本已变化');
  const originals = originClues(merged);
  const groups = new Map(merged.map(clue => [clue.id, clue.into ?? clue.id]));
  const originalGroups = new Map<string, string>();
  for (const clue of merged) {
    const group = groups.get(clue.id)!;
    verify([...originals.get(clue.id)!].every(id => groups.get(id) === group), '转述须归入原件所在的候选：' + clue.id);
    if (clue.derived_from?.length || clue.disposition === 'excluded') continue;
    const key = JSON.stringify([phaseKey(clue), clue.file_sha256, clue.locator]);
    verify(!originalGroups.has(key) || originalGroups.get(key) === group, '同阶段同一原件不能重复登记应检候选：' + clue.id);
    originalGroups.set(key, group);
  }
  return { ...data, routes: raw.routes, reviewer: raw.reviewer, operation_template: freezeOperationTemplate(merged) };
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

async function candidatesBody(root: string, raw: Data, frozenRoutes = false) {
  verify(text(raw.run_id), '候选清单必须指定固定来源的任务编号');
  const run = await readRun(root, raw.run_id);
  // 盘点记录只携带可移交的固定版本，避免输出本机来源路径和远程地址。
  const sources = sourcePins(run);
  const survey = rows(raw.views, '调查视角');
  unique(survey, 'view', '调查视角');
  verify(views.every(view => survey.some(row => row.view === view)) && survey.every(row =>
    validSubmissionId(row.view) && text(row.status) && (frozenRoutes ? surveyStates.some(status => status === row.status) :
      ['inspected', 'unreachable', 'not_applicable'].includes(row.status)) && text(row.reason)),
  '须逐项说明八个调查视角的结果和理由');
  const unreachable = rows(raw.unavailable_sources, '不可达来源');
  unique(unreachable, 'source_id', '不可达来源');
  verify(unreachable.every(item => text(item.reason)), '不可达来源须登记无法调查的理由');
  const clues = rows(raw.clues, '候选线索');
  unique(clues, 'id', '候选线索');
  const byId = new Map(clues.map(clue => [clue.id, clue]));
  const files = filesBySource(run);
  for (const clue of clues) {
    const { id, view, source_id, path, locator, note, reason, disposition, into, owner_question, derived_from } = clue;
    verify(survey.some(row => row.view === view && row.status === 'inspected') &&
      text(source_id) && text(path) && text(locator) && text(note) && text(reason), '线索须有已调查视角、固定来源、定位和处理理由：' + id);
    const info = files.get(source_id)?.get(path);
    verify(hasLocator(info, locator) && (!frozenRoutes || info?.hash === clue.file_sha256), '无法在固定文件中找到线索定位文字或摘要不一致：' + id);
    verify(frozenRoutes || !info || !knowledgeExport(info), '待审知识结论不能作为应检清单的原件');
    verify(text(disposition) && ['included', 'merged', 'excluded', 'pending'].includes(disposition), '线索尚未登记处置：' + id);
    verify(disposition === 'merged' ? !!byId.get(into) && into !== id && byId.get(into)?.disposition !== 'merged' : into === undefined,
      '合并线索须指向明确处置的另一条候选：' + id);
    verify(disposition === 'pending' ? text(owner_question) : owner_question === undefined, '只为待确认线索登记业务问题：' + id);
    verify(derived_from === undefined || strings(derived_from) && derived_from.every(key => byId.has(key)), '派生线索须指向登记过的原始线索：' + id);
  }
  if (!frozenRoutes) originClues(clues as Clue[]);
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
    if (item.relation_check !== undefined) {
      const path = item.relation_check;
      verify(object(path) && text(path.action) && text(path.phase) && object(path.conditions) &&
        expected.targets.some(target => target.kind === 'action' && target.id === path.action &&
          (item.target_keys as string[]).includes(target.key)) &&
        Array.isArray(path.expected) && path.expected.length > 0 && path.expected.every(check =>
          object(check) && text(check.id) && object(check.conditions)) &&
        new Set(path.expected.map(check => digest(check))).size === path.expected.length,
      '必要关系检查须固定本题动作、起始阶段、条件和独立应检项：' + item.id);
    }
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
  if (kind === 'candidates' && raw.routes === undefined) {
    const frozen = await Promise.all(routes.map(route => readRevision(root, scope, route)));
    verify(!previous?.routes && !frozen.some(Boolean), '已有调查修订，须归并两路固定线索');
  }
  const data = isRoute(kind) ? await routeBody(root, kind, raw)
    : kind === 'candidates' ? await (raw.routes === undefined ? candidatesBody(root, raw) : mergeRoutes(root, scope, raw))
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
  verify(kindName(kind), '盘点类别必须是 entry、write、candidates、expected 或 questions');
  const saved = await readRevision(root, scope, kind, revisionNumber(revision));
  verify(saved, '尚未登记该范围的盘点修订');
  return saved;
}

function metric(numerator: number, denominator: number) {
  return { numerator, denominator, ratio: denominator ? numerator / denominator : null };
}

export async function auditInventory(root: string, scope: string, raw: unknown, revision?: string, selection?: {
  targets: readonly string[]; pending: readonly string[];
}) {
  const questions = await readInventory(root, 'questions', scope, revision) as unknown as Questions;
  const expected = await pinnedExpected(root, scope, questions.expected_revision, questions.expected_digest);
  const candidates = await pinnedCandidates(root, scope, expected.candidates_revision, expected.candidates_digest);
  const frozenRoutes = candidates.routes;
  const frozen = frozenRoutes && await Promise.all(routes.map(route => pinnedRoute(root, scope, route, frozenRoutes[route])));
  const cluesById = new Map(candidates.clues.map(clue => [clue.id, clue as Clue & Partial<RouteClue>]));
  let stale = false;
  if (revision === undefined) {
    const [latestCandidates, latestExpected] = await Promise.all([
      readRevision(root, scope, 'candidates'), readRevision(root, scope, 'expected'),
    ]);
    stale = latestCandidates?.digest !== candidates.digest || latestExpected?.digest !== expected.digest;
    if (frozenRoutes) {
      const latestRoutes = await Promise.all(routes.map(route => readRevision(root, scope, route)));
      stale ||= routes.some((route, index) => latestRoutes[index]?.digest !== frozenRoutes[route].digest);
    }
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
    if (!code) return [];
    const clue = cluesById.get(target.clue_id);
    return [{ ...target, code, ...(frozen && clue ? {
      goal: clue.goal, object: clue.object, action: clue.action, phase: clue.phase,
    } : {}) }];
  });
  const groups = candidates.clues.filter(clue => clue.disposition !== 'merged').map(clue => ({
    ...clue, merged: candidates.clues.filter(item => item.into === clue.id).map(item => item.id),
  }));
  const originals = originClues(candidates.clues);
  const originalLocations = new Map(candidates.clues.filter(clue => !clue.derived_from?.length)
    .map(clue => [clue.id, JSON.stringify([cluesById.get(clue.id)?.file_sha256 ?? [clue.source_id, clue.path], clue.locator])]));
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
        if (!frozen) for (const file of source.files) if (file.uncovered?.length) gap(source.source_id, file.path + '：固定正文只覆盖部分区间');
      }
    }
  } catch {
    for (const source of candidates.sources) gap(source.source_id, '固定任务清单无法取回');
  }
  function originalAvailable({ source_id, path, locator, file_sha256 }: Omit<Original, 'file_sha256'> & { file_sha256?: string }) {
    const file = recoveredFiles.get(source_id)?.get(path);
    return (!file_sha256 || file?.hash === file_sha256) && hasLocator(file, locator);
  }
  const missingOriginals = new Set([...cluesById.values()].filter(clue => (frozen || originalLocations.has(clue.id)) &&
    !originalAvailable(clue)).map(clue => clue.id));
  const unavailable_clues = candidates.clues.flatMap(clue => {
    const missingIds = [...originals.get(clue.id)!].filter(id => missingOriginals.has(id));
    if (missingOriginals.has(clue.id) && !missingIds.includes(clue.id)) missingIds.push(clue.id);
    return missingIds.length ? [{ id: clue.id, originals: missingIds }] : [];
  });
  const discovery = frozen ? (() => {
    const survey = frozen.flatMap(book => book.views.map(view => ({ ...view, route: book.kind })));
    const truncated = frozen[0].truncated;
    const omitted = survey.filter(view => view.status === 'uninvestigated');
    const unreachableViews = survey.filter(view => view.status === 'unreachable');
    const permissionLimited = survey.filter(view => view.status === 'permission_limited');
    const notApplicable = survey.filter(view => view.status === 'not_applicable' && view.evidence && originalAvailable(view.evidence));
    const operationKey = ({ goal, object, action }: Pick<RouteClue, 'goal' | 'object' | 'action'>) => JSON.stringify([goal, object, action]);
    const operationClues = candidates.clues as FrozenClue[];
    const allTargetClues = new Set([...expected.targets.map(target => target.clue_id), ...pending.map(clue => clue.id)]);
    const selectedClues = new Set([...expected.targets.filter(target => selection?.targets.includes(target.key))
      .map(target => target.clue_id), ...(selection?.pending ?? [])]);
    const selectedOperations = new Set(operationClues.filter(clue => selectedClues.has(clue.id) || selectedClues.has(clue.into ?? ''))
      .map(operationKey));
    const assignedOperations = new Set(operationClues.filter(clue => allTargetClues.has(clue.id) || allTargetClues.has(clue.into ?? ''))
      .map(operationKey));
    const selected = (key: string) => !selection || selectedOperations.has(key) || !assignedOperations.has(key);
    const relevant = operationClues.filter(clue => selected(operationKey(clue)));
    const { submit_found, unpaired } = unpairedClues(relevant);
    const sourceTemplate = candidates.operation_template;
    const operations = sourceTemplate?.operations.filter(operation => selected(operationKey(operation)));
    const template = sourceTemplate && operations && auditOperationTemplate({ ...sourceTemplate, operations }, missingOriginals, missing);
    const relation_actions = selection && operations?.filter(operation => operation.kind === 'write').map(operation => {
      const clueIds = relevant.filter(clue => operationKey(clue) === operationKey(operation))
        .map(clue => clue.into ?? clue.id);
      return { operation: operation.id, actions: expected.targets.filter(target => target.kind === 'action' &&
        selection.targets.includes(target.key) && clueIds.includes(target.clue_id)).map(target => target.id) };
    });
    const relevantIds = new Set(relevant.map(clue => clue.id));
    const unresolvedPending = selection ? pending.filter(clue => relevantIds.has(clue.id)) : pending;
    const status = !stale && expected.targets.length > 0 && (template ? template.status === 'complete' : submit_found) && !truncated.length &&
      !sourceGaps.size && !omitted.length && !unreachableViews.length && !permissionLimited.length && !unpaired.length &&
      !unresolvedPending.length && !unavailable_clues.some(clue => relevantIds.has(clue.id)) &&
      !survey.some(view => view.status === 'not_applicable' && !notApplicable.includes(view))
      ? 'surveyed' : 'unproven';
    return { status, routes: frozenRoutes, views: survey, truncated, unpaired, ...(template ? { template } : {}),
      ...(relation_actions ? { relation_actions } : {}),
      counts: { truncated: truncated.length, unreachable: sourceGaps.size, unreachable_views: unreachableViews.length,
        uninvestigated: omitted.length, permission_limited: permissionLimited.length, not_applicable: notApplicable.length } };
  })() : { status: 'unknown' };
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
    discovery,
    views: candidates.views,
    uncovered,
    business_questions: pending.map(item => ({ id: item.id, question: item.owner_question, reason: item.reason, clues: [item.id, ...item.merged] })),
    knowledge_diagnostics: validation.diagnostics,
  };
}
