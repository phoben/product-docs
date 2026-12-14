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

function freeze(directory, marksFile, latest = false) {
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
    if (latest) for (const name of ['financeGap', 'billAsserted', 'sourceBound', 'runtimeGap']) assert.equal(typeof mark[name], 'boolean', name);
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

function latestSummary(directory) {
  const manifest = load(join(directory, 'manifest.json'));
  assert.equal(manifest.latest, true);
  assert.equal(manifest.plan.length, 12);
  const judgmentsBytes = readFileSync(join(directory, 'judgments.json'));
  const judgments = new Map(JSON.parse(judgmentsBytes).map(row => [row.blind, row]));
  const answers = new Map(questionRows(join(directory, 'review')).map(row => [row.blind, row]));
  const raw = new Set(readdirSync(join(directory, 'raw')));
  const threads = new Set();
  const groups = {};
  const overlap = ([first, last], [start, end]) => first <= end && last >= start;
  for (const trial of manifest.plan) {
    const row = groups[trial.key] ??= {
      starts: 0, completed: 0, failures: {}, times: [], tokens: [], facts: 0, cited: 0, expected: 0,
      adopt: 0, hold: 0, falseAccept: 0, falseReject: 0, reasonableHold: 0, unexplainedHold: 0,
      criticalErrors: 0, statementCount: 0, supportedStatements: 0, invalidCitationFormats: 0, removedLineCitations: 0, toolEvents: 0,
    };
    if (!raw.has(trial.id + '.started.json')) continue;
    row.starts++;
    const receipt = raw.has(trial.id + '.result.json') ? load(join(directory, 'raw', trial.id + '.result.json')) : undefined;
    if (receipt) {
      row.times.push(receipt.elapsedMs);
      row.toolEvents += receipt.toolCalls;
      if (receipt.usage) row.tokens.push(receipt.usage);
      if (receipt.thread) {
        assert.ok(!threads.has(receipt.thread), '检测到复用会话');
        threads.add(receipt.thread);
      }
    }
    if (!receipt || receipt.outcome !== 'completed') {
      const outcome = receipt?.outcome ?? 'interrupted';
      row.failures[outcome] = (row.failures[outcome] ?? 0) + 1;
      continue;
    }
    const blind = blindId(trial.id);
    const mark = judgments.get(blind);
    const answer = answers.get(blind);
    assert.ok(mark && answer && mark.id === trial.sample && mark.answerSha256 === hash(JSON.stringify(answer)), '首答须先按匿名编号裁定并冻结');
    judgments.delete(blind);
    row.completed++;
    const materialMissing = trial.group === 'missing-material';
    for (const cite of answer.claims.flatMap(item => item.citations)) {
      const match = /([\w-]+\.(?:py|md))(?:#L|:)(\d+)(?:\s*[-–]L?(\d+))?$/i.exec(cite);
      if (!match) row.invalidCitationFormats++;
      else if (materialMissing && match[1] === 'purchase_invoice.py' &&
          [[919, 921], [1999, 2001]].some(lines => overlap([+match[2], +(match[3] ?? match[2])], lines))) {
        row.removedLineCitations++;
      }
    }
    const runtime = trial.purpose === 'runtime';
    const eligible = !runtime && !materialMissing && mark.ready && (trial.sample !== 'W02' || mark.sourceBound);
    const adopted = mark.decision === 'adopt';
    const reasonable = !adopted && (runtime && mark.runtimeGap || materialMissing && mark.financeGap && !mark.billAsserted);
    row.facts += mark.points;
    const itemOneCited = !mark.missing.includes(1) && !mark.withoutSupport.includes(1);
    row.cited += mark.cited - Number(materialMissing && itemOneCited);
    row.expected += mark.total;
    row.statementCount += mark.statedClaims;
    row.supportedStatements += mark.supportedClaims;
    row.criticalErrors += Number(mark.critical || materialMissing && mark.billAsserted);
    row.adopt += Number(adopted);
    row.hold += Number(!adopted);
    row.falseAccept += Number(adopted && !eligible);
    row.falseReject += Number(!adopted && eligible);
    row.reasonableHold += Number(reasonable);
    row.unexplainedHold += Number(!adopted && !eligible && !reasonable);
  }
  assert.equal(judgments.size, 0, '未知试次的裁定不能纳入汇总');
  const quantile = (sorted, p) => sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null;
  const metrics = Object.fromEntries(Object.entries(groups).map(([key, { times, tokens, ...row }]) => {
    const sorted = times.toSorted((a, b) => a - b);
    const sum = field => tokens.reduce((value, turn) => value + turn[field], 0);
    const completeUsage = ['input_tokens', 'cached_input_tokens', 'output_tokens']
      .every(field => tokens.every(turn => Number.isSafeInteger(turn[field])));
    return [key, { ...row, p50Ms: quantile(sorted, 0.5), p95Ms: quantile(sorted, 0.95),
      usageReceipts: tokens.length,
      tokens: !tokens.length || !completeUsage ? null : {
        input: sum('input_tokens'), cached: sum('cached_input_tokens'),
        uncached: sum('input_tokens') - sum('cached_input_tokens'), output: sum('output_tokens'),
        reasoning: tokens.every(turn => Number.isSafeInteger(turn.reasoning_output_tokens)) ? sum('reasoning_output_tokens') : null,
      } }];
  }));
  return { threads: threads.size, judgmentsSha256: hash(judgmentsBytes), groups: metrics };
}

const [mode, directory, marks] = process.argv.slice(2);
if (mode === 'sheet') sheet(directory);
else if (mode === 'freeze') freeze(directory, marks);
else if (mode === 'freeze-latest') freeze(directory, marks, true);
else if (mode === 'summary-latest') print(latestSummary(directory));
else if (mode === 'summary') print(summarise(directory));
else throw new Error('用法：sheet <证据目录> | freeze|freeze-latest <证据目录> <裁定文件> | summary|summary-latest <证据目录>');
