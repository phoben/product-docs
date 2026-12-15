import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const [dist, binary] = process.argv.slice(2);
assert.ok(dist && binary, '用法：node scripts/probe-ku-10-codex-child.mjs 已安装dist Codex.exe');
const { nativeVerificationHost } = await import(pathToFileURL(join(resolve(dist), 'adapters/hosts/verification.js')).href);
const allowed = new Set(['initialize', 'initialized', 'config/read', 'thread/start', 'mcpServerStatus/list']);
const methods = [];
let intercepted = false;
const host = nativeVerificationHost('codex', (_host, args, options) => {
  assert.ok(args[0] === 'app-server' || args.join(' ') === 'mcp list --json');
  const child = spawn(resolve(binary), args, options);
  if (args[0] !== 'app-server') return child;
  const stdin = child.stdin;
  stdin.on('error', () => {});
  // 本脚本只复验实际适配器的初始化分支，模型请求即使被构造也无法发送。
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      const request = JSON.parse(chunk.toString());
      if (!allowed.has(request.method)) {
        intercepted = true;
        child.kill();
        done(new Error('离线预检拦下了非只读 RPC'));
        return;
      }
      methods.push(request.method);
      stdin.write(chunk, done);
    },
    final(done) { stdin.end(done); },
  });
  return child;
});
const result = await host({ model: 'gpt-6.1-terra', effort: 'medium', materials: [] },
  async () => undefined, AbortSignal.timeout(25_000));
assert.equal(result.status, 'paused');
console.log(JSON.stringify({ status: result.status, reason: result.reason, charge: result.charge,
  methods, non_readonly_intercepted: intercepted, model_turns: 0 }, null, 2));
