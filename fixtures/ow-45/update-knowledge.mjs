import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [entry, source, receiptFile] = process.argv.slice(2).map(value => resolve(value));
assert.ok(entry && source && receiptFile, '请传入候选 CLI、干净的桌面副本、桌面验收收据。');
const desktop = JSON.parse(readFileSync(receiptFile, 'utf8'));
assert.equal(desktop.initial, '近 7 天');
assert.match(desktop.todayLabel, /^今天/);
assert.equal(desktop.share.dialog, '分享用量');
assert.equal(desktop.project.total, 110);
assert.equal(desktop.group.total, 219);
assert.equal(desktop.groupToday.total, 110);

const root = mkdtempSync(join(tmpdir(), 'ow45-knowledge-'));
const inputs = join(root, '.product-docs/inputs');
mkdirSync(inputs, { recursive: true });
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
write(join(root, 'product-docs.config.json'), { schema_version: '1.0', docs_dir: 'docs/product', sources: [{ path: source }] });
const git = spawnSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
assert.equal(git.status, 0, git.stderr);
assert.equal(git.stdout.trim(), '9506d8be5204f72fc89eae5f5e238d357f90442f');
const clean = spawnSync('git', ['-C', source, 'status', '--porcelain'], { encoding: 'utf8' });
assert.equal(clean.status, 0, clean.stderr);
assert.equal(clean.stdout.trim(), '', '固定来源不能含试验入口或工作区修改');

function cli(...args) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
const run = cli('run', 'create');
const source_id = run.source.source_id;
const scope = 'usage-ledger';
const screen = 'src/renderer/features/usage-ledger/UsageLedgerScreen.tsx';
const clues = [
  { id: 'share', view: 'menu', path: screen, locator: '分享当前范围', note: '已实测打开和关闭分享用量', disposition: 'included', reason: '当前窗口提供分享入口' },
  { id: 'export', view: 'menu', path: screen, locator: '导出当前范围', note: '项目与分组各自导出文件并读回', disposition: 'included', reason: '在两个范围分别操作' },
  { id: 'old-date', view: 'requirement', path: 'docs/PRD.md', locator: '每次打开窗口默认今天、全部项目', note: '旧 PRD 写今天，实际窗口是近 7 天', disposition: 'pending', reason: '冻结需求和当前窗口冲突', owner_question: '打开账本时，应默认今天还是近 7 天？' },
  { id: 'current-date', view: 'configuration', path: 'src/renderer/features/usage-ledger/date-range.ts', locator: '实时账本默认展示近 7 天（含今天）', note: '实现与当前窗口一致', disposition: 'merged', reason: '同一个启动日期冲突', into: 'old-date' },
].map(clue => ({ source_id, ...clue }));
const views = [
  ['menu', '核对分享、导出和日期控件'], ['permission', '固定项目的个人使用场景，测试角色为本机桌面操作者'],
  ['interface', '核对报表 IPC 与实际已知范围'], ['configuration', '核对默认日期及依赖锁'],
  ['background', '核对后台刷新边界；样本库不扫描用户记录'], ['test', '核对产品导出检查入口与实际工作簿'],
  ['requirement', '保留原 PRD 的今天约定'], ['runtime', '核对隔离 Electron 窗口与真实文件'],
].map(([view, reason]) => ({ view, status: 'inspected', reason }));
function save(kind, data) {
  write(join(inputs, 'inventory.json'), { scope, base_digest: null, ...data });
  return cli('inventory', 'save', kind);
}
const candidate = save('candidates', { run_id: run.run_id, views, clues, unavailable_sources: [] });
const targets = [
  { id: 'action_94e2b8cb-fc5c-45b8-a3ef-ce4b242a7463', key: 'share-current', clue_id: 'share', name: '分享当前范围' },
  { id: 'action_3c6cb761-984c-4693-b143-9fc5f592c34d', key: 'export-current', clue_id: 'export', name: '导出当前范围' },
].map(target => ({ ...target, kind: 'action' }));
const expected = save('expected', { candidates_revision: candidate.revision, targets: targets.map(({ name, ...target }) => target) });
const questions = save('questions', { expected_revision: expected.revision, questions: [] });
const records = targets.map(({ name, id, kind }) => ({ schema_version: '2.0', id, kind, name, revision: 1, lifecycle: 'active' }));
const sources = { [source_id]: run.source.snapshot_id ?? run.source.version };
assert.ok(Object.values(sources)[0], '固定来源没有版本');
const document = (text) => '# 用量账本\n\n<!-- product-docs:begin usage -->\n' + text + '\n<!-- product-docs:end usage -->\n';
const prior = document('旧 PRD 约定打开窗口默认「今天」，可导出当前范围。');
const updated = document('旧 PRD 约定打开窗口默认「今天」。v1.0.15 实测打开「近 7 天」，可手动选「今天」。默认日期待产品确认。\n\n「分享当前范围」可打开「分享用量」窗口。\n\n项目与分组分别导出。在隔离样本中，近 7 天项目总量 110，分组 219。同一分组选「今天」后为 110。\n\n' +
  `本轮操作时间 ${desktop.timestamp}。项目工作簿摘要 ${desktop.project.sha256}，分组工作簿摘要 ${desktop.group.sha256}。`);
const initial = {
  schema_version: '2.0', project_id: 'project_83752419-d383-4212-bac9-801b82591343', base_digest: null,
  domains: [], inventory: [], records: [records[1]], submission_id: 'old-usage-summary', dependencies: [],
  scopes: [{ id: scope, inventory_revision: `inventory-${candidate.revision}`, sources, completeness: 'partial', pending: ['默认日期待确认', '分享未覆盖'] }],
  documents: [{ id: 'usage', draft_path: null, proposed: prior }],
};
const put = input => write(join(inputs, 'knowledge.json'), input);
const audit = () => cli('inventory', 'audit', scope, String(questions.revision));
put(initial);
const missing = audit();
assert.deepEqual(missing.coverage, { numerator: 1, denominator: 2, ratio: 0.5 });
assert.ok(missing.uncovered.some(item => item.key === 'share-current' && item.code === 'MISSING_TARGET'));
assert.equal(cli('knowledge', 'submit').status, 'prepared');
const old = cli('knowledge', 'publish', initial.submission_id);

const draft = prior + '\n操作员补充：导出前核对范围。\n';
writeFileSync(join(root, 'usage.md'), draft);
const next = { ...initial, base_digest: old.digest, submission_id: 'ow45-desktop-recheck', records,
  scopes: [{ ...initial.scopes[0], pending: ['默认日期待确认', '原生保存对话框与分享发送未验'] }],
  documents: [{ id: 'usage', draft_path: 'usage.md', proposed: updated }],
};
put(next);
const complete = audit();
assert.deepEqual(complete.coverage, { numerator: 2, denominator: 2, ratio: 1 });
assert.deepEqual(complete.business_questions.map(question => question.id), ['old-date']);
const review = cli('knowledge', 'submit');
assert.equal(review.status, 'prepared');
assert.equal(cli('knowledge', 'read').digest, old.digest);
assert.equal(review.diff.documents[0].merged, updated + '\n操作员补充：导出前核对范围。\n');
const saved = cli('knowledge', 'publish', next.submission_id);
const current = cli('knowledge', 'read');
assert.equal(current.revision, 2);
assert.equal(current.digest, saved.digest);
assert.deepEqual(current.scopes[0].pending, next.scopes[0].pending);
assert.equal(current.scopes[0].completeness, 'partial');
assert.equal(current.documents[0].markdown, review.diff.documents[0].merged);
assert.equal(readFileSync(join(root, 'usage.md'), 'utf8'), draft);
assert.equal(cli('knowledge', 'recover', next.submission_id, 'resume').digest, current.digest);
console.log(JSON.stringify({ root, sourceSnapshot: Object.values(sources)[0], inventories: [candidate, expected, questions].map(book => ({ revision: book.revision, digest: book.digest })),
  before: { digest: old.digest, coverage: missing.coverage }, after: { digest: current.digest, coverage: complete.coverage, pending: current.scopes[0].pending },
  diff: { updatedDocument: current.documents[0].id, addedAction: '分享当前范围', unchangedDraft: true, resumeSameDigest: true,
    previousPending: initial.scopes[0].pending, projectDigest: desktop.project.sha256, groupDigest: desktop.group.sha256 },
  businessQuestions: complete.business_questions.map(question => question.id) }));
