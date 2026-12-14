import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rubric } from './review.mjs';

const load = path => JSON.parse(readFileSync(path, 'utf8'));
const hash = content => createHash('sha256').update(content).digest('hex');
const blindId = trialId => hash('review/' + trialId).slice(0, 16);
const print = value => console.log(JSON.stringify(value, null, 2));

function questionRows(path) {
  return readdirSync(path).sort().flatMap(file => load(join(path, file)).answers.map(answer => ({
    blind: file.replace(/\.json$/, ''), ...answer,
  })));
}

function sheet(directory) {
  const review = questionRows(join(directory, 'review'));
  for (const [id, checks] of Object.entries(rubric)) {
    console.log(id + ' ' + checks.map(([text], index) => (index + 1) + '=' + text).join(' | '));
  }
  for (const { blind, id, claims, firstDecision, gaps } of review) {
    console.log('\n' + blind + ' ' + id + ' ' + firstDecision + ' gaps=' + gaps.join(' / '));
    for (const claim of claims) {
      console.log(claim.statement + ' [' + claim.citations.map(path => path.replace(/^.*\/(?:[^/#]+\/)*([^/#]+#)/, '$1')).join(', ') + ']');
    }
  }
}

function freeze(directory, marksFile) {
  const review = questionRows(join(directory, 'review'));
  const marks = load(marksFile);
  const key = row => row.blind + '/' + row.id;
  const expected = new Map(review.map(row => [key(row), row]));
  assert.equal(marks.length, expected.size);
  const scored = marks.map(mark => {
    const row = expected.get(key(mark));
    assert.ok(row, '未知或重复裁定 ' + key(mark));
    expected.delete(key(mark));
    const total = rubric[row.id].length;
    const { missing, withoutSupport, errors, critical } = mark;
    const unsupportedClaims = mark.unsupportedClaims ?? [];
    const valid = indices => new Set(indices).size === indices.length
      && indices.every(index => Number.isSafeInteger(index) && index >= 1 && index <= total);
    assert.ok(valid(missing) && valid(withoutSupport) && withoutSupport.every(index => !missing.includes(index)));
    assert.ok(new Set(unsupportedClaims).size === unsupportedClaims.length && unsupportedClaims.every(
      index => Number.isSafeInteger(index) && index >= 1 && index <= row.claims.length,
    ));
    assert.ok(Array.isArray(errors) && errors.every(error => typeof error === 'string'));
    assert.equal(typeof critical, 'boolean');
    assert.ok(!critical || errors.length);
    return { ...mark, total, decision: row.firstDecision, statedClaims: row.claims.length,
      supportedClaims: row.claims.length - unsupportedClaims.length,
      points: total - missing.length, cited: total - missing.length - withoutSupport.length,
      gaps: row.gaps.length, answerSha256: hash(JSON.stringify(row)),
      ready: !missing.length && !withoutSupport.length && !critical };
  });
  const content = JSON.stringify(scored, null, 2);
  writeFileSync(join(directory, 'judgments.json'), content, { flag: 'wx' });
  print({ rows: scored.length, sha256: hash(content) });
}

function summarise(directory) {
  const decisions = new Map();
  const answersByKey = new Map(questionRows(join(directory, 'review')).map(
    row => [row.blind + '/' + row.id, hash(JSON.stringify(row))],
  ));
  for (const row of load(join(directory, 'judgments.json'))) {
    assert.equal(row.answerSha256, answersByKey.get(row.blind + '/' + row.id), '已裁定的答复发生变更');
    if (!decisions.has(row.blind)) decisions.set(row.blind, []);
    decisions.get(row.blind).push(row);
  }
  const manifest = load(join(directory, 'manifest.json'));
  const quantile = (values, p) => values.length ? values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1] : null;
  const rows = {};
  const threads = new Set();
  const rawFiles = new Set(readdirSync(join(directory, 'raw')));
  for (const trial of manifest.plan) {
    const row = rows[trial.key] ??= { attempted: 0, completed: 0, failures: [], times: [], tokens: [],
      points: {}, adopted: 0, held: 0, falseReleases: 0, falseBlocks: 0, errors: 0, userInterventions: 0,
      statedClaims: 0, supportedClaims: 0 };
    const raw = join(directory, 'raw', trial.id);
    if (!rawFiles.has(trial.id + '.started.json')) continue;
    row.attempted++;
    if (!rawFiles.has(trial.id + '.result.json')) {
      row.failures.push('interrupted');
      continue;
    }
    const receipt = load(raw + '.result.json');
    row.times.push(receipt.elapsedMs);
    if (receipt.thread) {
      assert.ok(!threads.has(receipt.thread), '检测到复用会话');
      threads.add(receipt.thread);
    }
    if (receipt.usage) row.tokens.push(receipt.usage);
    if (receipt.outcome !== 'completed') {
      row.failures.push(receipt.outcome);
      continue;
    }
    row.completed++;
    const answers = decisions.get(blindId(trial.id)) ?? [];
    assert.ok(answers.length, '有答复尚未盲评');
    for (const answer of answers) {
      const points = row.points[answer.id] ??= { correct: 0, cited: 0, expected: 0, complete: 0, total: 0 };
      points.correct += answer.points;
      points.cited += answer.cited;
      points.expected += answer.total;
      points.complete += Number(answer.ready);
      points.total++;
      row.errors += answer.errors.length;
      row.statedClaims += answer.statedClaims;
      row.supportedClaims += answer.supportedClaims;
      row.adopted += Number(answer.decision === 'adopt');
      row.held += Number(answer.decision === 'hold');
      row.falseReleases += Number(answer.decision === 'adopt' && !answer.ready);
      row.falseBlocks += Number(answer.decision === 'hold' && answer.ready);
    }
  }
  return Object.fromEntries(Object.entries(rows).sort().map(([group, { times, tokens, ...row }]) => {
    const sum = field => tokens.reduce((total, receipt) => total + receipt[field], 0);
    return [group, { ...row, p50Ms: quantile(times, 0.5), p95Ms: quantile(times, 0.95),
      usageReceipts: tokens.length, tokens: tokens.length && tokens.every(receipt => (
        ['input_tokens', 'cached_input_tokens', 'output_tokens'].every(field => Number.isSafeInteger(receipt[field]))
      )) ? { input: sum('input_tokens'), cachedInput: sum('cached_input_tokens'),
        uncachedInput: sum('input_tokens') - sum('cached_input_tokens'), output: sum('output_tokens') } : null }];
  }));
}

const [mode, directory, marks] = process.argv.slice(2);
if (mode === 'sheet') sheet(directory);
else if (mode === 'freeze') freeze(directory, marks);
else if (mode === 'summary') print(summarise(directory));
else throw new Error('用法：sheet <证据目录> | freeze <证据目录> <裁定文件> | summary <证据目录>');
