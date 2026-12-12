import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFile } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import fixture from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const claim = fixture.records[2].id;
const evidence = fixture.records[1].id;
const date = '2026-12-01T00:00:00+08:00';

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '并发 知识-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url), join(root, 'agreement.md'));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  return root;
}

function cli(root: string, code: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, 'knowledge', ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, code, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function request(root: string, value: unknown) {
  writeFileSync(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(value));
}

function candidate(submission_id: string, base_digest: string | null) {
  const scope = {
    id: 'receipt', inventory_revision: 'inventory-1', sources: { agreement: '2' },
    completeness: 'complete', pending: [] as string[],
  };
  const owner = { id: claim, revision: 1 };
  return {
    ...structuredClone(fixture), base_digest, submission_id,
    dependencies: [
      { kind: 'direct', owner, target: { id: evidence, revision: 1 }, reason: '适用依据', valid_time: { from: date, to: null } },
      { kind: 'collection', owner, scope_id: scope.id, sources: scope.sources, object_kind: 'claim',
        conditions: { warehouse: 'A', supplier: '甲', exception: true }, results: [], reason: '例外检查', valid_time: { from: date, to: null } },
      { kind: 'model', owner, target: { namespace: 'wms', version: '1.2', definition: 'wms:max_overage' },
        reason: '超收口径', valid_time: { from: date, to: null } },
    ],
    scopes: [scope],
    documents: [] as { id: string; draft_path: string | null; proposed: string }[],
  };
}

test('候选可审阅，三类依赖、空集合与范围进度随修订一次读回', t => {
  const root = project(t);
  request(root, fixture);
  const first = cli(root, 0, 'save');
  request(root, candidate('review-a', first.digest));
  const review = cli(root, 0, 'submit');
  assert.equal(review.status, 'prepared');
  assert.equal(review.diff.dependencies.length, 3);
  const before = cli(root, 0, 'read');
  assert.equal(before.digest, first.digest);
  assert.equal(before.dependencies, undefined);
  const saved = cli(root, 0, 'publish', 'review-a');
  const after = cli(root, 0, 'read');
  assert.equal(after.digest, saved.digest);
  assert.equal(after.revision, 2);
  assert.equal(after.dependencies[0].target.id, evidence);
  assert.match(after.dependencies[0].target.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(after.dependencies[1].conditions, { warehouse: 'A', supplier: '甲', exception: true });
  assert.deepEqual(after.dependencies[1].results, []);
  assert.match(after.dependencies[1].result_digest, /^[a-f0-9]{64}$/);
  assert.equal(after.dependencies[2].target.digest, after.models.domains[0].digest);
  assert.equal(after.scopes[0].completeness, 'complete');
  assert.deepEqual(after.scopes[0].knowledge_through.sources, { agreement: '2' });
});

const markdown = (text: string) => '# 收货操作\n\n<!-- product-docs:begin limit -->\n' + text + '\n<!-- product-docs:end limit -->\n';

test('用已采纳基线合并 Markdown，保留人工补充，同段冲突与缺基线可找回建议', t => {
  const root = project(t);
  const initial = candidate('initial', null);
  initial.documents.push({ id: 'receipt', draft_path: null, proposed: markdown('收货前查上限。') });
  request(root, initial);
  cli(root, 0, 'submit');
  const first = cli(root, 0, 'publish', 'initial');
  const manual = markdown('收货前查上限。') + '\n本班组双人复核。\n';
  writeFileSync(join(root, '班组稿.md'), manual);
  const second = candidate('merge', first.digest);
  second.documents.push({ id: 'receipt', draft_path: '班组稿.md', proposed: markdown('收货前查订单和上限。') });
  request(root, second);
  const preview = cli(root, 0, 'submit');
  const merged = markdown('收货前查订单和上限。') + '\n本班组双人复核。\n';
  assert.equal(preview.diff.documents[0].merged, merged);
  assert.equal(cli(root, 0, 'read').documents[0].markdown, initial.documents[0].proposed);
  const adopted = cli(root, 0, 'publish', 'merge');
  assert.equal(cli(root, 0, 'read').documents[0].markdown, merged);
  assert.equal(readFileSync(join(root, '班组稿.md'), 'utf8'), manual);

  const edited = markdown('班组长先冻结订单。') + '\n本班组双人复核。\n';
  writeFileSync(join(root, '班组稿.md'), edited);
  const conflict = candidate('conflict', adopted.digest);
  conflict.documents = [
    { id: 'receipt', draft_path: '班组稿.md', proposed: markdown('允许手机确认。') },
    { id: 'untracked', draft_path: '班组稿.md', proposed: markdown('附加处理建议。') },
  ];
  request(root, conflict);
  const stopped = cli(root, 1, 'submit');
  assert.equal(stopped.status, 'conflict');
  assert.deepEqual(stopped.diff.documents.map((item: { conflicts: string[] }) => item.conflicts), [['limit'], ['missing_baseline']]);
  assert.equal(stopped.diff.documents[0].current, edited);
  assert.equal(stopped.diff.documents[1].proposed, conflict.documents[1].proposed);
  assert.equal(cli(root, 1, 'publish', 'conflict').diagnostics[0].code, 'MERGE_CONFLICT');
  assert.deepEqual(cli(root, 1, 'submit'), stopped);
  assert.equal(readFileSync(join(root, '班组稿.md'), 'utf8'), edited);
  assert.equal(cli(root, 0, 'read').digest, adopted.digest);
});

test('不同候选竞争同一基础修订，只有获胜者进度可见', async t => {
  const root = project(t);
  request(root, fixture);
  const first = cli(root, 0, 'save');
  const a = candidate('writer-a', first.digest);
  const b = candidate('writer-b', first.digest);
  a.scopes[0].inventory_revision = 'inventory-a';
  b.scopes[0].inventory_revision = 'inventory-b';
  for (const next of [a, b]) {
    request(root, next);
    cli(root, 0, 'submit');
  }
  const execute = promisify(execFile);
  const results = await Promise.allSettled([a, b].map(next => execute(process.execPath,
    [entry, 'knowledge', 'publish', next.submission_id, '--json'], { cwd: root })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const loser = results.find(result => result.status === 'rejected')!;
  assert.equal(JSON.parse(loser.reason.stdout).diagnostics[0].code, 'BASE_CHANGED');
  const index = results.findIndex(result => result.status === 'fulfilled');
  const winner = [a, b][index];
  const actual = cli(root, 0, 'read');
  assert.equal(actual.revision, first.revision + 1);
  assert.equal(actual.submission_id, winner.submission_id);
  assert.equal(actual.scopes[0].knowledge_through.inventory_revision, winner.scopes[0].inventory_revision);
  assert.equal(actual.dependencies.length, 3);

  const repeated = candidate('one-private-request', actual.digest);
  request(root, repeated);
  cli(root, 0, 'submit');
  const publish = () => execute(process.execPath, [entry, 'knowledge', 'publish', repeated.submission_id, '--json'], { cwd: root });
  const [one, two] = await Promise.all([publish(), publish()]);
  assert.equal(one.stdout, two.stdout);
  assert.equal(JSON.parse(one.stdout).revision, actual.revision + 1);
});

function interrupt(root: string, id: string, stage: 'decision' | 'before-revision' | 'after-revision') {
  const preload = join(root, 'interrupt.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const original = fs.rename;
    fs.rename = async (source, target) => {
      const filename = basename(target);
      const decision = filename.endsWith('.decision');
      const revision = /^\\d{16}\\.json$/.test(filename);
      if (${JSON.stringify(stage)} === 'decision' && decision || ${JSON.stringify(stage)} === 'before-revision' && revision) process.exit(86);
      await original(source, target);
      if (${JSON.stringify(stage)} === 'after-revision' && revision) process.exit(86);
    };
    syncBuiltinESMExports();
  `);
  const crashed = spawnSync(process.execPath,
    ['--import', pathToFileURL(preload).href, entry, 'knowledge', 'publish', id, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(crashed.status, 86, crashed.stderr || crashed.stdout);
  assert.equal(crashed.stdout, '');
}

test('中断发布可恢复或撤销，重复提交从原修订取回相同收据', t => {
  const root = project(t);
  request(root, fixture);
  const first = cli(root, 0, 'save');
  request(root, candidate('aborted', first.digest));
  cli(root, 0, 'submit');
  interrupt(root, 'aborted', 'decision');
  assert.equal(cli(root, 0, 'recover', 'aborted', 'discard').status, 'discarded');
  assert.equal(cli(root, 1, 'publish', 'aborted').diagnostics[0].code, 'SUBMISSION_DISCARDED');
  assert.equal(cli(root, 0, 'read').digest, first.digest);

  const staged = candidate('recoverable', first.digest);
  staged.documents.push({ id: 'receipt', draft_path: null, proposed: markdown('查订单。') });
  request(root, staged);
  cli(root, 0, 'submit');
  interrupt(root, 'recoverable', 'before-revision');
  assert.ok(readdirSync(join(root, 'docs/knowledge/revisions')).some(file => file.endsWith('.tmp')));
  assert.equal(cli(root, 0, 'read').digest, first.digest);
  assert.equal(cli(root, 1, 'recover', 'recoverable', 'discard').diagnostics[0].code, 'PUBLISH_DECIDED');
  // 当前输入已被下一个任务替换，恢复只使用已评审的固定副本。
  request(root, candidate('unrelated', first.digest));
  const restored = cli(root, 0, 'recover', 'recoverable', 'resume');
  assert.equal(cli(root, 0, 'read').documents[0].markdown, staged.documents[0].proposed);
  assert.deepEqual(cli(root, 0, 'publish', 'recoverable'), restored);

  const next = candidate('no-response', restored.digest);
  request(root, next);
  cli(root, 0, 'submit');
  interrupt(root, 'no-response', 'after-revision');
  assert.equal(cli(root, 0, 'read').submission_id, 'no-response');
  const receipt = cli(root, 0, 'recover', 'no-response', 'resume');
  assert.equal(receipt.revision, restored.revision + 1);
  assert.deepEqual(cli(root, 0, 'submit'), receipt);
  request(root, staged);
  assert.deepEqual(cli(root, 0, 'submit'), restored);
  staged.scopes[0].inventory_revision = 'changed';
  request(root, staged);
  assert.equal(cli(root, 1, 'submit').diagnostics[0].code, 'SUBMISSION_REUSED');

  const restoredProject = project(t);
  cpSync(join(root, 'docs/knowledge'), join(restoredProject, 'docs/knowledge'), { recursive: true });
  assert.deepEqual(cli(restoredProject, 0, 'recover', 'recoverable', 'resume'), restored);
  assert.equal(cli(restoredProject, 0, 'read').digest, receipt.digest);
  request(restoredProject, staged);
  assert.equal(cli(restoredProject, 1, 'submit').diagnostics[0].code, 'SUBMISSION_REUSED');
});

test('未完成范围保留旧水位，候选日志不能移到另一 Git 工作树执行', t => {
  const root = project(t);
  const sibling = mkdtempSync(join(tmpdir(), '相邻 工作树-'));
  t.after(() => rmSync(sibling, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  };
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
  git('worktree', 'add', '--detach', sibling, 'HEAD');
  const firstCandidate = candidate('complete', null);
  firstCandidate.scopes.push({ ...firstCandidate.scopes[0], id: 'finance' });
  request(root, firstCandidate);
  cli(root, 0, 'submit');
  const first = cli(root, 0, 'publish', 'complete');
  const previousScopes = cli(root, 0, 'read').scopes;
  const partial = candidate('partial', first.digest);
  partial.scopes[0] = { ...partial.scopes[0], completeness: 'partial', inventory_revision: 'inventory-2', pending: ['待核供应商例外'] };
  request(root, partial);
  cli(root, 0, 'submit');
  cpSync(join(root, '.product-docs/knowledge-transactions'), join(sibling, '.product-docs/knowledge-transactions'), { recursive: true });
  const wrong = spawnSync(process.execPath, [entry, 'knowledge', 'publish', 'partial', '--json'], { cwd: sibling, encoding: 'utf8' });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /属于其他工作树/);
  assert.equal(cli(sibling, 1, 'read').diagnostics[0].code, 'KNOWLEDGE_NOT_FOUND');
  cli(root, 0, 'publish', 'partial');
  const actual = cli(root, 0, 'read');
  assert.equal(actual.scopes[0].inventory_revision, 'inventory-2');
  assert.equal(actual.scopes[0].knowledge_through.revision, first.revision);
  assert.deepEqual(actual.scopes[0].pending, ['待核供应商例外']);
  assert.equal(actual.dependencies[1].completeness, 'partial');
  assert.deepEqual(actual.scopes[1], previousScopes[1]);
});

test('草稿漂移或已采纳 Markdown 缺失时，候选不可发布或绕过保护', t => {
  const root = project(t);
  const initial = candidate('initial', null);
  initial.documents.push({ id: 'receipt', draft_path: null, proposed: markdown('查上限。') });
  request(root, initial);
  cli(root, 0, 'submit');
  const first = cli(root, 0, 'publish', 'initial');
  const document = cli(root, 0, 'read').documents[0];
  const edited = candidate('drift', first.digest);
  edited.documents.push({ id: 'receipt', draft_path: '人工稿.md', proposed: markdown('查订单上限。') });
  writeFileSync(join(root, '人工稿.md'), document.markdown);
  request(root, edited);
  cli(root, 0, 'submit');
  writeFileSync(join(root, '人工稿.md'), document.markdown + '\n请主管签字。\n');
  assert.equal(cli(root, 1, 'publish', 'drift').diagnostics[0].code, 'REVIEW_CHANGED');
  assert.equal(cli(root, 0, 'read').digest, first.digest);
  const content = join(root, 'docs/knowledge/content', document.markdown_digest + '.md');
  rmSync(content);
  request(root, candidate('broken', first.digest));
  assert.equal(cli(root, 1, 'submit').diagnostics[0].code, 'MARKDOWN_MISMATCH');
  assert.equal(cli(root, 1, 'read', claim).diagnostics[0].code, 'MARKDOWN_MISMATCH');
  writeFileSync(content, document.markdown);
  request(root, { ...fixture, base_digest: first.digest });
  assert.equal(cli(root, 1, 'save').diagnostics[0].code, 'REVIEW_REQUIRED');
  assert.equal(cli(root, 0, 'read').digest, first.digest);
});
