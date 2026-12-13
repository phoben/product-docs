import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const entry = resolve(process.env.KR13_ENTRY ?? 'src/index.ts');

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ['--import', './probe.mjs', entry, ...args, '--json'],
    { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.ok(result.stdout, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(result.status, body.status === 'blocked' ? 1 : 0, result.stderr);
  return body;
}

test('空库且 Git 和任务路径不可用时，逐题查询保留缺口且没有可收尾的任务', t => {
  const root = mkdtempSync(join(tmpdir(), 'KR-13 只读项目 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs'));
  writeFileSync(join(root, '.product-docs/inputs'), '不可写入任务文件');
  writeFileSync(join(root, '.product-docs/tasks'), '不可写入收据');
  writeFileSync(join(root, 'probe.mjs'), `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    const execFile = childProcess.execFile;
    childProcess.execFile = (file, args, options, callback) => {
      if (file === 'git') throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
      return execFile(file, args, options, callback);
    };
    childProcess.execFile[promisify.custom] = (file, ...args) => file === 'git'
      ? childProcess.execFile(file, ...args) : promisify(execFile)(file, ...args);
    syncBuiltinESMExports();
  `);

  for (const question of ['剩余应收数量', '待上架数量', '原仓选位', 'U01']) {
    const result = cli(root, 'context', question, '--read-only');
    assert.equal(result.status, 'needs_agent');
    assert.equal(result.goal, question);
    assert.equal(result.task_id, null);
    assert.equal(result.checkpoint, null);
    assert.equal(result.git_head_status, 'unavailable');
    assert.deepEqual(result.questions.map(({ status, code }: { status: string; code: string }) => [status, code]),
      [['gap', 'EVIDENCE_REQUIRED']]);
  }
  const batch = cli(root, 'context', '核对收货上架四件事', '剩余应收数量', '待上架数量', '原仓选位', 'U01', '--read-only');
  assert.equal(batch.status, 'needs_agent');
  assert.equal(batch.goal, '核对收货上架四件事');
  assert.equal(batch.task_id, null);
  assert.deepEqual(batch.questions.map(({ id, status }: { id: string; status: string }) => [id, status]),
    [['q1', 'gap'], ['q2', 'gap'], ['q3', 'gap'], ['q4', 'gap']]);
  assert.equal(cli(root, 'finish', 'read-only', '--attempt', 'trial').status, 'blocked');
  assert.deepEqual(readdirSync(join(root, '.product-docs')).sort(), ['inputs', 'tasks']);
});
