import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/schema/knowledge.ts';
import sampleKnowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import sampleBundle from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const views = ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'];
const scope = 'receiving';

function project(t: TestContext, gaps = true) {
  const root = mkdtempSync(join(tmpdir(), 'kr-03 收货 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inputs = join(root, '.product-docs', 'inputs');
  mkdirSync(inputs, { recursive: true });
  const originals = {
    'page.txt': '库位候选\n整单确认\n拣货区候选',
    'confirm.txt': '占用时拒绝\n有预占时拒绝\n写入上架结果\n事务失败时回滚',
    'handbook.txt': '手册引用：占用时拒绝',
    'config.txt': '此操作无后台调度\n查询无筛选项\n实时读取库位',
    'long.txt': 't'.repeat(1100000),
  };
  for (const [path, bytes] of Object.entries(originals)) if (gaps || path !== 'long.txt') writeFileSync(join(root, path), bytes);
  writeFileSync(join(root, 'draft.json'), JSON.stringify({ schema_version: '2.0', records: [{ name: '自建确认结论' }], inventory: [], domains: [] }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [entry, ...args, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  const run = (...args: string[]) => {
    const result = cli(...args);
    assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout.slice(0, 1000));
    return JSON.parse(result.stdout);
  };
  const task = run('run', 'create');
  const source_id: string = task.source.source_id;
  const locate = (path: string, locator: string) => ({ source_id, path, locator });
  const clue = (id: string, view: string, path: string, locator: string, phase: string, dimension: string) =>
    ({ id, view, ...locate(path, locator), note: locator, goal: '收货上架', object: '收货单', action: '确认收货', phase, dimension });
  const survey = views.map(view => view === 'background' ? {
    view, status: 'not_applicable', reason: '配置表明本操作不触发调度', recheck: '增加异步任务时复核',
    evidence: locate('config.txt', '此操作无后台调度'),
  } : { view, status: gaps && view === 'runtime' ? 'uninvestigated' : gaps && view === 'test' ? 'unreachable' : 'inspected', reason: '按固定样本调查' });
  const route = { run_id: task.run_id, views: survey, unavailable_sources: gaps ? [{ source_id: 'test-source', reason: '测试仓库未授权' }] : [] };
  const entryRoute = { ...route, clues: [
    clue('selection', 'menu', 'page.txt', '库位候选', '候选', 'entry'),
    clue('submit', 'menu', 'page.txt', '整单确认', '确认', 'submit'),
    clue('retelling', 'requirement', 'handbook.txt', '手册引用：占用时拒绝', '确认', 'requirement'),
  ] };
  const writeRoute = { ...route, clues: [
    clue('stock', 'interface', 'confirm.txt', '占用时拒绝', '确认', 'rejection'),
    clue('reservation', 'interface', 'confirm.txt', '有预占时拒绝', '确认', 'rejection'),
    clue('write', 'interface', 'confirm.txt', '写入上架结果', '确认', 'persistence'),
    clue('rollback', 'interface', 'confirm.txt', '事务失败时回滚', '确认', 'transaction'),
  ] };
  const input = (file: string, data: unknown) => writeFileSync(join(inputs, file + '.json'), JSON.stringify(data));
  const prep = (data: object, base_digest: string | null = null) => input('inventory', { scope, base_digest, ...data });
  const save = (kind: string, data: object, base_digest: string | null = null) => {
    prep(data, base_digest);
    return run('inventory', 'save', kind);
  };
  const merge = (e: { revision: number; digest: string }, w: { revision: number; digest: string }) => ({
    routes: { entry: e, write: w }, reviewer: 'fixture-reviewer',
    decisions: [...entryRoute.clues, ...writeRoute.clues].map(({ id }) => id === 'retelling'
      ? { id, disposition: 'merged', into: 'stock', derived_from: ['stock'], reason: '手册转述同一拒绝分支' }
      : { id, disposition: 'included', reason: '纳入固定原件' }),
  });
  return { root, cli, run, input, save, prep, entryRoute, writeRoute, merge, originals, clue };
}

test('两路先各自冻结，归并后保留八个视角、原件与同源派生关系', t => {
  const p = project(t);
  const entry = p.save('entry', p.entryRoute);
  p.prep(p.merge(entry, { revision: 1, digest: '0'.repeat(64) }));
  assert.match(p.cli('inventory', 'save', 'candidates').stderr, /修订|冻结/);
  const write = p.save('write', p.writeRoute);
  const pin = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
  const merge = p.merge(pin(entry), pin(write));
  const duplicateCredit = structuredClone(merge);
  duplicateCredit.decisions.find(item => item.id === 'retelling')!.disposition = 'included';
  p.prep(duplicateCredit);
  assert.match(p.cli('inventory', 'save', 'candidates').stderr, /转述须归入原件/);
  const candidates = p.save('candidates', merge);
  assert.deepEqual(p.run('inventory', 'read', 'entry', scope, '1'), entry);
  assert.deepEqual(candidates.routes, { entry: pin(entry), write: pin(write) });
  assert.equal(entry.views.length, 8);
  assert.equal(write.views.length, 8);
  assert.match(candidates.clues.find((item: { id: string }) => item.id === 'stock').file_sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(candidates.clues.find((item: { id: string }) => item.id === 'retelling').derived_from, ['stock']);
});

function auditSetup(p: ReturnType<typeof project>, initial: ReturnType<ReturnType<typeof project>['merge']>, candidates: { revision: number },
  base: { expected: string; questions: string } | null = null) {
  const ids = ['selection', 'submit', 'stock', 'reservation', 'write', 'rollback'];
  const targets = initial.decisions.filter(decision => decision.disposition === 'included').map(({ id: key }) => ({
    key, id: 'action_03dd3207-61ea-4af9-b21d-' + String(ids.indexOf(key) + 1).padStart(12, '0'), kind: 'action', clue_id: key,
  }));
  const expected = p.save('expected', { candidates_revision: candidates.revision, targets }, base?.expected);
  const questions = p.save('questions', { expected_revision: expected.revision, questions: [] }, base?.questions);
  const records = targets.map(({ id, kind, key: name }) => ({ schema_version: '2.0', id, kind, name, revision: 1, lifecycle: 'active' }));
  return {
    records, expected, questions, audit(kept = records, revision?: string) {
      p.input('knowledge', {
        schema_version: '2.0', project_id: 'project_7b5f5845-e258-4937-9bee-da9d4aaa0bb9', base_digest: null,
        records: kept, domains: [], inventory: [],
      });
      return p.run('inventory', 'audit', scope, ...(revision === undefined ? [] : [revision]));
    },
  };
}

test('删除库存规则或整单确认后仍用独立分母，来源丢失后可按原摘要恢复', t => {
  const p = project(t);
  const { revision: entryRevision, digest: entryDigest } = p.save('entry', p.entryRoute);
  const { revision: writeRevision, digest: writeDigest } = p.save('write', p.writeRoute);
  const initial = p.merge({ revision: entryRevision, digest: entryDigest }, { revision: writeRevision, digest: writeDigest });
  const candidates = p.save('candidates', initial);
  const { records, audit } = auditSetup(p, initial, candidates);
  const completeKnowledge = audit();
  assert.deepEqual(completeKnowledge.uncovered_targets, { numerator: 0, denominator: 6, ratio: 0 });
  assert.equal(completeKnowledge.groups.find((group: { id: string }) => group.id === 'stock').root_count, 1);
  assert.deepEqual(completeKnowledge.discovery.counts, {
    truncated: 1, unreachable: 1, unreachable_views: 2, uninvestigated: 2, permission_limited: 0, not_applicable: 2,
  });
  assert.equal(completeKnowledge.discovery.status, 'unproven');
  assert.deepEqual(audit(records.filter(record => record.name !== 'stock')).uncovered, [{
    key: 'stock', id: 'action_03dd3207-61ea-4af9-b21d-000000000003', kind: 'action', clue_id: 'stock', code: 'MISSING_TARGET',
    goal: '收货上架', object: '收货单', action: '确认收货', phase: '确认',
  }]);
  const afterDeletion = audit(records.filter(record => record.name === 'selection'));
  assert.deepEqual(afterDeletion.uncovered_targets, { numerator: 5, denominator: 6, ratio: 5 / 6 });
  assert.deepEqual(afterDeletion.uncovered.map(({ key, phase }: { key: string; phase: string }) => [key, phase]),
    ['submit', 'stock', 'reservation', 'write', 'rollback'].map(key => [key, '确认']));
  const cacheFile = join(p.root, '.product-docs', 'source-content', createHash('sha256').update(p.originals['confirm.txt']).digest('hex'));
  const bytes = readFileSync(cacheFile);
  rmSync(cacheFile);
  const degraded = audit();
  assert.equal(degraded.uncovered_targets.denominator, 6);
  assert.deepEqual(degraded.unavailable_clues.map(({ id }: { id: string }) => id), ['retelling', 'stock', 'reservation', 'write', 'rollback']);
  writeFileSync(cacheFile, bytes);
  assert.deepEqual(audit(), completeKnowledge);
});

test('入口与写分支漏查时保留待查，待审知识不能用作独立原件', t => {
  const p = project(t);
  p.prep({ ...p.writeRoute, clues: [p.clue('draft', 'interface', 'draft.json', '自建确认结论', '确认', 'implementation')] });
  assert.match(p.cli('inventory', 'save', 'write').stderr, /待审知识结论/);
  const e = p.save('entry', { ...p.entryRoute, clues: p.entryRoute.clues.filter(({ id }) => id !== 'retelling') });
  const w = p.save('write', { ...p.writeRoute, clues: [] });
  const merge = p.merge({ revision: e.revision, digest: e.digest }, { revision: w.revision, digest: w.digest });
  const pruned = { ...merge, decisions: merge.decisions.filter(({ id }) => id === 'selection' || id === 'submit') };
  const c = p.save('candidates', pruned);
  const { audit } = auditSetup(p, pruned, c);
  const report = audit();
  assert.equal(report.discovery.status, 'unproven');
  assert.deepEqual(report.discovery.unpaired.map(({ code, clue_id }: { code: string; clue_id: string }) => [code, clue_id]),
    [['WRITE_PATH_MISSING', 'submit']]);
  const e2 = p.save('entry', { ...p.entryRoute, clues: [p.entryRoute.clues[0]] }, e.digest);
  assert.equal(audit().stale, true);
  assert.deepEqual(audit().uncovered_targets, report.uncovered_targets);
  assert.equal(e2.revision, 2);
});

test('反查的拒绝分支找不到入口时保留缺口，两路都漏掉确认时范围未经证明', t => {
  const p = project(t);
  const entry = p.save('entry', { ...p.entryRoute, clues: [p.entryRoute.clues[0]] });
  const write = p.save('write', { ...p.writeRoute, clues: [p.writeRoute.clues[0]] });
  const pins = (book: { revision: number; digest: string }) => ({ revision: book.revision, digest: book.digest });
  const merge = p.merge(pins(entry), pins(write));
  const reverse = { ...merge, decisions: merge.decisions.filter(({ id }) => id === 'selection' || id === 'stock') };
  const c = p.save('candidates', reverse);
  const { audit } = auditSetup(p, reverse, c);
  assert.deepEqual(audit().discovery.unpaired, [{ code: 'ENTRY_PATH_MISSING', clue_id: 'stock' }]);

  const isolated = project(t, false);
  const noSubmit = isolated.save('entry', { ...isolated.entryRoute, clues: [isolated.entryRoute.clues[0]] });
  const noWrite = isolated.save('write', { ...isolated.writeRoute, clues: [] });
  const bothOmit = isolated.merge(pins(noSubmit), pins(noWrite));
  const partial = { ...bothOmit, decisions: bothOmit.decisions.filter(({ id }) => id === 'selection') };
  const saved = isolated.save('candidates', partial);
  const omitted = auditSetup(isolated, partial, saved).audit();
  assert.equal(omitted.discovery.status, 'unproven');
  assert.deepEqual(omitted.discovery.unpaired, []);
  assert.deepEqual(omitted.coverage, { numerator: 1, denominator: 1, ratio: 1 });
  assert.equal(omitted.discovery.template.status, 'scope_unknown');
  assert.deepEqual(omitted.discovery.template.coverage, { numerator: 0, denominator: 0, ratio: null });
});

test('KR-04 写操作的清单与知识同时漏掉确认时，模板仍列出全部应查环节', t => {
  const p = project(t, false);
  const e = p.save('entry', { ...p.entryRoute, clues: [{ ...p.entryRoute.clues[0], operation_kind: 'write' }] });
  const w = p.save('write', { ...p.writeRoute, clues: [] });
  const pin = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
  const data = p.merge(pin(e), pin(w));
  data.decisions = data.decisions.filter(({ id }) => id === 'selection');
  const candidates = p.save('candidates', data);
  const report = auditSetup(p, data, candidates).audit();
  assert.deepEqual(report.coverage, { numerator: 1, denominator: 1, ratio: 1 });
  assert.equal(report.discovery.status, 'unproven');
  assert.deepEqual(report.discovery.template.coverage, { numerator: 0, denominator: 10, ratio: 0 });
  assert.deepEqual(report.discovery.template.checks.map(({ stage }: { stage: string }) => stage),
    ['permission', 'input', 'state', 'submit', 'write', 'side_effect', 'exception', 'concurrency', 'undo', 'special_case']);
  const submit = report.discovery.template.checks.find(({ stage }: { stage: string }) => stage === 'submit');
  assert.equal(submit.status, 'needs_followup');
  assert.deepEqual(submit.anchor_clue_ids, ['selection']);
  assert.deepEqual(submit.clue_ids, []);
});

test('KR-04 读模板按修订冻结，排除须有原件，恢复原件后可复验旧报告', t => {
  const p = project(t, false);
  const selection = { ...p.entryRoute.clues[0], action: '查看库位候选', operation_kind: 'read', check: 'visible_result' };
  const pin = ({ revision, digest }: { revision: number; digest: string }) => ({ revision, digest });
  const e = p.save('entry', { ...p.entryRoute, clues: [selection] });
  const w = p.save('write', { ...p.writeRoute, clues: [] });
  const data = p.merge(pin(e), pin(w));
  data.decisions = data.decisions.filter(({ id }) => id === 'selection');
  const first = p.save('candidates', data);
  const old = auditSetup(p, data, first);
  const oldReport = old.audit();
  assert.deepEqual(oldReport.discovery.template.coverage, { numerator: 1, denominator: 4, ratio: 0.25 });
  assert.deepEqual(oldReport.discovery.template.checks.map(({ stage }: { stage: string }) => stage),
    ['permission', 'filter', 'freshness', 'visible_result']);

  const noFilter = { ...p.clue('stock', 'configuration', 'config.txt', '查询无筛选项', '查询', 'requirement'),
    action: selection.action, check: 'filter', applicability: 'not_applicable' };
  const freshness = { ...p.clue('rollback', 'configuration', 'config.txt', '实时读取库位', '查询', 'requirement'),
    action: selection.action, check: 'freshness' };
  const picking = { ...selection, id: 'reservation', locator: '拣货区候选', note: '拣货区候选', action: '查看拣货区候选' };
  const entry = p.save('entry', { ...p.entryRoute, clues: [selection, noFilter, freshness, picking] }, e.digest);
  const updated = { ...data, routes: { entry: pin(entry), write: pin(w) }, decisions: [...data.decisions,
    { id: 'stock', disposition: 'excluded', reason: '固定配置明确无筛选', recheck: '新增筛选时复核' },
    { id: 'rollback', disposition: 'included', reason: '固定原件记录查询时效' },
    { id: 'reservation', disposition: 'included', reason: '补查到独立查询入口' },
  ] };
  const noProof = structuredClone(updated);
  Reflect.deleteProperty(noProof.decisions[1], 'recheck');
  p.prep(noProof, first.digest);
  assert.match(p.cli('inventory', 'save', 'candidates').stderr, /排除须有直接原件/);
  const second = p.save('candidates', updated, first.digest);
  const followup = auditSetup(p, updated, second, { expected: old.expected.digest, questions: old.questions.digest });
  const latest = followup.audit();
  assert.deepEqual(latest.revisions, { candidates: 2, expected: 2, questions: 2 });
  assert.deepEqual(latest.discovery.template.coverage, { numerator: 3, denominator: 7, ratio: 3 / 7 });
  assert.deepEqual(old.audit(old.records, '1'), oldReport);
  const source = join(p.root, '.product-docs', 'source-content', createHash('sha256').update(p.originals['config.txt']).digest('hex'));
  const bytes = readFileSync(source);
  rmSync(source);
  const degraded = followup.audit().discovery.template;
  assert.deepEqual(degraded.coverage, { numerator: 2, denominator: 7, ratio: 2 / 7 });
  assert.equal(degraded.checks.find(({ stage }: { stage: string }) => stage === 'filter').status, 'needs_followup');
  writeFileSync(source, bytes);
  assert.deepEqual(followup.audit(), latest);
});

test('删除最后一条确认规则关系会拦截可信回执，独立盘点及原回执可复验', t => {
  const p = project(t, false);
  const e = p.save('entry', p.entryRoute);
  const w = p.save('write', p.writeRoute);
  const merge = p.merge({ revision: e.revision, digest: e.digest }, { revision: w.revision, digest: w.digest });
  merge.decisions = merge.decisions.map(decision => decision.id === 'submit'
    ? { ...decision, disposition: 'merged', into: 'write', reason: '合入同一确认阶段的写入候选' } : decision);
  const inventory = p.save('candidates', merge);
  const { audit } = auditSetup(p, merge, inventory);
  const baseline = audit();
  assert.equal(baseline.discovery.status, 'unproven');
  assert.deepEqual(baseline.discovery.unpaired, []);

  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(p.root, 'receipt-rule.ts'));
  p.input('knowledge', sampleKnowledge);
  const stored = p.run('knowledge', 'save');
  assert.equal(stored.digest, sampleBundle.baseline.digest);
  const shelf = join(p.root, 'docs', 'knowledge', 'reliability');
  mkdirSync(shelf, { recursive: true });
  const file = join(shelf, '0000000000000001.json');
  const saved = JSON.stringify(sampleBundle);
  writeFileSync(file, saved);
  const before = p.run('knowledge', 'read');
  const { digest: _previous, ...omitted } = structuredClone(sampleBundle);
  omitted.relations.pop();
  writeFileSync(file, JSON.stringify({ ...omitted, digest: digest(omitted) }));
  const rejected = p.cli('knowledge', 'read');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout || rejected.stderr, /INVALID_RELIABILITY_ENDPOINT/);
  assert.deepEqual(audit(), baseline);
  writeFileSync(file, saved);
  assert.deepEqual(p.run('knowledge', 'read'), before);
});
