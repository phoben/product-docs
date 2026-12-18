import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

const [directory, archivePath, archiveSha, previousPath, binary, mode] = process.argv.slice(2);
assert.ok(directory && archivePath && /^[a-f0-9]{64}$/.test(archiveSha ?? '') && previousPath && binary
  && ['prepare', 'run', 'run-once', 'preflight-once', 'probe-gateway', 'probe-settings', 'inspect', 'compare', 'compare-preflight'].includes(mode) && process.platform === 'win32',
  '用法：node scripts/validate-ku-10-claude-pair.mjs 隔离目录 归档 摘要 上次用量.json Claude.exe prepare|run|run-once|preflight-once|probe-gateway|probe-settings|inspect');
const root = resolve(directory);
const archive = resolve(archivePath);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sha = file => hash(readFileSync(file));
const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const fixture = new URL('../fixtures/ku-10/warehouse.json', import.meta.url);
const model = 'deepseek-flash[1m]';
const previous = read(previousPath);
assert.equal(previous.raw_sha256, '7959a5bbb98425fa005c51282424d30c5db620bf8b62fd9ff587fa76360ac7f3');
assert.equal(previous.model, model);
assert.equal(previous.total, 1275);
assert.equal(sha(archive), archiveSha);
assert.equal(sha(fixture), '48c9632387b7b6461e3e0368562dd63d626efe86cc08bf84d64ece71c0def708');
const { source } = read(fixture);
const project = join(root, 'warehouse');
const dist = join(root, 'node_modules/product-docs-workspace/dist');
const cli = join(dist, 'index.js');
const transportKeys = new Set([
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'ANTHROPIC_FOUNDRY_RESOURCE',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
]);
const envKeys = Object.keys(process.env).filter(key =>
  !/^(?:ORCA_|CLAUDECODE$|CLAUDE_CODE_(?:SESSION|SSE_PORT|ENTRYPOINT)|GIT_)/iu.test(key));
const injected = envKeys.filter(key => transportKeys.has(key.toUpperCase()));
const env = Object.fromEntries(envKeys.filter(key => mode === 'run' || !injected.includes(key)).map(key => [key, process.env[key]]));
const seat = { previous_main_slots: 2, previous_child_slots: 0, previous_tokens: previous.total };
const cap = 400_000;
const comparison = ['compare', 'compare-preflight'].includes(mode) ? comparisonCase() : null;
const childReserve = comparison ? 100_000 : 120_000;
const mainReserve = comparison ? 40_000 : 60_000;
const run = (cmd, args, cwd = project) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
const git = (...args) => run('git', ['-c', 'user.name=KU10 Fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'core.autocrlf=false', ...args]).trim();
function invoke(...args) {
  const output = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd: project, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.ifError(output.error);
  return JSON.parse(output.stdout || output.stderr);
}
const input = (name, body) => writeFileSync(join(project, '.product-docs/inputs', name + '.json'), JSON.stringify(body), { flag: 'wx' });
const file = join(project, source.path);
const render = text => `# ${source.locator}\n\n${text}\n`;
const actions = ['read', 'dispatch', 'claim', 'submit'];

if (mode === 'probe-gateway') {
  const gatewayNames = injected.map(key => key.toUpperCase());
  const credentials = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].filter(key => gatewayNames.includes(key));
  console.log(JSON.stringify({
    endpoint_sha256: gatewayNames.includes('ANTHROPIC_BASE_URL') ? gatewayEndpointSha() : null,
    credential_variables_present: credentials,
    other_route_overrides: gatewayNames.filter(key => key !== 'ANTHROPIC_BASE_URL' && !credentials.includes(key)).length,
    model_turns: 0,
  }));
} else if (mode === 'probe-settings') {
  console.log(JSON.stringify(probeNativeSettings(nativeSettingsBinding())));
} else if (mode === 'prepare') {
  mkdirSync(root);
  write('package.json', { name: 'ku10-claude-pair', private: true });
  run(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    'install', '--omit=dev', '--ignore-scripts', '--no-fund', archive], root);
  mkdirSync(join(project, 'policy'), { recursive: true });
  mkdirSync(join(project, '.product-docs/inputs'), { recursive: true });
  writeFileSync(join(project, '.gitignore'), '.product-docs/\n');
  writeFileSync(file, render(source.old));
  git('init', '-qb', 'main');
  git('add', '.');
  git('commit', '-qm', '冻结普通仓旧规则');
  const before = git('rev-parse', 'HEAD');
  input('maintenance-authorization', { base_revision: 0, scopes: [{ scope_id: 'receiving', materials: [source.path] }],
    models: [model], model_efforts: { [model]: 'low' }, actions, budget_limit: 1 });
  assert.equal(invoke('maintenance', 'authorization', 'grant', '--yes').status, 'active');
  const tracking = invoke('run', 'create');
  input('task-delivery', { mode: 'change', paths: [source.path] });
  assert.equal(invoke('context', '核对普通 A 仓收货规则变化', '--task-id', 'delivery').checkpoint, 0);
  input('maintenance-closeout', { project_id: 'ku10-pair', run_id: tracking.run_id, model,
    items: [{ scope_id: 'receiving', paths: [source.path], units: 1 }] });
  assert.equal(invoke('maintenance', 'closeout', 'prepare', 'delivery').status, 'prepared');
  writeFileSync(file, render(source.current));
  input('task-delivery.finish', { checkpoint: 0, status: 'completed', summary: '登记两版合成收货约定',
    files: { [source.path]: sha(file) }, checks: [{ path: source.path, expected: '合成资料摘要一致', actual: '合成资料摘要一致' }] });
  assert.equal(invoke('finish', 'delivery', '--attempt', 'finish').status, 'completed');
  const closeout = invoke('maintenance', 'closeout', 'finish', 'delivery');
  const item = closeout.batch.items[0];
  assert.equal(item.status, 'processing');
  assert.equal(item.request.model, model);
  write('fixture.json', { archiveSha, cli_sha256: sha(cli), before, before_sha256: hash(render(source.old)), current_sha256: sha(file),
    batch: closeout.batch.id, request: item.request.id });
  write('initial-presentation.json', { presentation: closeout.presentation ?? null, questions: closeout.questions?.length ?? null });
} else if (mode === 'inspect') {
  const raw = join(root, 'child.ndjson');
  const events = readFileSync(raw, 'utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line));
  const pin = read(join(root, 'fixture.json'));
  const status = invoke('maintenance', 'closeout', 'status', pin.batch);
  const authorization = invoke('maintenance', 'authorization', 'status');
  console.log(JSON.stringify({ verification: read(join(root, 'verification.json')), usage: usage({ events, raw, role: 'child' }),
    authorization: authorization.policy.actions, budget: authorization.budget,
    published_count: status.delivery.published_count, presentation: status.presentation }, null, 2));
} else {
  // 已准备的隔离目录可复用，已挂起的预算审计必须先完成。
  const auditFile = join(root, 'budget-audit.json');
  const audit = existsSync(auditFile) ? read(auditFile) : null;
  const separate = ['run-once', 'preflight-once', 'compare', 'compare-preflight'].includes(mode) ? oneTimeAuthorization(auditFile) : null;
  const settingsRoute = separate?.gateway?.source === 'existing_settings'
    ? existingClaudeRoute(separate.gateway.endpoint_sha256) : null;
  if (audit && !separate) {
    assert.equal(audit.archive_sha256, archiveSha, '预算审计与当前归档不符');
    assert.ok(audit.can_start_new_trial === true
      && Number.isSafeInteger(audit.verified_remaining) && audit.verified_remaining >= childReserve + mainReserve
      && audit.verified_remaining <= cap - previous.total,
    '历史用量仍待核实，试次保持关闭');
  }
  const available = separate ? separate.token_cap : audit ? audit.verified_remaining : cap - seat.previous_tokens;
  const currentCap = separate ? separate.token_cap : cap;
  const budget = separate ? { authorization_id: separate.authorization_id, independent_token_cap: available,
    account: separate.account, ...(separate.gateway ? { gateway: separate.gateway } : {}) } : legacyBudget(audit, available);
  const pin = read(join(root, 'fixture.json'));
  assert.equal(pin.archiveSha, archiveSha);
  assert.equal(pin.cli_sha256, sha(cli));
  assert.equal(pin.current_sha256, sha(file));
  assert.equal(pin.before_sha256, hash(run('git', ['show', pin.before + ':' + source.path])));
  const auth = invoke('maintenance', 'authorization', 'status');
  assert.equal(auth.status, 'active');
  assert.deepEqual([...auth.policy.actions].sort(), [...actions].sort());
  assert.deepEqual(auth.policy.models, [model]);
  assert.deepEqual(auth.policy.scopes, [{ scope_id: 'receiving', materials: [source.path] }]);
  assert.equal(auth.budget.used, 0);
  assert.equal(auth.budget.reserved, 1);
  assert.equal(invoke('maintenance', 'verification', 'status', pin.batch, pin.request).status, 'ready');
  if (separate?.account === 'native_settings') {
    // 登录状态不证明最终模型路由或会话能力。缺这些零模型证据时，禁止执行试次。
    assert.equal(mode, 'preflight-once', '原生设置路径仍欠有效路由、模型和宿主能力的零模型证据');
    console.log(JSON.stringify(probeNativeSettings(nativeSettingsBinding(separate.settings))));
    process.exit(0);
  }
  if (mode === 'preflight-once' || mode === 'compare-preflight') {
    console.log(JSON.stringify({ status: 'ready', model, account: separate.account,
      ...(separate.gateway ? { gateway: separate.gateway } : {}), model_turns: 0 }));
    process.exit(0);
  }
  const claudeEnv = separate ? { ...env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2048' } : existingClaudeRoute();
  if (settingsRoute) {
    Object.assign(claudeEnv, settingsRoute);
  } else if (separate?.gateway) {
    // 仅为宿主进程传递获准变量，本地 CLI 只收到剥离认证的环境。
    for (const key of injected) claudeEnv[key] = process.env[key];
  }
  const { nativeVerificationHost } = await import(pathToFileURL(join(dist, 'adapters/hosts/verification.js')).href);
  const { runMaintenanceVerification, readMaintenanceCandidate } = await import(pathToFileURL(join(dist, 'core/maintenance/verification.js')).href);
  let tracked;
  const redactions = settingsRoute ? Object.values(settingsRoute) : [];
  if (comparison?.arm === 'direct') {
    await runMain(comparisonPrompt({
      before: run('git', ['show', pin.before + ':' + source.path]),
      after: readFileSync(file, 'utf8'), source: { path: source.path, before_line: 3, after_line: 3 },
      independent_candidate: '无，此次是主窗口直接查证', test_evidence: '只有证据索引，未提供测试结果或现场实测',
    }), claudeEnv, redactions, { ...budget, reserve: mainReserve, cap: currentCap });
    process.exit(0);
  }
  const childHost = nativeVerificationHost('claude', (_host, args, options) => {
    assert.ok(!tracked && args.includes(model) && args.includes('--restricted') && args.includes('--safe-mode')
      && args.includes('--strict-mcp-config') && args[args.indexOf('--tools') + 1] === 'Read' && !args.includes('--settings'));
    write('child-started.json', { model, ...budget, reserve: childReserve, cap: currentCap });
    tracked = capture('child', [...args, '--max-turns', '4'], options.cwd, claudeEnv, redactions);
    return tracked.child;
  });
  const verification = await runMaintenanceVerification(project, pin.batch, pin.request, childHost);
  write('verification.json', verification);
  assert.ok(tracked, '冻结包未启动子宿主');
  await tracked.closed;
  const childUsage = usage(tracked);
  write('child-summary.json', childUsage);
  if (verification.status !== 'submitted' || !childUsage.complete || childUsage.total + mainReserve > available) {
    console.log(JSON.stringify({ verification: verification.status, reason: verification.reason, child: childUsage }));
  } else {
    const { candidate } = await readMaintenanceCandidate(project, verification.receipt_id);
    assert.ok(candidate && candidate.call.model === model);
    if (separate) {
      const setup = tracked.events.find(event => event.type === 'system' && event.subtype === 'init');
      assert.equal(candidate.call.session_id, setup.session_id);
      for (const [key, value] of Object.entries({ input_tokens: childUsage.input, cache_read_input_tokens: childUsage.cached,
        cache_creation_input_tokens: childUsage.cache_write, output_tokens: childUsage.output })) {
        assert.equal(candidate.call.usage?.[key], value);
      }
      assert.deepEqual([...new Set(candidate.result.citations.map(citation => citation.version))].sort(), ['after', 'before']);
    }
    const status = invoke('maintenance', 'closeout', 'status', pin.batch);
    const publication = invoke('knowledge', 'publish-scope', 'receiving');
    assert.equal(publication.status, 'blocked');
    assert.equal(status.delivery.published_count, 0);
    write('boundary.json', { published_count: status.delivery.published_count, publish: publication,
      presentation: status.presentation ?? null });
    const prompt = comparison ? comparisonPrompt({ receipt: verification.receipt_id, ...candidate.result }) : [
      '根据独立查证候选给仓管员两行交付答复，包含关键条件、例外及新旧来源行号，说明候选已提交、独立审核和发布仍待处理。只用所给证据。',
      JSON.stringify({ receipt: verification.receipt_id, result: candidate.result }),
    ].join('\n');
    const mainUsage = await runMain(prompt, claudeEnv, redactions,
      { ...budget, child_tokens: childUsage.total, reserve: mainReserve, cap: currentCap });
    if (mainUsage.complete && childUsage.total + mainUsage.total > available) process.exitCode = 1;
    console.log(JSON.stringify({ verification: verification.status, receipt: verification.receipt_id, child: childUsage, main: mainUsage }));
  }
}

function comparisonCase() {
  const planFile = join(dirname(root), 'comparison-plan.json');
  const plan = read(planFile);
  assert.equal(plan.archive_sha256, archiveSha);
  assert.equal(plan.model, model);
  assert.equal(plan.total_startup_reserve, 540_000);
  assert.deepEqual(plan.order, ['01-direct', '02-pair', '03-pair', '04-direct', '05-direct', '06-pair']);
  const position = plan.order.indexOf(basename(root));
  assert.ok(position >= 0 && plan.order.slice(0, position)
    .every(name => existsSync(join(dirname(root), name, 'comparison-complete.json'))), '必须按固定顺序执行并保留前序结果');
  assert.ok(!existsSync(join(root, 'comparison-complete.json')), '该对照已收尾，不能重试');
  return { arm: basename(root).endsWith('-pair') ? 'pair' : 'direct', planSha: sha(planFile), gateway: plan.gateway,
    question: plan.question, answerRequirements: plan.answer_requirements };
}

function comparisonPrompt(evidence) {
  return [
    comparison.question,
    comparison.answerRequirements,
    JSON.stringify(evidence),
  ].join('\n');
}

async function runMain(prompt, claudeEnv, redactions, start) {
  write('main-started.json', { model, ...start });
  const main = capture('main', ['--print', '--verbose', '--output-format', 'stream-json', '--restricted', '--safe-mode',
    '--strict-mcp-config', '--permission-mode', 'dontAsk', '--tools=', '--max-turns', '1', '--no-session-persistence', '--model', model],
  realpathSync(project), claudeEnv, redactions);
  main.child.stdin.end(prompt, 'utf8');
  const timer = setTimeout(() => main.child.kill(), 90_000);
  try { await main.closed; } finally { clearTimeout(timer); }
  const mainUsage = usage(main);
  write('main-summary.json', { ...mainUsage, answer: main.events.find(event => event.type === 'result')?.result });
  return mainUsage;
}

function legacyBudget(audit, available) {
  const priorMain = audit ? audit.occupied?.main_slots : seat.previous_main_slots;
  const priorChild = audit ? audit.occupied?.child_slots : seat.previous_child_slots;
  assert.ok(Number.isSafeInteger(priorMain) && priorMain >= seat.previous_main_slots && priorMain + 1 <= 4
    && Number.isSafeInteger(priorChild) && priorChild >= 0 && priorChild + 1 <= 2
    && available >= childReserve + mainReserve, '已占名额和预算不足');
  return { previous_main_slots: priorMain, previous_child_slots: priorChild, verified_remaining_before_attempt: available };
}

function oneTimeAuthorization(auditFile) {
  const approval = read(join(root, 'one-time-authorization.json'));
  assert.match(approval.authorization_id, /^ctx_[a-f0-9]+$/u);
  assert.equal(approval.archive_sha256, archiveSha);
  assert.equal(approval.fixture_sha256, sha(join(root, 'fixture.json')));
  assert.equal(approval.historical_audit_sha256, sha(auditFile));
  assert.equal(approval.host, 'claude');
  assert.equal(approval.model, model);
  const childSlots = comparison?.arm === 'direct' ? 0 : 1;
  assert.equal(approval.token_cap, childReserve * childSlots + mainReserve);
  assert.equal(approval.main_slots, 1);
  assert.equal(approval.child_slots, childSlots);
  if (comparison) {
    assert.equal(approval.comparison_plan_sha256, comparison.planSha);
    assert.deepEqual(approval.gateway, comparison.gateway);
  }
  assert.ok(!['child-started.json', 'main-started.json', 'verification.json'].some(file => existsSync(join(root, file))),
    '单次试跑已占用名额，停止');
  if (approval.account === 'existing_cli') {
    assert.ok(approval.gateway === undefined && approval.settings === undefined && injected.length === 0,
      '默认 CLI 认证不允许未获准的环境覆盖');
  } else if (approval.account === 'native_settings') {
    assert.ok(approval.gateway === undefined && approval.settings, '原生设置授权须单独绑定');
    nativeSettingsBinding(approval.settings);
  } else {
    assert.equal(approval.account, 'process_gateway', '单次授权的认证方式无效');
    assert.equal(approval.settings === undefined, true, '进程网关不能同时使用原生设置授权');
    if (approval.gateway?.source === 'existing_settings') {
      assert.ok(Object.keys(approval.gateway).length === 3 && approval.gateway.authentication === 'bearer'
        && /^[a-f0-9]{64}$/u.test(approval.gateway.endpoint_sha256) && injected.length === 0,
      '现有设置网关须绑定 Bearer 和获准摘要，且本进程没有路由覆盖');
    } else {
      checkProcessGateway(approval.gateway, injected.map(key => key.toUpperCase()));
    }
  }
  return approval;
}

function nativeSettingsBinding(approved) {
  assert.equal(injected.length, 0, '原生设置路径拒绝未获准的认证或路由环境覆盖');
  assert.ok(env.USERPROFILE, '未找到当前 Windows 用户目录');
  let binding;
  try {
    const configured = join(env.USERPROFILE, '.claude', 'settings.json');
    if (lstatSync(configured).isFile()) {
      const nativePath = realpathSync(configured);
      binding = { nativePath, path_sha256: hash(nativePath.toLowerCase()), file_sha256: sha(nativePath) };
    }
  } catch { /* 文件不存在或摘要不可读时只返回脱敏诊断。 */ }
  assert.ok(binding, '现有 Claude 设置须为可核验摘要的正规文件');
  if (approved !== undefined) {
    assert.ok(Object.keys(approved).length === 2 && approved.path_sha256 === binding.path_sha256
      && approved.file_sha256 === binding.file_sha256, '原生设置路径或文件与批准摘要不符');
  }
  return binding;
}

function probeNativeSettings(binding) {
  const result = spawnSync(resolve(binary), ['--restricted', '--safe-mode', '--settings', binding.nativePath, 'auth', 'status'],
    { cwd: project, env, encoding: 'utf8', timeout: 15_000, windowsHide: true });
  nativeSettingsBinding({ path_sha256: binding.path_sha256, file_sha256: binding.file_sha256 });
  let auth;
  try { auth = JSON.parse(result.stdout); } catch { /* 不输出原始认证响应。 */ }
  return {
    status: 'blocked', account: 'native_settings', path_sha256: binding.path_sha256, file_sha256: binding.file_sha256,
    logged_in: result.status === 0 && auth?.loggedIn === true,
    first_party_reported: auth?.apiProvider === 'firstParty',
    effective_route_verified: false, approved_model_verified: false, host_capabilities_verified: false, model_turns: 0,
  };
}

function checkProcessGateway(gateway, injected) {
  assert.ok(gateway && Object.keys(gateway).length === 2
    && typeof gateway.endpoint_sha256 === 'string' && /^[a-f0-9]{64}$/u.test(gateway.endpoint_sha256)
    && ['bearer', 'api_key'].includes(gateway.authentication), '进程网关授权须明确端点摘要和认证方式');
  const credential = gateway.authentication === 'bearer' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY';
  assert.ok(injected.length === 2 && injected.includes('ANTHROPIC_BASE_URL') && injected.includes(credential),
    '进程网关须注入获准端点和唯一对应凭据，存在缺项、混用认证或未获准覆盖');
  assert.ok(gatewayEndpointSha() === gateway.endpoint_sha256, '注入的网关端点与获准摘要不符');
  if (mode === 'run-once') assert.ok(/\S/u.test(process.env[credential] ?? ''), '获准认证变量为空，停止启动宿主');
}

function gatewayEndpointSha(endpoint = process.env.ANTHROPIC_BASE_URL, httpsOnly = false) {
  const url = URL.parse(endpoint);
  assert.ok(url && (url.protocol === 'https:' || (!httpsOnly && url.protocol === 'http:')) && !url.username && !url.password
    && !/[\s?#]/u.test(endpoint), '网关端点须为不含账号、查询或片段的 HTTP(S) URL');
  return hash(endpoint);
}

function existingClaudeRoute(approvedEndpointSha) {
  let config;
  try { config = read(join(env.USERPROFILE, '.claude/settings.json')); }
  catch { throw new Error('现有 Claude 路由配置不可读。'); }
  if (approvedEndpointSha) {
    // 只取本次获准的网关变量，设置里的 Hook、工具和身份配置不交给宿主。
    const configured = config.env ?? {};
    assert.ok(config.model === model && configured.ANTHROPIC_MODEL === model
      && (configured.CLAUDE_CODE_SUBAGENT_MODEL === undefined || configured.CLAUDE_CODE_SUBAGENT_MODEL === model),
    '现有 Claude 模型配置与获准完整型号不符');
    assert.ok(!config.apiKeyHelper && !config.customHeadersHelper && !config.forceLoginMethod
      && !config.forceLoginGatewayUrl && !config.forceLoginOrgUUID
      && !Object.keys(config.mcpServers ?? {}).length && !config.additionalDirectories?.length
      && !config.permissions?.additionalDirectories?.length,
    '现有 Claude 设置含未获准的认证、MCP 或额外目录配置');
    const configuredRouteKeys = Object.keys(configured).filter(key => transportKeys.has(key.toUpperCase()));
    assert.ok(configuredRouteKeys.length === 2 && configuredRouteKeys.includes('ANTHROPIC_BASE_URL')
      && configuredRouteKeys.includes('ANTHROPIC_AUTH_TOKEN'), '现有设置须只有单一获准 Bearer 网关');
    assert.ok(typeof configured.ANTHROPIC_BASE_URL === 'string' && typeof configured.ANTHROPIC_AUTH_TOKEN === 'string'
      && /^\S+$/u.test(configured.ANTHROPIC_AUTH_TOKEN), '现有设置缺少可用于进程的网关或 Bearer 认证');
    assert.ok(gatewayEndpointSha(configured.ANTHROPIC_BASE_URL, true) === approvedEndpointSha,
      '现有 Claude 网关与获准摘要不符');
    return { ANTHROPIC_BASE_URL: configured.ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN: configured.ANTHROPIC_AUTH_TOKEN };
  }
  assert.equal(config.model, model);
  assert.equal(config.env?.ANTHROPIC_MODEL, model);
  assert.equal(config.env?.CLAUDE_CODE_SUBAGENT_MODEL, model);
  assert.ok(config.env?.ANTHROPIC_BASE_URL && config.env?.ANTHROPIC_AUTH_TOKEN, '缺少原有服务路由');
  for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
    assert.ok(!env[key] || env[key] === config.env[key], '环境变量路由与现有服务配置不一致');
  }
  return { ...env, ANTHROPIC_BASE_URL: config.env.ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN: config.env.ANTHROPIC_AUTH_TOKEN,
    ANTHROPIC_MODEL: model, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2048' };
}

function redactedStream(stream, values) {
  const projected = new PassThrough();
  const scrubbers = [...new Set(values.flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))]
    .sort((left, right) => right.length - left.length);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on('line', line => projected.write(scrubbers.reduce((text, value) => text.replaceAll(value, '[REDACTED]'), line) + '\n'));
  lines.on('close', () => projected.end());
  return projected;
}

function capture(role, args, cwd, claudeEnv, redactions = []) {
  const began = performance.now();
  const raw = join(root, role + '.ndjson');
  const child = spawn(resolve(binary), args, { cwd, windowsHide: true, env: claudeEnv });
  if (redactions.length) {
    child.stdout = redactedStream(child.stdout, redactions);
    child.stderr = redactedStream(child.stderr, redactions);
  }
  const events = [];
  const closed = once(child, 'close');
  child.stdin.on('error', () => {});
  child.stderr.on('data', bytes => appendFileSync(raw + '.stderr', bytes));
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    appendFileSync(raw, line + '\n');
    try { events.push(JSON.parse(line)); } catch { /* 原始行保留在授权目录。 */ }
  });
  return { child, events, closed, raw, began, role };
}

function usage(tracked) {
  const setup = tracked.events.find(event => event.type === 'system' && event.subtype === 'init');
  const result = tracked.events.find(event => event.type === 'result');
  const observed = result?.usage;
  const hostErrors = [...new Set(tracked.events
    .filter(event => event.type === 'assistant' && event.session_id === setup?.session_id)
    .map(event => event.error).filter(error => typeof error === 'string' && /^[a-z_]{1,64}$/u.test(error)))];
  const values = [observed?.input_tokens, observed?.cache_read_input_tokens, observed?.cache_creation_input_tokens, observed?.output_tokens];
  const billed = Object.keys(result?.modelUsage ?? {});
  // 同一模型消息可随思考和工具片段重复上报，按消息编号只保留最新可见用量。
  const partial = new Map(tracked.events.filter(event => event.type === 'assistant' && event.message?.id && event.message.usage)
    .map(event => [event.message.id, event.message]));
  const partialValues = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
  for (const message of partial.values()) {
    for (const key of Object.keys(partialValues)) {
      if (Number.isSafeInteger(message.usage[key])) partialValues[key] += message.usage[key];
    }
  }
  const total = values.every(value => Number.isSafeInteger(value) && value >= 0) ? values.reduce((a, b) => a + b, 0) : null;
  const expectedTools = tracked.role === 'child' ? ['Read'] : [];
  const complete = result?.subtype === 'success' && result.is_error === false && total > 0 && billed.length === 1 && billed[0] === model
    && setup?.model === model && setup.permissionMode === 'dontAsk' && Array.isArray(setup.mcp_servers) && setup.mcp_servers.length === 0
    && typeof setup.session_id === 'string' && result.session_id === setup.session_id
    && Number.isSafeInteger(result.num_turns) && result.num_turns > 0 && result.num_turns <= (tracked.role === 'child' ? 4 : 1)
    && JSON.stringify(setup.tools) === JSON.stringify(expectedTools);
  return { complete, requested_model: setup?.model, models: billed, host_errors: hostErrors,
    partial_messages: partial.size, partial_models: [...new Set([...partial.values()].map(message => message.model))],
    partial_usage: partial.size ? partialValues : null,
    elapsed_ms: tracked.began === undefined ? undefined : Math.round(performance.now() - tracked.began), turns: result?.num_turns,
    api_ms: result?.duration_api_ms, input: values[0], cached: values[1], cache_write: values[2], output: values[3], total,
    cost_estimate_usd: result?.total_cost_usd, raw_sha256: sha(tracked.raw) };
}
