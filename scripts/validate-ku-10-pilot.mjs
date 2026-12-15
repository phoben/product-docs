import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const [action, directory, binary, ...mcpNames] = process.argv.slice(2);
assert.ok(['prepare', 'codex', 'claude'].includes(action) && directory && binary && process.platform === 'win32',
  '用法：node scripts/validate-ku-10-pilot.mjs prepare|codex|claude 隔离目录 归档或宿主程序 [Codex MCP 名称...]');
const root = resolve(directory);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sha = file => digest(readFileSync(file));
const archiveSha = 'eefacdd7a8731599d941110a5bee01c65c482a0740e8d6202aa2737b46879b21';
const fixtureSha = '48c9632387b7b6461e3e0368562dd63d626efe86cc08bf84d64ece71c0def708';
const fixturePath = new URL('../fixtures/ku-10/warehouse.json', import.meta.url);
assert.equal(sha(fixturePath), fixtureSha);
const { source, questions } = read(fixturePath);
const fixtureText = text => `# ${source.locator}\n\n${text}\n`;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:ORCA_|CODEX_(?:THREAD|SESSION|INTERNAL|CI)|CLAUDECODE$|CLAUDE_CODE_(?:SESSION|SSE_PORT|ENTRYPOINT)|GIT_)/iu.test(key)));
const model = action === 'codex' ? 'gpt-6.2-sol' : 'deepseek-flash[1m]';
const limit = 400_000;
const reserve = action === 'codex' ? 32_000 : 60_000;
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, env, timeout: 90_000 });
const cli = join(root, 'node_modules/product-docs-workspace/dist/index.js');
const notes = '仅使用随题给出的合成材料。写一到两行用户可见答复，附新旧版本、路径和行号，保留关键适用条件与例外。不要假设现场已经执行，不审核、不发布、不调用工具。';

if (action === 'prepare') {
  const archive = resolve(binary);
  assert.equal(sha(archive), archiveSha);
  mkdirSync(root);
  write(join(root, 'package.json'), { name: 'ku10-pilot', private: true });
  const npm = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  run(process.execPath, [npm, 'install', '--omit=dev', '--ignore-scripts', '--no-fund', archive]);
  for (const host of ['codex', 'claude']) prepare(host);
  write(join(root, 'freeze.json'), { archive_sha256: archiveSha, fixture_sha256: fixtureSha, cli_sha256: sha(cli) });
} else {
  const freeze = read(join(root, 'freeze.json'));
  assert.equal(freeze.archive_sha256, archiveSha);
  assert.equal(freeze.cli_sha256, sha(cli));
  checkBudget();
  const cwd = realpathSync(join(root, action));
  const state = read(join(root, action + '-fixture.json'));
  const raw = join(root, action + '.ndjson');
  const marker = join(root, action + '-started.json');
  assert.ok(!existsSync(marker), '该组已启动，禁止自动重试');
  const before = getSource(cwd, state.before);
  const current = getSource(cwd, state.current);
  assert.equal(digest(before), state.before_sha256);
  assert.equal(digest(current), state.current_sha256);
  const prompt = [questions[0].prompt, notes, `旧版 ${state.before}，${source.path}`, before,
    `现行 ${state.current}，${source.path}`, current].join('\n');
  const proof = action === 'codex' ? await codex(cwd, prompt, marker, raw) : await claude(cwd, prompt, marker, raw);
  write(join(root, action + '-summary.json'), { ...proof, fixture: state, raw_sha256: sha(raw) });
  console.log(JSON.stringify({ started: existsSync(marker), ...proof, answer: undefined }));
}

function git(cwd, ...args) {
  return run('git', ['-c', 'user.name=KU10 Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.autocrlf=false', ...args], cwd).trim();
}

function getSource(cwd, commit) {
  return run('git', ['show', commit + ':' + source.path], cwd);
}

function prepare(host) {
  const cwd = join(root, host);
  mkdirSync(join(cwd, 'policy'), { recursive: true });
  const inputs = join(cwd, '.product-docs/inputs');
  mkdirSync(inputs, { recursive: true });
  writeFileSync(join(cwd, '.gitignore'), '.product-docs/\n');
  const file = join(cwd, source.path);
  writeFileSync(file, fixtureText(source.old));
  git(cwd, 'init', '-qb', 'main');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', '固定旧版收货约定');
  const before = git(cwd, 'rev-parse', 'HEAD');
  const invoke = (...args) => JSON.parse(run(process.execPath, [cli, ...args, '--json'], cwd));
  // 直接查证只读材料，不需要给模型项目写权限。收尾由外层 CLI 登记。
  const auth = invoke('maintenance', 'authorization', 'status');
  assert.notEqual(auth.status, 'active');
  const tracking = invoke('run', 'create');
  write(join(inputs, 'task-delivery.json'), { mode: 'change', paths: [source.path] });
  assert.equal(invoke('context', '核对普通 A 仓收货规则变化', '--task-id', 'delivery').checkpoint, 0);
  write(join(inputs, 'maintenance-closeout.json'), { project_id: 'ku10-pilot', run_id: tracking.run_id,
    model: host === 'codex' ? 'gpt-6.2-sol' : 'deepseek-flash[1m]',
    items: [{ scope_id: 'receiving', paths: [source.path], units: 1 }] });
  assert.equal(invoke('maintenance', 'closeout', 'prepare', 'delivery').status, 'prepared');
  writeFileSync(file, fixtureText(source.current));
  assert.equal(sha(file), digest(fixtureText(source.current)));
  write(join(inputs, 'task-delivery.finish.json'), { checkpoint: 0, status: 'completed', summary: '固定两版合成收货约定',
    files: { [source.path]: sha(file) }, checks: [{ path: source.path, expected: '来源摘要一致', actual: '来源摘要一致' }] });
  const task = invoke('finish', 'delivery', '--attempt', 'finish');
  assert.equal(task.status, 'completed');
  const closed = invoke('maintenance', 'closeout', 'finish', 'delivery');
  assert.equal(closed.status, 'needs_review');
  git(cwd, 'add', source.path);
  git(cwd, 'commit', '-qm', '固定新版收货约定');
  const current = git(cwd, 'rev-parse', 'HEAD');
  write(join(root, host + '-fixture.json'), { before, current, before_sha256: digest(getSource(cwd, before)),
    current_sha256: digest(getSource(cwd, current)), task: task.status, checkpoint: task.checkpoint,
    closeout: closed.status, closeout_code: closed.code,
    presentation: closed.presentation?.status ?? null, hook_configured: false });
}

function checkBudget() {
  const spent = ['codex', 'claude'].filter(host => existsSync(join(root, host + '-started.json'))).map(host => {
    const summary = read(join(root, host + '-summary.json'));
    assert.ok(Number.isSafeInteger(summary.total) && summary.total > 0 && summary.status === 'completed',
      '前次模型状态或完整用量不可见，停止后续试次');
    return summary.total;
  }).reduce((a, b) => a + b, 0);
  assert.ok(spent + reserve <= limit, '余额不足覆盖本试次预算预留');
}

function native(cwd, args, raw, childEnv = env) {
  const child = spawn(resolve(binary), args, { cwd, env: childEnv, windowsHide: true });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const closed = once(child, 'close');
  child.stdin.on('error', () => {});
  child.stderr.on('data', bytes => appendFileSync(raw + '.stderr', bytes));
  const events = [];
  lines.on('line', line => {
    appendFileSync(raw, line + '\n');
    try { events.push(JSON.parse(line)); } catch { /* 非协议行仍留在本机记录。 */ }
  });
  return { child, closed, events };
}

async function codex(cwd, prompt, marker, raw) {
  const disabled = ['hooks', 'apps', 'plugins', 'remote_plugin', 'shell_tool', 'unified_exec', 'multi_agent', 'multi_agent_v2', 'memories', 'goals'];
  const mcp = mcpNames.flatMap(name => {
    assert.match(name, /^[a-zA-Z0-9_-]+$/);
    return ['-c', `mcp_servers.${name}.enabled=false`];
  });
  const flags = ['app-server', '-c', 'windows.sandbox="unelevated"', '-c', 'web_search="disabled"',
    '-c', 'project_doc_max_bytes=0', '-c', 'model_context_window=16000', '-c', 'model_auto_compact_token_limit=12000',
    ...disabled.flatMap(key => ['--disable', key]), ...mcp];
  const { child, closed, events } = native(cwd, flags, raw);
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  const start = performance.now();
  let id = 0;
  async function find(predicate, ms = 15_000) {
    const end = Date.now() + ms;
    while (Date.now() < end && child.exitCode === null) {
      const result = events.find(predicate);
      if (result) return result;
      await new Promise(done => setTimeout(done, 50));
    }
    throw new Error('Codex 协议未取得预期响应');
  }
  async function rpc(method, params) {
    const request = ++id;
    send({ id: request, method, params });
    const reply = await find(message => message.id === request);
    assert.ok(reply.result && !reply.error, method + ' 未成功');
    return reply.result;
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'ku10-pilot', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    const identity = await rpc('account/read', { refreshToken: false });
    assert.equal(identity.account?.type, 'chatgpt');
    const rate = (await rpc('account/rateLimits/read', {})).rateLimits;
    const windows = [rate?.primary, rate?.secondary].filter(Boolean);
    assert.ok(windows.length && windows.every(window => Number.isFinite(window.usedPercent) && window.usedPercent < 100)
      && !rate?.rateLimitReachedType, '订阅额度不足或未知');
    const catalog = await rpc('model/list', { limit: 100, includeHidden: true });
    assert.ok(catalog.data.some(item => item.model === model), '现有账户模型列表未确认主模型');
    const setup = await rpc('thread/start', { model, modelProvider: 'openai', allowProviderModelFallback: false,
      cwd, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true, environments: [],
      config: { model_context_window: 16000, model_auto_compact_token_limit: 12000, model_reasoning_effort: 'medium' },
      baseInstructions: notes });
    assert.equal(setup.model, model);
    assert.equal(setup.reasoningEffort, 'medium');
    assert.equal(setup.sandbox.type, 'readOnly');
    assert.equal(setup.thread.ephemeral, true);
    assert.deepEqual(setup.thread.environments, []);
    assert.deepEqual(setup.instructionSources, []);
    const threadId = setup.thread.id;
    const services = await rpc('mcpServerStatus/list', { threadId });
    assert.ok(services.data.every(service => Object.keys(service.tools ?? {}).length === 0) && !services.nextCursor);
    write(marker, { model, effort: 'medium', used_percent: windows.map(window => window.usedPercent), reserve });
    const { turn } = await rpc('turn/start', { threadId, effort: 'medium', model, environments: [],
      input: [{ type: 'text', text: prompt, text_elements: [] }] });
    const result = await find(message => message.method === 'turn/completed' && message.params.turn.id === turn.id, 90_000);
    const used = events.filter(event => event.method === 'thread/tokenUsage/updated').at(-1)?.params.tokenUsage.total;
    const answer = events.filter(event => event.method === 'item/completed' && event.params.item.type === 'agentMessage').at(-1)?.params.item.text;
    assert.ok(!events.some(event => event.method === 'model/rerouted' || (event.method === 'item/completed'
      && /Execution|ToolCall|fileChange|webSearch/.test(event.params.item.type))));
    return { status: result.params.turn.status, model, effort: 'medium', elapsed_ms: Math.round(performance.now() - start),
      input: used?.inputTokens, cached: used?.cachedInputTokens, output: used?.outputTokens, total: used?.totalTokens, answer };
  } finally {
    child.stdin.end();
    child.kill();
    await closed;
  }
}

async function claude(cwd, prompt, marker, raw) {
  const configuration = read(join(env.USERPROFILE, '.claude', 'settings.json'));
  assert.equal(configuration.model, model);
  assert.equal(configuration.env?.ANTHROPIC_MODEL, model);
  assert.ok(configuration.env?.ANTHROPIC_BASE_URL && configuration.env?.ANTHROPIC_AUTH_TOKEN, '无法确认现有服务配置');
  for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
    assert.ok(!env[key] || env[key] === configuration.env[key], '环境变量路由与现有服务配置不一致');
  }
  const modelEnv = { ...env, ANTHROPIC_BASE_URL: configuration.env.ANTHROPIC_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: configuration.env.ANTHROPIC_AUTH_TOKEN, ANTHROPIC_MODEL: model, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2048' };
  write(marker, { model, reserve });
  const start = performance.now();
  const args = ['--print', '--verbose', '--output-format', 'stream-json', '--restricted', '--safe-mode', '--strict-mcp-config',
    '--permission-mode', 'dontAsk', '--tools=', '--max-turns', '1', '--no-session-persistence',
    '--model', model, '--system-prompt', notes];
  const { child, closed, events } = native(cwd, args, raw, modelEnv);
  child.stdin.end(prompt, 'utf8');
  const timer = setTimeout(() => child.kill(), 90_000);
  try { await closed; } finally { clearTimeout(timer); }
  const setup = events.find(event => event.type === 'system' && event.subtype === 'init');
  const result = events.find(event => event.type === 'result');
  const used = result?.usage;
  const cached = used?.cache_read_input_tokens;
  const cacheWrite = used?.cache_creation_input_tokens;
  const total = [used?.input_tokens, cached, cacheWrite, used?.output_tokens].every(Number.isSafeInteger)
    ? used.input_tokens + cached + cacheWrite + used.output_tokens : null;
  const billed = Object.keys(result?.modelUsage ?? {});
  const safe = setup?.model === model && setup?.permissionMode === 'dontAsk' && setup?.cwd === cwd
    && Array.isArray(setup.tools) && setup.tools.length === 0
    && Array.isArray(setup.mcp_servers) && setup.mcp_servers.length === 0
    && result?.num_turns === 1 && billed.length === 1 && billed[0] === model;
  return { status: safe && result?.subtype === 'success' && !result.is_error ? 'completed' : 'unconfirmed',
    model: billed.join(',') || setup?.model || null, elapsed_ms: Math.round(performance.now() - start),
    input: used?.input_tokens, cached, cache_write: cacheWrite, output: used?.output_tokens, total,
    cost_estimate_usd: result?.total_cost_usd, answer: result?.result };
}
