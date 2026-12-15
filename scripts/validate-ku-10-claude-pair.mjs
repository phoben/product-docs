import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const [directory, archivePath, archiveSha, previousPath, binary, mode] = process.argv.slice(2);
assert.ok(directory && archivePath && /^[a-f0-9]{64}$/.test(archiveSha ?? '') && previousPath && binary
  && ['prepare', 'run', 'inspect'].includes(mode) && process.platform === 'win32',
  '用法：node scripts/validate-ku-10-claude-pair.mjs 隔离目录 归档 摘要 上次用量.json Claude.exe prepare|run|inspect');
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
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:ORCA_|CLAUDECODE$|CLAUDE_CODE_(?:SESSION|SSE_PORT|ENTRYPOINT)|GIT_)/iu.test(key)));
const seat = { previous_main_slots: 2, previous_child_slots: 0, previous_tokens: previous.total };
const cap = 400_000;
const childReserve = 120_000;
const mainReserve = 60_000;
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

if (mode === 'prepare') {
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
  if (audit) {
    assert.equal(audit.archive_sha256, archiveSha, '预算审计与当前归档不符');
    assert.ok(audit.can_start_new_trial === true
      && Number.isSafeInteger(audit.verified_remaining) && audit.verified_remaining >= childReserve + mainReserve
      && audit.verified_remaining <= cap - previous.total,
    '历史用量仍待核实，试次保持关闭');
  }
  const priorMain = audit ? audit.occupied?.main_slots : seat.previous_main_slots;
  const priorChild = audit ? audit.occupied?.child_slots : seat.previous_child_slots;
  const available = audit ? audit.verified_remaining : cap - seat.previous_tokens;
  assert.ok(Number.isSafeInteger(priorMain) && priorMain >= seat.previous_main_slots && priorMain + 1 <= 4
    && Number.isSafeInteger(priorChild) && priorChild >= 0 && priorChild + 1 <= 2
    && available >= childReserve + mainReserve, '已占名额和预算不足');
  const budget = { previous_main_slots: priorMain, previous_child_slots: priorChild, verified_remaining_before_attempt: available };
  const claudeEnv = existingClaudeRoute();
  const pin = read(join(root, 'fixture.json'));
  assert.equal(pin.archiveSha, archiveSha);
  assert.equal(pin.cli_sha256, sha(cli));
  assert.equal(pin.current_sha256, sha(file));
  assert.equal(pin.before_sha256, hash(run('git', ['show', pin.before + ':' + source.path])));
  const auth = invoke('maintenance', 'authorization', 'status');
  assert.deepEqual([...auth.policy.actions].sort(), [...actions].sort());
  const { nativeVerificationHost } = await import(pathToFileURL(join(dist, 'adapters/hosts/verification.js')).href);
  const { runMaintenanceVerification, readMaintenanceCandidate } = await import(pathToFileURL(join(dist, 'core/maintenance/verification.js')).href);
  let tracked;
  const childHost = nativeVerificationHost('claude', (_host, args, options) => {
    assert.ok(!tracked && args.includes(model) && args.includes('--restricted') && args.includes('--safe-mode'));
    write('child-started.json', { model, ...budget, reserve: childReserve, cap });
    tracked = capture('child', [...args, '--max-turns', '4'], options.cwd, claudeEnv);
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
    const status = invoke('maintenance', 'closeout', 'status', pin.batch);
    const publication = invoke('knowledge', 'publish-scope', 'receiving');
    assert.equal(publication.status, 'blocked');
    assert.equal(status.delivery.published_count, 0);
    write('boundary.json', { published_count: status.delivery.published_count, publish: publication,
      presentation: status.presentation ?? null });
    const prompt = [
      '根据独立查证候选给仓管员两行交付答复，包含关键条件、例外及新旧来源行号，说明候选已提交、独立审核和发布仍待处理。只用所给证据。',
      JSON.stringify({ receipt: verification.receipt_id, result: candidate.result }),
    ].join('\n');
    write('main-started.json', { model, ...budget, child_tokens: childUsage.total, reserve: mainReserve, cap });
    const main = capture('main', ['--print', '--verbose', '--output-format', 'stream-json', '--restricted', '--safe-mode',
      '--strict-mcp-config', '--permission-mode', 'dontAsk', '--tools=', '--max-turns', '1', '--no-session-persistence', '--model', model],
    realpathSync(project), claudeEnv);
    main.child.stdin.end(prompt, 'utf8');
    const timer = setTimeout(() => main.child.kill(), 90_000);
    try { await main.closed; } finally { clearTimeout(timer); }
    const mainUsage = usage(main);
    write('main-summary.json', { ...mainUsage, answer: main.events.find(event => event.type === 'result')?.result });
    console.log(JSON.stringify({ verification: verification.status, receipt: verification.receipt_id, child: childUsage, main: mainUsage }));
  }
}

function existingClaudeRoute() {
  const config = read(join(env.USERPROFILE, '.claude/settings.json'));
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

function capture(role, args, cwd, claudeEnv) {
  const began = performance.now();
  const raw = join(root, role + '.ndjson');
  const child = spawn(resolve(binary), args, { cwd, windowsHide: true, env: claudeEnv });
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
  const total = values.every(Number.isSafeInteger) ? values.reduce((a, b) => a + b, 0) : null;
  const expectedTools = tracked.role === 'child' ? ['Read'] : [];
  const complete = result?.subtype === 'success' && result.is_error === false && total > 0 && billed.length === 1 && billed[0] === model
    && setup?.model === model && setup.permissionMode === 'dontAsk' && Array.isArray(setup.mcp_servers) && setup.mcp_servers.length === 0
    && JSON.stringify(setup.tools) === JSON.stringify(expectedTools);
  return { complete, requested_model: setup?.model, models: billed,
    partial_messages: partial.size, partial_models: [...new Set([...partial.values()].map(message => message.model))],
    partial_usage: partial.size ? partialValues : null,
    elapsed_ms: tracked.began === undefined ? undefined : Math.round(performance.now() - tracked.began), turns: result?.num_turns,
    api_ms: result?.duration_api_ms, input: values[0], cached: values[1], cache_write: values[2], output: values[3], total,
    cost_estimate_usd: result?.total_cost_usd, raw_sha256: sha(tracked.raw) };
}
