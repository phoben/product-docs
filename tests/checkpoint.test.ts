import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createRun, resumeRun, submitRun } from '../src/core/runs.ts';
import { checkpointJournal, readCheckpoint, recoverCheckpoint, saveTaskCheckpoint } from '../src/core/checkpoint.ts';
import { executeCodexHook } from '../src/core/hook.ts';
import { initialize, uninstall } from '../src/core/install.ts';

const execute = promisify(execFile);
const hook = (root: string, kind: string, session = 'session-a') => executeCodexHook(root, { hook_event_name: kind, session_id: session, cwd: root });
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-checkpoint-'));
  await mkdir(join(root, 'source'));
  await writeFile(join(root, 'source/app.js'), '员工提交申请');
  return root;
}
test('真实创建、受阻、提交与原生入口闭环；不手写检查点，多个待办互不覆盖', async () => {
  const root = await project();
  try {
    const first = await createRun(root, 'source'), second = await createRun(root, 'source');
    assert.deepEqual(new Set((await hook(root, 'SessionStart')).result.pending_runs), new Set([first.run_id, second.run_id]));
    await cp('examples/minimal', second.task.allowed_output, { recursive: true });
    async function replace(directory: string) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await replace(path);
        else if (entry.name.endsWith('.json')) await writeFile(path, (await readFile(path, 'utf8')).replaceAll('source_00000000-0000-4000-8000-000000000001', second.source.source_id).replaceAll('fixture-v1', second.source.snapshot_id));
      }
    }
    await replace(second.task.allowed_output);
    assert.equal((await submitRun(root, second.run_id, second.task.allowed_output)).status, 'completed');
    await writeFile(join(root, 'source/app.js'), '员工提交时必须填写原因');
    assert.equal((await resumeRun(root, first.run_id)).status, 'blocked');
    assert.deepEqual((await hook(root, 'SessionStart', 'next-session')).result.pending_runs, [first.run_id]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('显式 CLI 保存完整版本建议，Stop 去重，无退出事件也恢复；自身变化仍保留真实待办', async () => {
  const root = await project();
  try {
    const task = await createRun(root, 'source');
    const data = { source_versions: task.task.source_versions, scope: ['申请提交'], suggestion: { business_impact: '新增必填原因', reason: '固定规则发生变化', actions: ['复核提交前提'], environment: '尚待测试部署' }, origin: 'business' };
    const path = join(root, 'advice.json');
    const cli = resolve('src/index.ts');
    await writeFile(path, JSON.stringify(data));
    await execute(process.execPath, [cli, 'checkpoint', path, '--json'], { cwd: root });
    await writeFile(path, JSON.stringify({ ...data, scope: ['生成资料自身变化'], origin: 'product-docs' }));
    await execute(process.execPath, [cli, 'checkpoint', path, '--json'], { cwd: root });
    assert.deepEqual((await readCheckpoint(root)).scope, data.scope);
    assert.equal((await hook(root, 'SessionStart', 'before-any-stop')).result.reminders.length, 1);
    assert.equal((await hook(root, 'SessionStart', 'before-any-stop')).result.reminders.length, 0);
    assert.equal((await hook(root, 'Stop')).result.status, 'deduplicated');
    const started = (await hook(root, 'SessionStart', 'after-crash')).result;
    assert.equal(started.reminders.length, 1);
    assert.deepEqual(started.pending_runs, [task.run_id]);
    await execute(process.execPath, [cli, 'checkpoint', 'resolve', started.reminders[0].id, '已更新前提并复核提示'], { cwd: root });
    assert.equal((await hook(root, 'SessionStart', 'resolved')).result.reminders.length, 0);
    assert.deepEqual((await readCheckpoint(root)).pending_runs, [task.run_id]);
    await writeFile(path, JSON.stringify({ ...data, origin: 'product-docs' }));
    await execute(process.execPath, [cli, 'checkpoint', path], { cwd: root });
    assert.equal((await hook(root, 'Stop')).result.reminders.length, 0);
    assert.deepEqual((await hook(root, 'SessionStart', 'docs-only')).result.pending_runs, [task.run_id]);
    await writeFile(path, JSON.stringify({ ...data, source_versions: {} }));
    await assert.rejects(execute(process.execPath, [cli, 'checkpoint', path], { cwd: root }), /完整的来源版本向量/);
    assert.deepEqual((await readCheckpoint(root)).source_versions, task.task.source_versions);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('资料目录配置为项目根时仍能创建待办并恢复', async () => {
  const root = await project();
  try {
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: '.' }));
    const task = await createRun(root, resolve('fixtures/python-cli'));
    assert.deepEqual((await readCheckpoint(root)).pending_runs, [task.run_id]);
    assert.deepEqual((await hook(root, 'SessionStart')).result.pending_runs, [task.run_id]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('任务保存中断保留现场，回调只诊断，恢复依据实际任务且拒绝覆盖人工检查点', async () => {
  const root = await project();
  try {
    await initialize(root);
    const task = await createRun(root, 'source');
    await assert.rejects(saveTaskCheckpoint(root, { ...task, status: 'completed' }, async () => { throw new Error('模拟保存中断'); }), /模拟保存中断/);
    assert.match((await hook(root, 'SessionStart')).stdout, /同步中断/);
    await assert.rejects(uninstall(root), /checkpoint recover/);
    assert.equal((await recoverCheckpoint(root)).recovered, true);
    assert.deepEqual((await readCheckpoint(root)).pending_runs, [task.run_id]);
    await assert.rejects(saveTaskCheckpoint(root, { ...task, status: 'completed' }, async () => {
      const file = join(root, '.product-docs/runs', task.run_id, 'run.json');
      await writeFile(file, JSON.stringify({ ...task, status: 'completed' }));
      throw new Error('模拟任务已保存但检查点未提交');
    }));
    const checkpoint = join(root, 'docs/product/provenance/hooks/checkpoint.json');
    const original = await readFile(checkpoint, 'utf8');
    await writeFile(checkpoint, original + ' ');
    await assert.rejects(recoverCheckpoint(root), /其他写入者/);
    assert.ok(await readFile(join(root, checkpointJournal), 'utf8'));
    await writeFile(checkpoint, original);
    assert.equal((await recoverCheckpoint(root)).recovered, true);
    assert.deepEqual((await hook(root, 'SessionStart', 'recovered')).result.pending_runs, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
