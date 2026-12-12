import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const fixture = fileURLToPath(new URL('../fixtures/ow-03/', import.meta.url));
const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];

function project(t: { after: (cleanup: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'ow-11 调查 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = (file: string, data: unknown) => writeFileSync(join(root, '.product-docs/inputs', file + '.json'), JSON.stringify(data));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  cpSync(join(fixture, 'agreement.md'), join(root, 'agreement.md'));
  writeFileSync(join(root, 'menu.txt'), '操作：分享当前范围');
  const cli = (...args: string[]) => spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
  const run = (...args: string[]) => {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const task = run('run', 'create');
  const scope = 'desktop';
  const book = (kind: string, data: object, base_digest: string | null = null) => {
    input('inventory', { scope, base_digest, ...data });
    return run('inventory', 'save', kind);
  };
  const candidates = {
    run_id: task.run_id, unavailable_sources: [] as { source_id: string; reason: string }[],
    views: views.map(view => ({ view, status: 'inspected', reason: '检查固定样本' })),
    clues: ['share', 'receiving'].map((id, index) => ({
      id, view: index ? 'requirement' : 'menu', source_id: task.source.source_id, path: index ? 'agreement.md' : 'menu.txt',
      locator: index ? '普通 A 仓收货约定' : '分享当前范围', note: index ? '需要记录 A 仓收货规则' : '可分享当前范围',
      disposition: 'included', reason: '固定来源已说明用途',
      into: undefined as string | undefined, derived_from: undefined as string[] | undefined, owner_question: undefined as string | undefined,
    })),
  };
  const knowledge = JSON.parse(readFileSync(join(fixture, 'warehouse.json'), 'utf8'));
  const share = { ...knowledge.records[0], id: 'action_12dd3207-61ea-4af9-b21d-73f31538435d', name: '分享当前范围' };
  knowledge.records.push(share);
  const targets = [
    { key: 'share-current', id: share.id, kind: 'action', clue_id: 'share' },
    { ...knowledge.inventory[0], clue_id: 'receiving' },
  ];
  function saveBooks() {
    const c = book('candidates', candidates);
    const e = book('expected', { candidates_revision: c.revision, targets });
    const q = book('questions', { expected_revision: e.revision, questions: [{
      id: 'share-current-range', revision: 1, domain: 'desktop', target_keys: ['share-current'], role: '使用者',
      prompt: '切换筛选范围后，能分享当前结果吗？', prerequisites: ['切换筛选范围'],
      model_versions: { core: '1.0' }, expected: '分享当前范围', required_clues: ['share'],
      forbidden_inferences: ['分享不会自动扩大可见范围'], variants: [],
    }] });
    return { c, e, q };
  }
  function audit(data: unknown, revision?: string) {
    input('knowledge', data);
    return run('inventory', 'audit', scope, ...(revision ? [revision] : []));
  }
  return { root, input, cli, run, scope, book, candidates, knowledge, targets, saveBooks, audit };
}

test('独立盘点固定分享与收货规则，候选缺项时分母不随知识缩小', t => {
  const p = project(t);
  p.saveBooks();
  const complete = p.audit(p.knowledge);
  assert.deepEqual(complete.coverage, { numerator: 2, denominator: 2, ratio: 1 });

  const omitted = structuredClone(p.knowledge);
  omitted.records = omitted.records.filter((record: { id: string }) => record.id !== p.targets[0].id);
  let report = p.audit(omitted);
  assert.deepEqual(report.coverage, { numerator: 1, denominator: 2, ratio: 0.5 });
  assert.ok(report.uncovered.some((item: { key: string; code: string }) => item.key === 'share-current' && item.code === 'MISSING_TARGET'));

  const malformed = structuredClone(p.knowledge);
  const rule = malformed.records.find((record: { id: string }) => record.id === p.targets[1].id);
  delete rule.kind;
  delete rule.value.base;
  rule.evidence_ids = [];
  report = p.audit(malformed);
  assert.equal(report.coverage.denominator, 2);
  assert.ok(report.uncovered.some((item: { key: string; code: string }) => item.key === 'warehouse-A-overage' && item.code === 'MISSING_TYPE'));

  const gone = structuredClone(p.knowledge);
  gone.records = gone.records.filter((record: { id: string }) => record.id !== p.targets[1].id);
  gone.inventory = [];
  report = p.audit(gone);
  assert.equal(report.coverage.denominator, 2);
  assert.ok(report.uncovered.some((item: { key: string; code: string }) => item.key === 'warehouse-A-overage' && item.code === 'MISSING_TARGET'));
  assert.deepEqual(p.audit(p.knowledge), complete);
});
test('归并保留原线索，来源遗失影响派生项，待确认与未覆盖各用自己的分母', t => {
  const p = project(t);
  const original = p.candidates.clues[0];
  p.candidates.unavailable_sources.push({ source_id: 'mobile', reason: '无可访问的客户端' });
  p.candidates.clues.push(
    { ...original, id: 'manual-share', disposition: 'merged', into: 'share', derived_from: ['share'], reason: '手册转述源入口' },
    { ...original, id: 'slides-share', disposition: 'merged', into: 'share', derived_from: ['manual-share'], reason: '课件转述同一来源' },
    { ...original, id: 'old-share', disposition: 'excluded', reason: '试验入口已经下线' },
    { ...original, id: 'external-share', disposition: 'pending', owner_question: '外部客户应该可以使用分享吗？', reason: '来源没有说明客户范围' },
  );
  const { c } = p.saveBooks();
  const knowledge = structuredClone(p.knowledge);
  knowledge.records = knowledge.records.filter((record: { id: string }) => record.id !== p.targets[0].id);
  const report = p.audit(knowledge);
  assert.deepEqual(report.pending_candidates, { numerator: 1, denominator: 4, ratio: 0.25 });
  assert.deepEqual(report.uncovered_candidates, { numerator: 1, denominator: 2, ratio: 0.5 });
  assert.deepEqual(report.unreachable_sources, { numerator: 1, denominator: 2, ratio: 0.5 });
  assert.equal(report.business_questions[0].id, 'external-share');
  assert.equal(report.business_questions.length, 1);
  assert.deepEqual(report.groups[0].clues, ['share', 'manual-share', 'slides-share']);
  assert.equal(report.groups[0].root_count, 1);
  assert.equal(report.groups.find((group: { id: string }) => group.id === 'old-share').reason, '试验入口已经下线');

  const menuObject = join(p.root, '.product-docs/source-content', createHash('sha256').update('操作：分享当前范围').digest('hex'));
  const originalBytes = readFileSync(menuObject);
  rmSync(menuObject);
  const degraded = p.audit(knowledge);
  assert.equal(degraded.unreachable_sources.numerator, 2);
  assert.deepEqual(degraded.unavailable_clues.map((clue: { id: string }) => clue.id),
    ['share', 'manual-share', 'slides-share', 'old-share', 'external-share']);
  assert.equal(degraded.groups[0].root_count, 1);
  assert.deepEqual(degraded.unavailable_clues.find((clue: { id: string }) => clue.id === 'slides-share').originals, ['share']);
  writeFileSync(menuObject, originalBytes);
  assert.deepEqual(p.audit(knowledge), report);

  const updated = structuredClone(p.candidates);
  updated.clues[0].note = '本人补充了分享入口的说明';
  const next = p.book('candidates', updated, c.digest);
  assert.equal(next.revision, 2);
  assert.equal(p.run('inventory', 'read', 'candidates', p.scope, '1').clues[0].note, '可分享当前范围');
  assert.equal(p.run('inventory', 'read', 'candidates', p.scope).clues[0].note, '本人补充了分享入口的说明');
  assert.equal(p.audit(knowledge).stale, true);
  assert.deepEqual(p.audit(knowledge, '1'), report);
  p.input('inventory', { scope: p.scope, base_digest: c.digest, ...updated });
  assert.match(p.cli('inventory', 'save', 'candidates').stderr, /基础修订已变化/);
});

test('没有纳入候选时分母为空且保留历史问题集和应有对象修订', t => {
  const p = project(t);
  const { c, e, q } = p.saveBooks();
  const empty = p.book('candidates', { ...p.candidates, clues: [] }, c.digest);
  const expected = p.book('expected', { candidates_revision: empty.revision, targets: [] }, e.digest);
  p.book('questions', { expected_revision: expected.revision, questions: [] }, q.digest);
  const report = p.audit(p.knowledge);
  for (const metric of ['coverage', 'uncovered_candidates', 'uncovered_targets', 'pending_candidates']) {
    assert.deepEqual(report[metric], { numerator: 0, denominator: 0, ratio: null });
  }
  const plain = spawnSync(process.execPath, [entry, 'inventory', 'audit', p.scope], { cwd: p.root, encoding: 'utf8' });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /"ratio": "未定义"/);
  assert.equal(p.run('inventory', 'read', 'expected', p.scope, '1').targets.length, 2);
  assert.equal(p.run('inventory', 'read', 'questions', p.scope, '1').questions.length, 1);
  assert.deepEqual(p.audit(p.knowledge, '1').coverage, { numerator: 2, denominator: 2, ratio: 1 });
});
