import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../fixtures/ow-16/run.ts', import.meta.url));
const cli = process.env.OW16_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));

test('固定的八个样例可独立复跑，保留诊断对象和应检分母', async () => {
  const expected = [
    ['V01', 'passed', [], 1],
    ['V02', 'failed', ['MISSING_BASIS'], 1],
    ['V03', 'failed', ['EVIDENCE_MISSING'], 1],
    ['V04', 'failed', ['RULE_CONFLICT'], 2],
    ['V05', 'failed', ['MISSING_TYPE'], 1],
    ['V06', 'blocked', ['STALE_EVIDENCE'], 1],
    ['V07', 'passed', [], 2],
    ['V08', 'failed', ['MISSING_TARGET'], 1],
  ] as const;
  await Promise.all(expected.map(async ([id, status, codes, total]) => {
    const { stdout } = await exec(process.execPath, [entry, id, '2.0']);
    const report = JSON.parse(stdout);
    assert.equal(report.case, id);
    assert.equal(report.matches, true);
    assert.equal(report.actual.status, status);
    assert.deepEqual(report.actual.diagnostics.map((diagnostic: { code: string }) => diagnostic.code), codes);
    assert.equal(report.targets.total, total);
    assert.equal(report.targets.found, id === 'V08' ? 0 : total);
    for (const item of report.actual.diagnostics) {
      assert.ok(item.check_id && item.version && item.level && item.object && item.expected && item.actual && item.follow_up);
    }
    if (id === 'V04') {
      assert.deepEqual(report.actual.diagnostics[0].intersection, {
        warehouse: 'A 仓', perspective: '业务约定', valid_from: '2026-12-12', valid_until_exclusive: '2027-01-01',
      });
    }
    if (id === 'V07') assert.deepEqual(report.actual.queries.map((query: { percent: number }) => query.percent), [5, 10]);
  }));
});

test('比较两个固定版本时定位真正变化的检查并保留八个样例各自的结果', async () => {
  const { stdout } = await exec(process.execPath, [entry, 'compare', '1.0', '2.0']);
  const report = JSON.parse(stdout);
  assert.deepEqual(report.before.cases, { matched: 8, total: 8 });
  assert.deepEqual(report.after.controls, { passed: 2, total: 2 });
  assert.deepEqual(report.after.defects, { matched: 6, total: 6 });
  assert.deepEqual(report.changes.map((item: { case: string; checks: string[] }) => [item.case, item.checks]),
    [['V04', ['rule-overlap']]]);
  assert.equal(report.changes[0].after.diagnostics[0].related.evidence.length, 2);
});

test('开发检查执行格式校验，异常时返回受阻并可按原输入恢复', async t => {
  const root = await mkdtemp(join(tmpdir(), 'OW-16 开发检查 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = join(root, '.product-docs/quality/check-set.json');
  const input = join(root, '.product-docs/inputs/knowledge.json');
  await mkdir(join(root, '.product-docs/quality'), { recursive: true });
  await mkdir(join(root, '.product-docs/inputs'), { recursive: true });
  const caseFile = new URL('../fixtures/ow-03/warehouse.json', import.meta.url);
  const agreement = new URL('../fixtures/ow-03/agreement.md', import.meta.url);
  await writeFile(join(root, 'agreement.md'), await readFile(agreement));
  const draft = JSON.parse(await readFile(caseFile, 'utf8'));
  draft.records[2].value.base = undefined;
  await writeFile(input, JSON.stringify(draft));
  const run = async () => {
    const result = await exec(process.execPath, [cli, 'knowledge', 'quality', '--json'], { cwd: root }).catch(error => error);
    return JSON.parse(result.stdout);
  };
  await writeFile(settings, '坏文件');
  assert.equal((await run()).code, 'CHECKER_UNAVAILABLE');
  await writeFile(settings, '{"version":"2.0"}');
  const checked = await run();
  assert.equal(checked.check_set.stage, 'development');
  assert.equal(checked.diagnostics[0].code, 'MISSING_BASIS');
  await writeFile(input, await readFile(caseFile));
  assert.equal((await run()).status, 'passed');
});
