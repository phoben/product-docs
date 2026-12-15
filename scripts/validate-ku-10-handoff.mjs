import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [directory, cliPath, packets, ...extra] = process.argv.slice(2);
assert.ok(directory && cliPath && !extra.length, '用法：node scripts/validate-ku-10-handoff.mjs 已完成对照目录 新版CLI [新的离线输入目录]');
const root = resolve(directory);
const cli = resolve(cliPath);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const frozen = read(new URL('../docs/validation/KU-10-Claude成本对照数据.json', import.meta.url));
const planBytes = readFileSync(join(root, 'comparison-plan.json'));
assert.equal(sha(planBytes), frozen.plan_sha256);
const plan = JSON.parse(planBytes);
const common = [plan.question, plan.answer_requirements].join('\n') + '\n';
const ask = (binary, cwd, command, receipt) => JSON.parse(execFileSync(process.execPath, [
  binary, 'maintenance', 'verification', command, receipt, '--json',
], { cwd, encoding: 'utf8', windowsHide: true }));
const summary = text => ({ bytes: Buffer.byteLength(text), sha256: sha(text) });
const trials = [];
const envelopes = [];
for (const trial of frozen.trials.filter(item => item.arm === 'pair')) {
  const dir = join(root, trial.trial);
  const cwd = join(dir, 'warehouse');
  const originalCli = join(dir, 'node_modules/product-docs-workspace/dist/index.js');
  assert.equal(sha(readFileSync(originalCli)), read(join(dir, 'fixture.json')).cli_sha256);
  const original = ask(originalCli, cwd, 'candidate', trial.receipt_id);
  const compact = ask(cli, cwd, 'handoff', trial.receipt_id);
  assert.equal(original.status, 'submitted');
  assert.equal(compact.status, 'submitted');
  assert.equal(compact.receipt_id, trial.receipt_id);
  for (const key of ['summary', 'conditions', 'exceptions', 'pending']) {
    assert.deepEqual(compact.evidence[key], original.candidate.result[key]);
  }
  assert.deepEqual(compact.evidence.sources.flatMap(({ path, before, after }) =>
    [before, after].flatMap((lines, index) => lines.map(line => ({ path, version: index ? 'after' : 'before', line })))),
  original.candidate.result.citations);
  assert.deepEqual(compact.evidence.test_states, original.candidate.result.tests.map(test => test.result));
  assert.equal(compact.evidence.applicability, 'current');
  assert.deepEqual(compact.evidence.publication, { status: 'unpublished', review: 'blocked', code: 'MAINTENANCE_TEST_EVIDENCE_REQUIRED' });
  const oldPrompt = common + JSON.stringify({ receipt: trial.receipt_id, ...original.candidate.result });
  const compactPrompt = common + JSON.stringify(compact.evidence);
  const old = summary(oldPrompt);
  const proposed = summary(compactPrompt);
  assert.ok(proposed.bytes < old.bytes, '样例的紧凑交接必须比历史输入短');
  trials.push({ trial: trial.trial, old, proposed, difference_bytes: old.bytes - proposed.bytes,
    retained: ['summary', 'conditions', 'exceptions', 'sources', 'test_states', 'pending', 'applicability', 'publication'],
    frozen_grade: trial.rubric_passed });
  envelopes.push({ trial: trial.trial, old_prompt: oldPrompt, compact_prompt: compactPrompt,
    old_sha256: old.sha256, compact_sha256: proposed.sha256 });
}
if (packets) {
  mkdirSync(packets);
  for (const envelope of envelopes) {
    writeFileSync(join(packets, envelope.trial + '.json'), JSON.stringify(envelope, null, 2) + '\n', { flag: 'wx' });
  }
}
console.log(JSON.stringify({ historical_plan_sha256: frozen.plan_sha256, comparison: trials, model_calls: 0 }, null, 2));
