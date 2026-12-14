import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

function run(entry: string, args: string[] = [], input?: unknown) {
  return spawnSync(process.execPath, [
    fileURLToPath(new URL('../experiments/kr-01/' + entry, import.meta.url)), ...args,
  ], { encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input), timeout: 90_000 });
}

test('旧入口首查四题只交付余量，确认缺项与含混旧题分别报告', () => {
  const result = run('replay.mjs');
  assert.equal(result.status, 0, result.stderr);
  const replay = JSON.parse(result.stdout);
  assert.equal(replay.baseline, 'b7117d99d5cb800a0e8e4f563e25709e534443f3');
  assert.equal(replay.revision, 1);
  assert.match(replay.revisionDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(replay.firstQuery.claims, ['remaining']);
  assert.deepEqual(replay.oldCoverage, { numerator: 2, denominator: 10, ratio: 0.2 });
  assert.deepEqual(replay.selectionProbe.claims, ['selection']);
  assert.deepEqual(replay.confirmationProbes.map((probe: { claims: string[] }) => probe.claims), [[], [], []]);
  assert.deepEqual(replay.oldQuestions.map(({ id, status }: { id: string; status: string }) => [id, status]), [
    ['Q1', 'covered'], ['Q2', 'missing'], ['Q3', 'ambiguous'], ['Q4', 'missing'],
  ]);
  assert.deepEqual(replay.oldQuestions.map((question: { sources: string[] }) => question.sources), [
    ['R01-remaining'], [], [], [],
  ]);
  assert.deepEqual(replay.confirmationMissing, [
    'confirm-warehouse', 'confirm-purpose', 'confirm-stock', 'confirm-reservation', 'confirm-locked-recheck',
  ]);
  assert.deepEqual(replay.isolation, { readableInput: true, rubricDenied: true, peerLogDenied: true });
  assert.deepEqual(replay.sourceRecovery, {
    changed: 'review_required', restored: 'checked', changeCodes: ['EVIDENCE_CHANGED'],
    restoredClaims: ['remaining'], sameRevision: true,
  });
});

test('评分接受有据的等价表达，拒绝错阶段和缺依据，空分母为未定义', () => {
  const submission = {
    questions: ['V02-confirm'],
    statements: [
      { question: 'V02-confirm', phase: 'confirm', fact: '目标库位无库存', source: 'R01-confirm' },
      { question: 'V02-confirm', phase: 'confirm', fact: '提交库位没有库存', source: 'R01-confirm' },
      { question: 'V02-confirm', phase: 'candidate', fact: '目标库位无预占', source: 'R01-confirm' },
      { question: 'V02-confirm', phase: 'confirm', fact: '目标在原仓', source: '私有源码路径不应出现在结果' },
      { question: 'V02-confirm', phase: 'confirm', fact: '无实体位沿用受控坐标', source: 'R01-continue' },
    ],
  };
  const first = run('score.mjs', [], submission);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, run('score.mjs', [], submission).stdout);
  assert.doesNotMatch(first.stdout, /私有源码路径/);
  const report = JSON.parse(first.stdout);
  assert.deepEqual(report.questions[0].covered, ['confirm-stock']);
  assert.equal(report.rejectedStatements, 3);
  assert.deepEqual(report.coverage, { numerator: 1, denominator: 5, ratio: 0.2 });
  const empty = run('score.mjs', [], { questions: [], statements: [] });
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout).coverage, { numerator: 0, denominator: 0, ratio: null });
});
