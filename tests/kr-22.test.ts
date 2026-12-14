import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../experiments/kr-22/replay.mjs', import.meta.url));
const command = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });

test('KR-22 同题四组各有三次独立试次，随机种子可复现且不输出裁定依据', () => {
  const plan = (seed: string) => {
    const result = command('plan', seed);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /8419|8420|expected|evidence|GOLD/);
    return JSON.parse(result.stdout) as Array<{ id: string; question: string; group: string }>;
  };
  const trials = plan('kr22-01');
  assert.deepEqual(trials, plan('kr22-01'));
  assert.notDeepEqual(trials, plan('kr22-02'));
  assert.equal(new Set(trials.map(trial => trial.id)).size, trials.length);
  assert.ok(new Set(trials.map(trial => trial.question)).size >= 5);
  for (const question of new Set(trials.map(trial => trial.question))) {
    const questionTrials = trials.filter(trial => trial.question === question);
    assert.equal(questionTrials.length, 12);
    for (const group of ['source-only', 'old-old', 'new-old', 'new-rebuilt']) {
      assert.equal(questionTrials.filter(trial => trial.group === group).length, 3);
    }
  }
});

test('KR-22 无工具试次只交付本题原件和问题，原件漂移后拒绝生成材料', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ontowick kr-22 test '));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const project = join(scratch, 'warehouse', 'source-only', 'warehouse');
  mkdirSync(project, { recursive: true });
  const sentinel = '本题脱敏依据';
  const stateFile = join(scratch, 'state.json');
  writeFileSync(join(scratch, 'held-out.md'), '独立裁定专用材料');
  writeFileSync(join(project, 'different-question.md'), '其他题原件');
  for (const name of ['selection.md', 'confirm.md']) writeFileSync(join(project, name), sentinel);
  const digest = createHash('sha256').update(sentinel).digest('hex');
  writeFileSync(stateFile, JSON.stringify({
    scratch, originals: { 'warehouse/selection.md': digest, 'warehouse/confirm.md': digest }, revisions: {},
  }));
  const trials = JSON.parse(command('plan', 'packet-test').stdout);
  const trial = trials.find(row => row.question === 'W02' && row.group === 'source-only');
  const result = command('packet', stateFile, 'packet-test', trial.id);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /warehouse\/confirm\.md#L1-L1\s+1 本题脱敏依据/);
  assert.doesNotMatch(result.stdout, /独立裁定专用材料|其他题原件|查询回执|source-only/);
  writeFileSync(join(project, 'confirm.md'), '已漂移');
  assert.notEqual(command('packet', stateFile, 'packet-test', trial.id).status, 0);
});

test('KR-22 揭盲前冻结裁定，题级答对与引用缺项分别保留', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'ontowick kr-22 blind '));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const review = join(scratch, 'review');
  mkdirSync(review);
  writeFileSync(join(review, 'anonymous.json'), JSON.stringify({ answers: [{
    id: 'P02', claims: [{ statement: '待核对引用', citations: [] }], firstDecision: 'adopt', gaps: [],
  }] }));
  const marks = join(scratch, 'marks.json');
  writeFileSync(marks, JSON.stringify([{
    blind: 'anonymous', id: 'P02', missing: [2], withoutSupport: [3], unsupportedClaims: [1], errors: [], critical: false,
  }]));
  const scorer = fileURLToPath(new URL('../experiments/kr-22/codex-results.mjs', import.meta.url));
  const freeze = () => spawnSync(process.execPath, [scorer, 'freeze', scratch, marks], { encoding: 'utf8' });
  const result = freeze();
  assert.equal(result.status, 0, result.stderr);
  const [judgment] = JSON.parse(readFileSync(join(scratch, 'judgments.json'), 'utf8'));
  assert.equal(judgment.ready, false);
  assert.equal(judgment.points, 3);
  assert.equal(judgment.cited, 2);
  assert.equal(judgment.supportedClaims, 0);
  assert.equal(judgment.decision, 'adopt');
  assert.notEqual(freeze().status, 0);
});
