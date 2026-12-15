import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { access, appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const [executable, project, evidence, mode, ...extra] = process.argv.slice(2);
assert.ok(executable && project && evidence && !extra.length && [undefined, '--current-config', '--startup'].includes(mode),
  '用法：node scripts/validate-ow43-trust.mjs <Codex 二进制> <已安装项目> <本机原始日志> [--current-config|--startup]');
const cwd = resolve(project);
const binary = resolve(executable);
await access(binary);
const hookPath = join(cwd, '.codex/hooks.json');
const config = await readFile(hookPath);
const definition = JSON.parse(config);
const events = Object.keys(definition.hooks).sort();
assert.deepEqual(events, ['SessionEnd', 'SessionStart', 'Stop'], '请为隔离项目安装候选包生成的 Codex Hook');
const current = mode === '--current-config';
const startup = mode === '--startup';
if (!current) assert.ok(!definition.state, '请使用尚未审核的新项目配置');
const eventFile = join(cwd, 'docs/product/provenance/hooks/native-events.jsonl');
if (startup) await assert.rejects(access(eventFile), { code: 'ENOENT' }, '启动探针须在未产生原生事件的新验收项目运行');
await writeFile(evidence, '', { flag: 'wx' });
const env = current ? process.env : { ...process.env, CODEX_HOME: await mkdtemp(join(tmpdir(), 'ow43-codex-')) };
const child = spawn(binary, ['app-server', '--disable', 'plugins'], {
  cwd, windowsHide: true, env, stdio: ['pipe', 'pipe', 'ignore'],
});
const closed = once(child, 'close').then(([code]) => ({ code }), error => ({ error }));
const timer = setTimeout(() => child.kill(), 30000);
const lines = createInterface({ input: child.stdout });
const responses = lines[Symbol.asyncIterator]();
const send = message => child.stdin.write(JSON.stringify(message) + '\n');
async function request(id, method, params) {
  send({ id, method, params });
  for (;;) {
    const { done, value } = await responses.next();
    assert.ok(!done, `Codex 提前退出，未收到 ${method} 响应`);
    await appendFile(evidence, value + '\n');
    const reply = JSON.parse(value);
    if (reply.id !== id) continue;
    assert.ok(!reply.error, `Codex 拒绝 ${method}，错误码 ${reply.error?.code}`);
    return reply.result;
  }
}

let summary;
try {
  await request(1, 'initialize', {
    clientInfo: { name: 'ow43_trust_probe', version: '1' },
    capabilities: { experimentalApi: true },
  });
  send({ method: 'initialized' });
  // 只请求宿主读取配置及信任状态，不创建线程或发送模型请求。
  const result = await request(2, 'hooks/list', { cwds: [cwd] });
  assert.equal(result.data.length, 1);
  const { hooks, errors, warnings } = result.data[0];
  const reported = hooks.filter(hook => resolve(hook.sourcePath) === hookPath)
    .map(hook => ({ event: hook.eventName, trust: hook.trustStatus, enabled: hook.enabled }))
    .sort((a, b) => a.event.localeCompare(b.event, 'en'));
  if (startup) {
    assert.ok(reported.every(hook => hook.trust === 'untrusted'), '启动探针发现已审核的项目回调');
    // 仅创建空白临时线程以触发宿主启动阶段。探针没有发送 turn/start 或提交提示词。
    const result = await request(3, 'thread/start', { cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' });
    assert.ok(result.thread.id);
  }
  const state = reported.length ? 'listed' : 'not_listed';
  summary = {
    platform: process.platform, model_turns: 0, project_hook_config_unchanged: true,
    configured_events: events, config_scope: current ? 'current' : 'empty', state, reported,
    errors: errors.length, warnings: warnings.length, empty_thread_started: startup,
    transcript_sha256: createHash('sha256').update(await readFile(evidence)).digest('hex'),
  };
  if (errors.length || (reported.length && reported.length !== events.length)
    || (!current && reported.some(hook => hook.trust !== 'untrusted'))) {
    process.exitCode = 1;
  }
} finally {
  child.stdin.end();
  lines.close();
  const { code, error } = await closed;
  clearTimeout(timer);
  assert.ifError(error);
  if (code !== 0) process.exitCode = 1;
}
assert.deepEqual(await readFile(hookPath), config);
if (startup) {
  await assert.rejects(access(eventFile), { code: 'ENOENT' });
  summary.native_events_written = 0;
}
console.log(JSON.stringify(summary, null, 2));
