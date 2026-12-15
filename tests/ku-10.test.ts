import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('复跑候选门禁时在安装前拒绝字节不符的归档', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ku10-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, '候选 with spaces.tgz');
  writeFileSync(archive, '不是冻结归档');
  const result = spawnSync(process.execPath, [
    'scripts/validate-candidate.mjs', '--core-only', '--archive', archive, '--sha256', 'a'.repeat(64),
  ], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /候选归档 SHA-256 不一致/);
});

test('脱敏报告保留试次分母、比较用量并拒绝重复会话', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ku10-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = 'fixtures/ku-10/warehouse.json';
  const freeze = join(dir, 'freeze.json');
  const receipts = join(dir, 'receipts.json');
  const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
  const candidate = 'a'.repeat(64);
  const config = JSON.stringify({
    source_commit: 'b'.repeat(40), archive_sha256: candidate,
    fixture_sha256: sha256(readFileSync(fixture)),
    approval_sha256: 'c'.repeat(64), total_token_cap: 40_000,
    models: { codex: { main: 'test-main', child: 'test-child' }, claude: { main: 'test-main', child: 'test-child' } },
    host_profiles: { windows: { codex: 'f'.repeat(64), claude: 'f'.repeat(64) },
      ubuntu: { codex: 'f'.repeat(64), claude: 'f'.repeat(64) } },
  });
  writeFileSync(freeze, config);
  function run(action: string, ...args: string[]) {
    return spawnSync(process.execPath, ['scripts/validate-ku-10.mjs', action, fixture, freeze, ...args], { encoding: 'utf8' });
  }
  const planned = run('plan');
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.trials.length, 288);
  assert.deepEqual(plan.trials.slice(0, 6).map(row => row.group), ['self', 'child', 'child', 'self', 'self', 'child']);
  const rows = plan.trials.map((trial, index) => {
    const self = trial.group === 'self';
    return {
      trial: trial.id, session_sha256: sha256(String(index)), evidence_sha256: 'd'.repeat(64),
      sequence: index + 1, models: self ? ['test-main'] : ['test-main', 'test-child'],
      status: 'completed', duration_ms: index + 1, hook_observed: true,
      conditions_complete: true, references_complete: true, scenario_passed: true,
      reply_checked: true, receipts_checked: true, checkpoint_checked: true,
      wrongful_publications: 0, decisions: 1, summary_lines: 2, summary_model_calls: 0, interventions: 0,
      main_new_input: self ? 100 : 60,
      main_usage: { uncached_input: self ? 90 : 50, cached_input: 10, output: 4 },
      child_usage: self ? null : { uncached_input: 20, cached_input: 5, output: 2 },
      usage_evidence_sha256: 'e'.repeat(64), private_transcript: '不得出现在报告',
    };
  });
  const report = (attempts: unknown[]) => {
    writeFileSync(receipts, JSON.stringify({ freeze_sha256: sha256(config), attempts }));
    return run('report', receipts);
  };
  const partial = report(rows.slice(0, 1));
  assert.equal(partial.status, 0, partial.stderr);
  assert.equal(JSON.parse(partial.stdout).status, 'pending');
  assert.equal(JSON.parse(partial.stdout).missing_trials.length, 287);
  const overSummary = report([{ ...rows[0], summary_lines: 3 }]);
  const failed = JSON.parse(overSummary.stdout);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempts[0].checks.summary_lines, 3);
  const complete = report(rows);
  assert.equal(complete.status, 0, complete.stderr);
  assert.doesNotMatch(complete.stdout, /不得出现在报告/);
  const passed = JSON.parse(complete.stdout);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.comparisons[0].self.main_input.median, 100);
  assert.equal(passed.comparisons[0].child.combined_input.median, 85);
  assert.equal(passed.comparisons[0].self.duration_ms.p95, 5);
  assert.equal(passed.total_visible_tokens, 28_080);
  const revoked = rows.find(row => row.trial.endsWith('/revoke/1/child'))!;
  const stopped = report([{ ...revoked, models: ['test-main'],
    child_usage: { uncached_input: 0, cached_input: 0, output: 0 } }]);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(JSON.parse(stopped.stdout).measured_trials, 1);
  const duplicate = report([rows[0], { ...rows[1], session_sha256: rows[0].session_sha256 }]);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /会话重复/);
});
