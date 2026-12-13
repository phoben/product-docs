import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import book from '../fixtures/kr-01/legacy-book.json' with { type: 'json' };
import questionSet from '../fixtures/kr-01/questions.json' with { type: 'json' };

const entry = fileURLToPath(new URL(process.env.KR08_COMPILED ? '../dist/index.js' : '../src/index.ts', import.meta.url));
const { readAuthorizedTaskContext }: typeof import('../src/core/orchestration/task.ts') = await import(new URL(process.env.KR08_COMPILED
  ? '../dist/core/orchestration/task.js' : '../src/core/orchestration/task.ts', import.meta.url).href);
const start = '2020-01-01T00:00:00Z';
const id = (kind: string, number: number) => kind + '_00000000-0000-4000-a000-' + String(number).padStart(12, '0');
const questions = questionSet.oldQuestions.map((question, index) => ({ ...question, purpose: 'development',
  lookup: ['remaining', '待上架状态', '收货原仓选位', 'unit-target.md'][index] }));

function project(t: TestContext, colliding = false) {
  const root = mkdtempSync(join(tmpdir(), 'KR-08 分题 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  const input = (name: string, data: unknown) =>
    writeFileSync(join(root, '.product-docs', 'inputs', name + '.json'), JSON.stringify(data));
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 15000 });
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  const inventory = [], records = [], predicates = [];
  const rules = colliding ? [...book.rules,
    { key: 'slot-a', title: '同名库位规则' }, { key: 'slot-b', title: '同名库位规则' },
    { key: 'future', title: '同名库位规则' },
  ] : book.rules;
  for (const [index, rule] of rules.entries()) {
    const number = index + 1;
    const make = (kind: string, name: string) =>
      ({ schema_version: '2.0', kind, id: id(kind, number), name, revision: 1, lifecycle: 'active' });
    const path = rule.key + '.md';
    const contents = rule.title + '\n';
    writeFileSync(join(root, path), contents);
    const predicate = 'warehouse:' + rule.key.replaceAll('-', '_');
    const claim = id('claim', number);
    predicates.push({ id: predicate, subject_kind: 'action', range: 'boolean', cardinality: { min: 1, max: 1 }, qualifiers: {} });
    inventory.push({ key: rule.key, id: claim, kind: 'claim' });
    records.push(make('action', rule.key + '动作'), {
      ...make('evidence', rule.key + '依据'), source_id: rule.key, source_version: book.version, path, locator: '全文',
      sha256: createHash('sha256').update(contents).digest('hex'), supports: [claim], collected_at: start, method: 'fixture',
    }, {
      ...make('claim', rule.title), key: rule.key, subject: id('action', number), predicate, value: true,
      model_versions: { core: '1.0', warehouse: book.version }, conditions: {}, perspective: 'required',
      valid_time: { from: rule.key === 'future' ? '2099-01-01T00:00:00Z' : start, to: null },
      record_time: { from: rule.key === 'slot-b' ? '2025-01-01T00:00:00Z' : start, to: null },
      evidence_ids: [id('evidence', number)],
    });
  }
  if (colliding) records.push({ schema_version: '2.0', kind: 'feature', id: id('feature', 1), name: '原仓选位',
    revision: 1, lifecycle: 'active', domain: 'warehouse',
    aliases: [{ name: '仓位预选', confirmed: true }, { name: '暂定仓位名', confirmed: false }],
    references: [{ relation: 'uses', target: id('claim', 3) }] });
  input('knowledge', {
    schema_version: '2.0', project_id: id('project', 1), base_digest: null, inventory, records,
    domains: [{ namespace: 'warehouse', version: book.version, requires: { core: '1.0' }, predicates }],
  });
  const saved = cli('knowledge', 'save');
  assert.equal(saved.status, 'completed', JSON.stringify(saved));
  return { root, cli, input };
}

test('V01 同一任务独立核对四题，并引用支持各题的原始依据', t => {
  const { root, cli, input } = project(t);
  const remaining = join(root, 'remaining.md');
  const original = readFileSync(remaining);
  input('task-four', { questions });
  const result = cli('context', '收货上架', '--task-id', 'four');
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(result.questions.map(({ id, status, purpose }: { id: string; status: string; purpose: string }) =>
    [id, status, purpose]), questions.map(({ id, purpose }) => [id, 'hit', purpose]));
  assert.match(result.questions[0].evidence[0].record.name, /100 减 20 得 80，保留原数量/);
  assert.match(result.questions[1].evidence[0].record.name, /去向为上架.*计划中或执行中.*余量大于零/);
  assert.match(result.questions[2].evidence[0].record.name, /先提交入库.*原仓.*回显不沿用上次任务身份/);
  assert.match(result.questions[3].evidence[0].record.name, /目标仓.*无实体位时沿用受控坐标/);
  assert.deepEqual(result.questions.map(({ evidence }: { evidence: { basis: { path: string }[] }[] }) =>
    evidence[0].basis[0].path), ['remaining.md', 'pending.md', 'selection.md', 'unit-target.md']);
  assert.deepEqual(readFileSync(remaining), original);
});

test('V01 只读四题预算不足可恢复，确认别名和各题引用随页交付', t => {
  const { root, cli, input } = project(t, true);
  input('task-four', { questions });
  const query = ['context', '收货上架', '--task-id', 'four', '--read-only'];
  const stop = cli(...query, '--max-tokens', '1');
  assert.equal(stop.code, 'QUERY_BUDGET_TOO_SMALL');
  assert.equal(stop.more_required, true);
  assert.ok(stop.next_cursor);
  const first = cli(...query, '--max-tokens', String(stop.minimum_tokens), '--cursor', stop.next_cursor);
  assert.equal(first.task_id, null);
  assert.equal(first.checkpoint, null);
  assert.equal(first.more_required, true);
  assert.deepEqual(first.questions.map(({ id }: { id: string }) => id), ['Q1', 'Q2', 'Q3', 'Q4']);
  const last = cli(...query, '--max-tokens', '10000', '--cursor', first.next_cursor);
  const results = [...first.results, ...last.results];
  assert.deepEqual(results.filter(item => item.record.kind === 'claim').map(item => [item.question_id, item.basis[0].path]),
    [['Q1', 'remaining.md'], ['Q2', 'pending.md'], ['Q3', 'selection.md'], ['Q4', 'unit-target.md']]);
  assert.equal(last.more_required, false);
  assert.deepEqual(cli(...query, '--max-tokens', '10000', '--cursor', first.next_cursor), last);
  const alias = cli('context', '仓位预选', '--read-only').results[0];
  assert.equal(alias.match, 'alias');
  assert.equal(alias.sources[0].path, 'selection.md');
  assert.equal(cli('context', '暂定仓位名', '--read-only').questions[0].status, 'gap');
  const lookup = ['remaining', '待上架状态', '收货原仓选位', 'unit-target.md'];
  const inline = cli('context', '收货上架', ...lookup, '--read-only', '--max-tokens', '10000');
  assert.deepEqual(inline.questions.map(({ id, lookup }: { id: string; lookup: string }) => [id, lookup]),
    lookup.map((term, index) => [`q${index + 1}`, term]));
  assert.deepEqual(inline.results.filter((item: { record: { kind: string } }) => item.record.kind === 'claim')
    .map((item: { basis: { path: string }[] }) => item.basis[0].path), ['remaining.md', 'pending.md', 'selection.md', 'unit-target.md']);
  assert.equal(existsSync(join(root, '.product-docs', 'tasks', 'four', 'context.json')), false);
});

test('V09 受信宿主撤权后仅受影响题变为通用缺口，同一编号也不会重放旧依据', async t => {
  const { root, input } = project(t);
  input('task-four', { questions });
  const request = (limit: number) => readAuthorizedTaskContext(root, 'four', '收货上架', {
    subject: 'synthetic-reviewer', permissionVersion: String(limit), cursorKey: new Uint8Array(32),
    records: book.rules.slice(0, limit).flatMap((_, index) => ['claim', 'evidence', 'action']
      .map(kind => ({ id: id(kind, index + 1), revision: 1 }))),
    now: () => new Date('2026-12-13T13:00:00Z'),
  });
  const before = await request(4);
  assert.ok('questions' in before && before.questions);
  assert.deepEqual(before.questions.map(question => question.status), ['hit', 'hit', 'hit', 'hit']);
  const after = await request(3);
  assert.ok('questions' in after && after.questions);
  assert.deepEqual(after.questions.slice(0, 3), before.questions.slice(0, 3));
  assert.deepEqual(after.questions[3], { id: 'Q4', purpose: 'development', status: 'gap', evidence: [], code: 'EVIDENCE_REQUIRED' });
  const output = JSON.stringify(after);
  for (const secret of [id('claim', 4), id('evidence', 4), 'unit-target', '受控坐标', 'worktree_id', 'total', 'location']) {
    assert.ok(!output.includes(secret), secret);
  }
  assert.equal(existsSync(join(root, '.product-docs', 'tasks', 'four', 'context.json')), false);
  const claimOnly = await readAuthorizedTaskContext(root, 'four', '收货上架', {
    subject: 'synthetic-reviewer', permissionVersion: 'claim-only', cursorKey: new Uint8Array(32),
    records: [{ id: id('claim', 1), revision: 1 }],
  });
  assert.ok('questions' in claimOnly && claimOnly.questions);
  assert.deepEqual(claimOnly.questions[0], { id: 'Q1', purpose: 'development', status: 'gap', evidence: [], code: 'EVIDENCE_REQUIRED' });
  const unregistered = await readAuthorizedTaskContext(root, 'four', '收货上架', undefined!);
  assert.ok('code' in unregistered);
  assert.equal(unregistered.code, 'TASK_AUTHORIZATION_REQUIRED');
  input('task-delivery', { questions: [{ ...questions[0], purpose: 'delivery' }, questions[1]] });
  const delivery = await readAuthorizedTaskContext(root, 'delivery', '交付与研发核对', {
    subject: 'synthetic-reviewer', permissionVersion: 'delivery', cursorKey: new Uint8Array(32),
    records: [1, 2].flatMap(number => ['claim', 'evidence'].map(kind => ({ id: id(kind, number), revision: 1 }))),
    delivery: [{ id: id('claim', 1), revision: 1 }],
  });
  assert.ok('questions' in delivery && delivery.questions);
  assert.deepEqual(delivery.questions.map(question => [question.purpose, question.status]),
    [['delivery', 'gap'], ['development', 'hit']]);
});

test('先过滤业务时点和记录时点，同名保留歧义，仅确认别名可命中', t => {
  const { root, cli, input } = project(t, true);
  const question = (id: string, text: string) => ({ id, text, purpose: 'development' });
  const request = { questions: [
    question('current', '同名库位规则'),
    { ...question('past', '同名库位规则'), time: { valid_at: '2024-06-01T00:00:00Z', known_at: '2024-06-01T00:00:00Z' } },
    question('alias', '仓位预选'), question('unconfirmed', '暂定仓位名'),
  ] };
  input('task-collision', request);
  const result = cli('context', '核对仓位名称', '--task-id', 'collision');
  assert.equal(result.status, 'needs_agent', JSON.stringify(result));
  assert.deepEqual(result.questions.map((item: { status: string }) => item.status), ['ambiguous', 'hit', 'hit', 'gap']);
  assert.deepEqual(result.questions[0].evidence.map((item: { record: { key: string } }) => item.record.key), ['slot-a', 'slot-b']);
  assert.equal(result.questions[1].evidence[0].record.key, 'slot-a');
  assert.equal(result.questions[2].evidence[0].match, 'alias');
  assert.equal(result.questions[2].evidence[0].sources[0].path, 'selection.md');
  assert.deepEqual(result.questions[3].evidence, []);
  writeFileSync(join(root, 'slot-a.md'), '内容已变化');
  input('task-history-gap', request);
  const missing = cli('context', '重查已变化的来源', '--task-id', 'history-gap');
  assert.deepEqual(missing.questions.map((item: { status: string }) => item.status), ['ambiguous', 'gap', 'hit', 'gap']);
});

test('旧单题收据可继续读取，分题编号重复有诊断，来源恢复后重新固定任务', t => {
  const { root, cli, input } = project(t);
  const single = cli('context', 'remaining', '--task-id', 'single');
  assert.equal(single.status, 'completed');
  assert.equal(single.evidence[0].record.key, 'remaining');
  assert.equal('questions' in single, false);
  assert.deepEqual(cli('context', '--task-id', 'single'), single);
  input('task-duplicate', { questions: [questions[0], { ...questions[1], id: 'q1' }] });
  assert.equal(cli('context', '核对重复编号', '--task-id', 'duplicate').code, 'TASK_QUESTION_ID_DUPLICATE');
  const path = join(root, 'remaining.md');
  const bytes = readFileSync(path);
  writeFileSync(path, '未采纳的新内容');
  input('task-drift', { questions });
  const drift = cli('context', '核对来源变化', '--task-id', 'drift');
  assert.deepEqual(drift.questions.map((item: { status: string }) => item.status), ['gap', 'hit', 'hit', 'hit']);
  writeFileSync(path, bytes);
  input('task-recovered', { questions });
  const recovered = cli('context', '重新核对恢复后的依据', '--task-id', 'recovered');
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
  assert.deepEqual(recovered.questions.map((item: { status: string }) => item.status), ['hit', 'hit', 'hit', 'hit']);
});
