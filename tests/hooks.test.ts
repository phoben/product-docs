import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { planCodexHooks, removeCodexHooks } from '../src/adapters/hosts/hooks.ts';
import { executeCodexHook } from '../src/core/hook.ts';

test('Codex Hook计划保留用户事件，重复受管安装无重复，修改后停止接管', () => {
  const existing = { description: '用户已有配置', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-script' }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'prompt-check' }] }] } };
  const first = planCodexHooks(process.cwd(), { cli_entry: resolve('dist/index.js'), existing });
  const config = JSON.parse(first.content);
  assert.equal(config.description, '用户已有配置');
  assert.equal(config.hooks.Stop.length, 2);
  assert.equal(config.hooks.SessionEnd[0].hooks[0].timeout, 3);
  assert.equal(first.requires_trust, true);
  assert.equal(planCodexHooks(process.cwd(), { cli_entry: resolve('dist/index.js'), existing: config, owned: first.owned }).content, first.content);
  assert.deepEqual(removeCodexHooks(config, first.owned), existing);
  config.hooks.Stop[1].hooks[0].timeout = 42;
  assert.throws(() => planCodexHooks(process.cwd(), { cli_entry: resolve('dist/index.js'), existing: config, owned: first.owned }), /用户修改/);
});

test('原生事件只处理既有检查点，输出正确协议并去重，不记录聊天原文', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-hook-'));
  try {
    const directory = join(root, 'docs/product/provenance/hooks');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'checkpoint.json'), JSON.stringify({ pending_runs: ['run-pending'], fingerprint: 'change-1', scope: ['申请'], suggestion: { business_impact: '申请条件已调整', reason: '固定变化已确认', actions: ['更新申请说明'], source_version: 'v2', environment: 'demo-v1' } }));
    const input = { session_id: 'session-1', cwd: root, hook_event_name: 'SessionStart', transcript_path: '不应读取的聊天文件' };
    const started = await executeCodexHook(root, input);
    assert.match(JSON.parse(started.stdout).hookSpecificOutput.additionalContext, /1 项/);
    assert.match(JSON.parse(started.stdout).hookSpecificOutput.additionalContext, /申请条件/);
    const stopped = await executeCodexHook(root, { ...input, hook_event_name: 'Stop', last_assistant_message: '不得记录的聊天原文' });
    assert.equal(stopped.result.status, 'deduplicated');
    assert.equal(JSON.parse(stopped.stdout).systemMessage, undefined);
    assert.equal((await executeCodexHook(root, { ...input, hook_event_name: 'Stop' })).result.status, 'deduplicated');
    const ended = await executeCodexHook(root, { ...input, hook_event_name: 'SessionEnd' });
    assert.equal(ended.stdout, '');
    const log = await readFile(join(directory, 'native-events.jsonl'), 'utf8');
    assert.equal(log.trim().split('\n').length, 4);
    assert.doesNotMatch(log, /聊天原文|transcript_path/);
    await assert.rejects(executeCodexHook(root, { ...input, cwd: tmpdir() }), /不属于安装项目/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Windows原生命令安全处理空格和引号路径，并将stdin传给Node', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pdocs hook & '路径 "));
  try {
    const entry = join(root, 'entry.mjs');
    await writeFile(entry, `let input='';for await(const part of process.stdin)input+=part;console.log(JSON.stringify({args:process.argv.slice(2),input:JSON.parse(input)}));`);
    const plan = planCodexHooks(root, { cli_entry: entry });
    const command = JSON.parse(plan.content).hooks.SessionStart[0].hooks[0].commandWindows;
    const encoded = command.split(' ').at(-1)!;
    const event = { session_id: 's', hook_event_name: 'SessionStart', cwd: root };
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { input: JSON.stringify(event), encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const received = JSON.parse(result.stdout.trim());
    assert.deepEqual(received.args, ['hook', '--root', root, '--owner', 'product-docs']);
    assert.deepEqual(received.input, event);
  } finally { await rm(root, { recursive: true, force: true }); }
});
