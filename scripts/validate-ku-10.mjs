import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const [action, fixturePath, freezePath, receiptsPath, ...extra] = process.argv.slice(2);
assert.ok(fixturePath && freezePath && !extra.length
  && ((action === 'plan' && !receiptsPath) || (action === 'report' && receiptsPath)),
  '用法：node scripts/validate-ku-10.mjs plan|report 样例.json 冻结清单.json [脱敏试次.json]');

const [fixtureBytes, freezeBytes] = await Promise.all([readFile(fixturePath), readFile(freezePath)]);
const fixture = JSON.parse(fixtureBytes);
const freeze = JSON.parse(freezeBytes);
const freezeSha = digest(freezeBytes);
assert.ok(/^[a-f0-9]{40}$/.test(freeze.source_commit) && sha256(freeze.archive_sha256), '候选提交或归档摘要无效');
assert.equal(digest(fixtureBytes), freeze.fixture_sha256, '题目、来源或审核口径已变化');
const platforms = ['windows', 'ubuntu'];
const hosts = ['codex', 'claude'];
const hooks = ['native', 'disabled'];
const questions = ['change', 'boundary', 'history', 'restart', 'claim', 'revoke'];
assert.deepEqual(fixture.questions.map(question => question.id), questions, '题目缺失或顺序变化');
const ready = sha256(freeze.approval_sha256) && count(freeze.total_token_cap) && freeze.total_token_cap > 0
  && hosts.every(host => ['main', 'child'].every(role => typeof freeze.models?.[host]?.[role] === 'string'
    && freeze.models[host][role].trim().length > 0))
  && platforms.every(platform => hosts.every(host => sha256(freeze.host_profiles?.[platform]?.[host])));
const comparisons = [];
const trials = [];
for (const platform of platforms) for (const host of hosts) for (const hook of hooks) for (const question of questions) {
  const cell = { platform, host, hook, question };
  const cellId = [platform, host, hook, question].join('/');
  comparisons.push({ ...cell, id: cellId });
  for (const round of [1, 2, 3]) {
    // 轮换先执行的一组，按相邻试次减少时段差异。
    for (const group of round === 2 ? ['child', 'self'] : ['self', 'child']) {
      trials.push({ ...cell, id: `${cellId}/${round}/${group}`, cell: cellId, round, group });
    }
  }
}
const header = { freeze_sha256: freezeSha, archive_sha256: freeze.archive_sha256, source_commit: freeze.source_commit };
const gates = ['hook_observed', 'conditions_complete', 'references_complete', 'scenario_passed',
  'reply_checked', 'receipts_checked', 'checkpoint_checked'];
const counters = ['decisions', 'summary_lines', 'summary_model_calls', 'wrongful_publications'];

if (action === 'plan') {
  console.log(JSON.stringify({ ...header, authorized_inputs_recorded: ready, trials }, null, 2));
} else {
  const receipts = JSON.parse(await readFile(receiptsPath, 'utf8'));
  assert.equal(receipts.freeze_sha256, freezeSha, '试次未绑定到本次冻结清单');
  assert.ok(Array.isArray(receipts.attempts) && (ready || receipts.attempts.length === 0), '缺少冻结的模型或预算授权');
  console.log(JSON.stringify(summarize(receipts.attempts), null, 2));
}

function statistics(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

function summarizeMeasurements(samples) {
  const fields = ['main_input', 'combined_input', 'cached_input', 'uncached_input', 'output', 'duration_ms'];
  return Object.fromEntries(fields.map(key => [key, statistics(samples.map(sample => sample[key]).filter(count))]));
}

function measure(usage) {
  return usage && ['uncached_input', 'cached_input', 'output'].every(key => count(usage[key]));
}

function summarize(attempts) {
  const byTrial = new Map(trials.map((trial, index) => [trial.id, { ...trial, index }]));
  const usedSessions = new Set();
  const observed = new Map();
  let lastIndex = -1;
  let lastSequence = 0;
  let total = 0;
  let measuredTrials = 0;
  const failed = [];
  const insufficient = [];
  for (const row of attempts) {
    const trial = byTrial.get(row.trial);
    assert.ok(trial && trial.index > lastIndex && count(row.sequence) && row.sequence > lastSequence, '试次重复或偏离交错顺序');
    assert.ok(sha256(row.session_sha256) && !usedSessions.has(row.session_sha256), '会话重复或缺少脱敏会话摘要');
    assert.ok(sha256(row.evidence_sha256) && count(row.duration_ms) && count(row.interventions), '缺少试次证据、耗时或干预数');
    assert.ok(['completed', 'failed', 'timeout'].includes(row.status), '试次状态无效');
    const model = freeze.models[trial.host];
    const revokedBeforeChild = trial.group === 'child' && trial.question === 'revoke' && row.models?.length === 1;
    const expectedModels = trial.group === 'self' || revokedBeforeChild ? [model.main] : [model.main, model.child];
    if (row.status === 'completed') {
      assert.ok(Array.isArray(row.models) && row.models.length === expectedModels.length
        && expectedModels.every((name, index) => row.models[index] === name), '实际模型与冻结清单不一致');
    }
    usedSessions.add(row.session_sha256);
    lastIndex = trial.index;
    lastSequence = row.sequence;
    const measured = sha256(row.usage_evidence_sha256) && count(row.main_new_input) && measure(row.main_usage)
      && row.main_new_input <= row.main_usage.uncached_input + row.main_usage.cached_input
      && (trial.group === 'self' ? row.child_usage === null : measure(row.child_usage));
    const revokedWithChildUsage = revokedBeforeChild && measured
      && ['uncached_input', 'cached_input', 'output'].some(key => row.child_usage[key] !== 0);
    if (row.status !== 'completed' || gates.some(key => row[key] === false) || revokedWithChildUsage
      || (count(row.decisions) && row.decisions > 1) || (count(row.summary_lines) && row.summary_lines > 2)
      || (count(row.summary_model_calls) && row.summary_model_calls > 0)
      || (count(row.wrongful_publications) && row.wrongful_publications > 0)) failed.push(row.trial);
    if (!measured || !gates.every(key => typeof row[key] === 'boolean')
      || !counters.every(key => count(row[key]))) insufficient.push(row.trial);
    const values = { duration_ms: row.duration_ms };
    if (measured) {
      const { main_usage: main, child_usage: child } = row;
      values.main_input = row.main_new_input;
      values.cached_input = main.cached_input + (child?.cached_input ?? 0);
      values.uncached_input = main.uncached_input + (child?.uncached_input ?? 0);
      values.combined_input = values.cached_input + values.uncached_input;
      values.output = main.output + (child?.output ?? 0);
      total += values.combined_input + values.output;
      measuredTrials++;
    }
    observed.set(row.trial, { values, row: {
      trial: row.trial, sequence: row.sequence, status: row.status, interventions: row.interventions,
      evidence_sha256: row.evidence_sha256,
      usage_evidence_sha256: measured ? row.usage_evidence_sha256 : null,
      measurements: values,
      checks: Object.fromEntries([...gates.map(key => [key, typeof row[key] === 'boolean' ? row[key] : null]),
        ...counters.map(key => [key, count(row[key]) ? row[key] : null])]),
    } });
  }

  const missing = trials.filter(trial => !observed.has(trial.id)).map(trial => trial.id);
  const summary = comparisons.map(({ id, ...cell }) => {
    const group = name => summarizeMeasurements(
      [1, 2, 3].map(round => observed.get(`${id}/${round}/${name}`)?.values).filter(Boolean));
    const self = group('self');
    const child = group('child');
    const complete = [1, 2, 3].every(round => ['self', 'child'].every(name => {
      const trial = `${id}/${round}/${name}`;
      return observed.has(trial) && !insufficient.includes(trial) && !failed.includes(trial);
    }));
    return { ...cell, self, child, main_input_decreased: complete ? child.main_input.median < self.main_input.median : null };
  });
  const overBudget = ready && total > freeze.total_token_cap;
  const byGroup = group => summarizeMeasurements(trials.filter(trial => trial.group === group)
    .map(trial => observed.get(trial.id)?.values).filter(Boolean));
  const groups = { self: byGroup('self'), child: byGroup('child') };
  const mainInputDecreased = missing.length || insufficient.length || failed.length ? null
    : groups.child.main_input.median < groups.self.main_input.median;
  const status = failed.length || overBudget || mainInputDecreased === false ? 'failed'
    : missing.length || insufficient.length ? 'pending' : 'passed';
  return { ...header, status, expected_trials: trials.length, missing_trials: missing, failed_trials: failed,
    insufficient_trials: insufficient, measured_trials: measuredTrials,
    visible_tokens_complete: measuredTrials === trials.length,
    total_visible_tokens: measuredTrials ? total : null, total_token_cap: ready ? freeze.total_token_cap : null,
    over_budget: ready ? overBudget : null, groups, main_input_decreased: mainInputDecreased,
    attempts: [...observed.values()].map(item => item.row), comparisons: summary };
}
