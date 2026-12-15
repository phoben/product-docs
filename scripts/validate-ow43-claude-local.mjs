import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const [executable, directory, ...extra] = process.argv.slice(2);
assert.ok(executable && directory && !extra.length, '用法：node scripts/validate-ow43-claude-local.mjs <Claude 二进制> <接管项目父目录>');
const host = await realpath(resolve(executable));
const root = await realpath(resolve(directory));
const entry = join(root, 'node_modules/product-docs-workspace/dist/index.js');
const candidateSha = '722c7d0a139dbacb30abe645f3030bab7d6b63e0b4a004348bf83cc857ea6e9a';
const hash = value => createHash('sha256').update(value).digest('hex');
const archive = await readFile(join(root, 'candidate.tgz'));
assert.equal(hash(archive), candidateSha);
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
assert.equal(lock.packages['node_modules/product-docs-workspace'].integrity,
  'sha512-' + createHash('sha512').update(archive).digest('base64'));
const marker = JSON.parse(await readFile(join(root, 'ow43-candidate.json'), 'utf8'));
assert.equal(hash(await readFile(entry)), marker.entry_sha256);
const fixture = join(root, 'claude');
const baseline = JSON.parse(await readFile(join(fixture, '.product-docs/ow43-acceptance.json'), 'utf8'));
const checkpoint = join(fixture, 'docs/product/provenance/hooks/checkpoint.json');
const config = join(fixture, '.claude/settings.json');
assert.equal(hash(await readFile(checkpoint)), baseline.checkpoint_sha256);
assert.equal(hash(await readFile(config)), baseline.config_sha256);

// 恢复会写任务记录，在新样例执行，用户接管项目只读取。
const scratch = await mkdtemp(join(root, 'claude-local-'));
const fixtureCopy = join(scratch, '接续样例');
await mkdir(join(fixtureCopy, 'app'), { recursive: true });
await writeFile(join(fixtureCopy, 'app/request.js'), 'export const purpose = "合成接续";\n');
await mkdir(join(fixtureCopy, '.product-docs/inputs'), { recursive: true });
await writeFile(join(fixtureCopy, '.product-docs/inputs/init.json'), '{"hosts":["claude"],"sources":["app"],"hooks":false}\n');
const initialized = spawnSync(process.execPath, [entry, 'init', '--yes', '--json'], { cwd: fixtureCopy, encoding: 'utf8', timeout: 30000 });
assert.ifError(initialized.error);
assert.equal(initialized.status, 0, initialized.stderr);
assert.deepEqual(JSON.parse(initialized.stdout).registered_platforms, ['claude']);

const bashQuote = value => `'${value.replaceAll("'", "'\"'\"'")}'`;
const win = process.platform === 'win32';
const gitPath = path => win ? path.replaceAll('\\', '/').replace(/^([A-Z]):/i, (_, drive) => '/' + drive.toLowerCase()) : path;

function parseOutput(result) {
  assert.ok(!result.isError, 'Claude 本地工具拒绝执行或执行失败，原始响应保留在本机');
  const body = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  const parsed = JSON.parse(body);
  if (typeof parsed.stdout === 'string') return JSON.parse(parsed.stdout);
  return parsed;
}

async function useNativeServer(name, action) {
  const localHome = join(scratch, name);
  await mkdir(localHome);
  const log = join(localHome, 'stdio.ndjson');
  const server = spawn(host, ['mcp', 'serve'], { cwd: scratch, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CLAUDE_CONFIG_DIR: localHome, DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
      DISABLE_AUTOUPDATER: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
  const done = once(server, 'close').then(([code]) => ({ code }), error => ({ error }));
  const stop = setTimeout(() => server.kill(), 40000);
  const lines = createInterface({ input: server.stdout });
  const responses = lines[Symbol.asyncIterator]();
  let id = 0;
  const send = value => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const request = async (method, params = {}) => {
    const requestId = ++id;
    send({ id: requestId, method, params });
    while (true) {
      const { value, done } = await responses.next();
      assert.ok(!done, 'Claude 未返回本地工具响应');
      await appendFile(log, value + '\n');
      const reply = JSON.parse(value);
      if (reply.id !== requestId) continue;
      assert.ok(!reply.error, `Claude 拒绝 ${method}，错误码 ${reply.error?.code}`);
      return reply.result;
    }
  };
  const toolName = 'Bash';
  try {
    await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ow43_local', version: '1' } });
    send({ method: 'notifications/initialized' });
    const { tools } = await request('tools/list');
    const definition = tools.find(tool => tool.name === toolName);
    assert.ok(definition?.inputSchema?.properties?.command, 'Claude 未提供本地命令工具');
    // 只发出三种写死的候选命令，不接受外部 shell 指令，也不提交模型提示词。
    const callCandidate = async (cwd, argv) => {
      const command = `cd -- ${bashQuote(gitPath(cwd))} && ${[gitPath(process.execPath), gitPath(entry), ...argv, '--json'].map(bashQuote).join(' ')}`;
      return parseOutput(await request('tools/call', { name: toolName, arguments: { command, description: '核对合成项目的候选接续' } }));
    };
    await action(callCandidate);
  } finally {
    server.stdin.end();
    lines.close();
    const { code, error } = await done;
    clearTimeout(stop);
    assert.ifError(error);
    assert.equal(code, 0, 'Claude 本地 MCP 进程未正常退出');
  }
  return { tool: toolName, log_sha256: hash(await readFile(log)) };
}

let trialId;
const first = await useNativeServer('first', async call => {
  assert.deepEqual((await call(fixture, ['checkpoint', 'show'])).pending_runs, [baseline.pending_run]);
  const created = await call(fixtureCopy, ['run', 'create']);
  assert.equal(created.status, 'needs_agent');
  assert.match(created.run_id, /^run_[a-f0-9-]{36}$/);
  trialId = created.run_id;
});
const second = await useNativeServer('second', async call => {
  assert.deepEqual((await call(fixture, ['checkpoint', 'show'])).pending_runs, [baseline.pending_run]);
  assert.deepEqual((await call(fixtureCopy, ['checkpoint', 'show'])).pending_runs, [trialId]);
  const resumed = await call(fixtureCopy, ['run', 'resume', trialId]);
  assert.equal(resumed.run_id, trialId);
  assert.equal(resumed.status, 'needs_agent');
});
assert.equal(hash(await readFile(checkpoint)), baseline.checkpoint_sha256);
assert.equal(hash(await readFile(config)), baseline.config_sha256);
console.log(JSON.stringify({ platform: process.platform, archive_sha256: candidateSha, model_turns: 0,
  first, second, original_pending_readback: true, original_project_unchanged: true, resumed_same_trial: true, resume_status: 'needs_agent' }));
