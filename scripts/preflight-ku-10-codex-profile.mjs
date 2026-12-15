import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const home = process.env.ONTOWICK_CODEX_VERIFICATION_HOME;
assert.ok(home && process.env.CODEX_HOME === home, '请使用对应隔离配置的 PowerShell 入口');
assert.equal(realpathSync(process.cwd()), realpathSync(home));
const profile = JSON.parse(readFileSync(join(home, 'verification-profile.json'), 'utf8'));
assert.equal(profile.profile_id, 'ku119-cc365b7d');
assert.equal(profile.codex_executable, process.env.ONTOWICK_CODEX_VERIFICATION_BIN);
assert.ok(!existsSync(join(home, 'auth.json')), '该入口只复核未登录的新配置，请由协调者验证官方登录后的账户');
const binary = resolve(profile.codex_executable);
const login = spawnSync(binary, ['login', 'status'], { cwd: home, encoding: 'utf8', windowsHide: true, timeout: 10000 });
assert.ok(login.status === 1 && /not logged in/i.test((login.stdout ?? '') + (login.stderr ?? '')),
  '未能证实隔离配置处于未登录状态');
const adapter = pathToFileURL(join(profile.installed_dist, 'adapters/hosts/verification.js'));
const { nativeVerificationHost } = await import(adapter.href);
const allowed = new Set(['initialize', 'initialized', 'config/read', 'thread/start', 'mcpServerStatus/list']);
const records = [];

for (const model of ['gpt-6.2-sol', 'gpt-6.1-terra']) {
  const methods = [];
  let setup;
  let mcp;
  let intercepted = false;
  const pending = new Map();
  const host = nativeVerificationHost('codex', (_host, args, options) => {
    assert.equal(options.env.CODEX_HOME, home);
    assert.ok(args[0] === 'app-server' || args.join(' ') === 'mcp list --json');
    const child = spawn(binary, args, options);
    if (args[0] !== 'app-server') return child;
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      const method = pending.get(response.id);
      if (method === 'thread/start' && response.result) {
        const thread = response.result;
        setup = { model: thread.model, effort: thread.reasoningEffort, ephemeral: thread.thread?.ephemeral === true,
          sandbox: thread.sandbox?.type, instruction_sources: thread.instructionSources?.length ?? null };
      }
      if (method === 'mcpServerStatus/list' && response.result) mcp = response.result.data?.length ?? null;
    });
    const stdin = child.stdin;
    stdin.on('error', () => {});
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        const request = JSON.parse(chunk.toString());
        if (!allowed.has(request.method)) {
          intercepted = true;
          child.kill();
          done(new Error('零模型护栏拒绝继续'));
          return;
        }
        methods.push(request.method);
        if (request.id !== undefined) pending.set(request.id, request.method);
        stdin.write(chunk, done);
      },
      final(done) { stdin.end(done); },
    });
    return child;
  });
  const result = await host({ model, effort: 'medium', materials: [] }, async () => undefined, AbortSignal.timeout(25_000));
  records.push({ requested_model: model, methods, thread: setup ?? null, mcp_status_entries: mcp ?? null,
    model_turn_intercepted: intercepted, adapter_outcome: result.status, reason: result.reason ?? null });
}

assert.ok(!existsSync(join(home, 'auth.json')), '未登录预检后出现账户文件，停止');
const isolated = records.every(record => record.thread?.instruction_sources === 0 &&
  record.mcp_status_entries === 0 && record.model_turn_intercepted);
console.log(JSON.stringify({ profile_id: profile.profile_id, logged_in: false, auth_file_present: false,
  isolated_thread_preflight_passed: isolated, records, model_turns: 0 }, null, 2));
