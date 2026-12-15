import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const [directory, executable, compiled] = process.argv.slice(2);
assert.ok(directory && executable && process.platform === 'win32', '用法：node scripts/preflight-ku-10-p01-codex.mjs 对照目录 Codex.exe [固定构建 dist]');
const root = resolve(directory);
const planBytes = readFileSync(join(root, 'plan.json'));
const plan = JSON.parse(planBytes);
const cwd = realpathSync(join(root, '01-direct'));
const flags = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2', 'goals'];
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:ORCA_|CODEX_(?:THREAD|SESSION|INTERNAL|CI)|CLAUDECODE$|CLAUDE_CODE_(?:SESSION|SSE_PORT|ENTRYPOINT)|GIT_)/iu.test(key)));
const dist = compiled ? resolve(compiled) : join(root, 'node_modules/product-docs-workspace/dist');
const { codexMcpNames, codexMcpDisabledArgs, codexMcpConfigDisabled, codexMcpThreadEmpty } =
  await import(pathToFileURL(join(dist, 'adapters/hosts/verification.js')).href);
let names;
try {
  names = codexMcpNames(JSON.parse(execFileSync(resolve(executable), ['mcp', 'list', '--json'],
    { cwd, env, encoding: 'utf8', timeout: 12000, maxBuffer: 1024 * 1024, windowsHide: true })));
} catch { /* 服务原配置与命令诊断不进入公开输出。 */ }
assert.ok(names, '无法核对合法的 MCP 服务名');
const child = spawn(resolve(executable), ['app-server', '--listen', 'stdio://',
  ...flags.flatMap(flag => ['--disable', flag]), '-c', 'web_search=disabled',
  '-c', 'mcp_servers={}', '-c', 'project_doc_max_bytes=0', ...codexMcpDisabledArgs(names)], { cwd, env, windowsHide: true });
const waiting = new Map();
let serial = 0;
let modelTurns = 0;
child.stderr.resume();
child.stdin.on('error', () => {});
createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === 'turn/started') modelTurns++;
  waiting.get(message.id)?.(message.result ?? null);
});

const send = message => child.stdin.write(JSON.stringify(message) + '\n', 'utf8');
const allowed = ['initialize', 'account/read', 'account/rateLimits/read', 'model/list', 'config/read', 'thread/start', 'mcpServerStatus/list'];
function call(method, params = {}) {
  assert.ok(allowed.includes(method), '零模型入口只允许初始化、路由、额度与隔离检查');
  return new Promise((accept, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error('只读预检响应超时：' + method));
    }, 12000);
    waiting.set(id, result => {
      waiting.delete(id);
      clearTimeout(timer);
      accept(result);
    });
    send({ id, method, params });
  });
}

try {
  assert.ok(await call('initialize', { clientInfo: { name: 'ku10-p01-offline', version: '1' }, capabilities: { experimentalApi: true } }));
  send({ method: 'initialized' });
  const account = await call('account/read', { refreshToken: false });
  const rate = (await call('account/rateLimits/read'))?.rateLimits;
  const catalog = (await call('model/list', { limit: 100, includeHidden: true }))?.data ?? [];
  const config = (await call('config/read', { cwd }))?.config;
  const models = [plan.models.main, plan.models.child].map(name => {
    const match = catalog.find(entry => entry.model === name);
    return { model: name, listed: !!match, medium: match?.supportedReasoningEfforts?.some(entry => entry.reasoningEffort === 'medium') ?? false,
      price_visible: Object.keys(match ?? {}).some(key => /(?:price|cost)/i.test(key)) };
  });
  const windows = [rate?.primary, rate?.secondary].filter(Boolean)
    .map(window => ({ used_percent: window.usedPercent, window_minutes: window.windowDurationMins }));
  const isolation = {
    configured_mcp_count: Object.keys(config?.mcp_servers ?? {}).length,
    discovered_mcp_count: names.length,
    all_configured_mcp_explicitly_disabled: codexMcpConfigDisabled(config?.mcp_servers, names),
    extra_instructions: Boolean(config?.instructions || config?.developer_instructions || config?.compact_prompt),
    extra_tools: Object.values(config?.tools ?? {}).filter(flag => flag === true).length,
    web_search_disabled: config?.web_search === 'disabled',
    flags_disabled: flags.every(flag => config?.features?.[flag] === false),
  };
  const blockers = [];
  if (account?.account?.type !== 'chatgpt' || !windows.length || rate?.rateLimitReachedType ||
    windows.some(window => !Number.isFinite(window.used_percent) || window.used_percent >= 100)) blockers.push('account_or_window_unverified');
  if (!models.every(item => item.listed && item.medium)) blockers.push('model_route_unverified');
  if (!isolation.all_configured_mcp_explicitly_disabled || isolation.extra_instructions || isolation.extra_tools ||
    !isolation.web_search_disabled || !isolation.flags_disabled) blockers.push('independent_context_unavailable');
  const threads = [];
  if (!blockers.length) {
    for (const { model } of models) {
      const setup = await call('thread/start', { model, modelProvider: 'openai', allowProviderModelFallback: false, cwd,
        approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true, environments: [],
        config: { project_doc_max_bytes: 0, model_reasoning_effort: 'medium' } });
      if (!setup?.thread?.id) { blockers.push('thread_setup_unavailable'); break; }
      const mcp = await call('mcpServerStatus/list', { threadId: setup.thread.id });
      const sameModel = setup.model === model && setup.reasoningEffort === 'medium';
      const noThreadMcp = codexMcpThreadEmpty(mcp, names);
      const userInstructions = resolve(env.CODEX_HOME ?? join(homedir(), '.codex'), 'AGENTS.md').toLowerCase();
      threads.push({ model, model_matches: sameModel, instruction_source_count: Array.isArray(setup.instructionSources)
        ? setup.instructionSources.length : null,
      user_instruction_source_present: Array.isArray(setup.instructionSources) && setup.instructionSources.some(path =>
        typeof path === 'string' && resolve(path).toLowerCase() === userInstructions),
      mcp_capabilities_hidden: noThreadMcp });
      if (!sameModel || setup.sandbox?.type !== 'readOnly'
        || setup.sandbox?.networkAccess !== false || setup.approvalPolicy !== 'never'
        || setup.cwd !== cwd || !setup.thread.ephemeral || setup.thread.path !== null
        || setup.thread.forkedFromId !== null || setup.thread.parentThreadId !== null
        || !Array.isArray(setup.thread.environments) || setup.thread.environments.length
        || !Array.isArray(setup.instructionSources) || setup.instructionSources.length) {
        blockers.push('thread_isolation_unverified');
      }
      if (!noThreadMcp) blockers.push('thread_mcp_unverified');
    }
  }
  assert.equal(modelTurns, 0);
  console.log(JSON.stringify({ plan_sha256: createHash('sha256').update(planBytes).digest('hex'),
    account_type: account?.account?.type ?? null, windows, models, isolation, threads,
    status: blockers.length ? 'blocked' : 'route_preflight_passed', blockers: [...new Set(blockers)],
    service_token_balance_verified: false, model_turns: modelTurns }, null, 2));
} finally {
  child.stdin.end();
  child.kill();
}
