import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const entry = process.env.KU04_ENTRY ? resolve(process.env.KU04_ENTRY) : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const rootModule = (path: string) => process.env.KU04_ENTRY ? pathToFileURL(resolve(entry, '..', path + '.js'))
  : new URL('../src/' + path + '.ts', import.meta.url);
const file = 'receiving.ts';
const model = 'economy-exact';
const before = 'export const limit = 5;\n';
const after = 'export const limit = 10;\n';

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.ok(result.stdout, result.stderr);
  return JSON.parse(result.stdout);
}

function fixture(t: TestContext, scopes = ['收货'], options: {
  model?: string; approvedModel?: string; modelEfforts?: Record<string, string>; effort?: string;
  expectedReason?: string; prepareCode?: string;
} = {}) {
  const selectedModel = options.model ?? model;
  const root = mkdtempSync(join(tmpdir(), '查证 验收-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const input = (name: string, body: unknown) =>
    writeFileSync(join(root, '.product-docs', 'inputs', name + '.json'), JSON.stringify(body));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.product-docs/\n');
  writeFileSync(join(root, file), before);
  writeFileSync(join(root, 'unrelated.txt'), '不允许传给查证模型');
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.invalid', ...args], { stdio: 'pipe' });
  git('init');
  git('add', '.');
  git('commit', '-m', '收货规则基线');
  input('maintenance-authorization', { base_revision: 0, scopes: scopes.map(scope_id => ({ scope_id, materials: [file] })),
    models: [options.approvedModel ?? selectedModel], model_efforts: options.modelEfforts,
    actions: ['read', 'dispatch', 'claim', 'submit'], budget_limit: 2 * scopes.length });
  assert.equal(cli(root, 'maintenance', 'authorization', 'grant', '--yes').status, 'active');
  const run = cli(root, 'run', 'create');
  input('task-delivery', { mode: 'change', paths: [file] });
  assert.equal(cli(root, 'context', '主会话内容不应交接', '--task-id', 'delivery').checkpoint, 0);
  input('maintenance-closeout', { project_id: 'fixture', run_id: run.run_id, model: selectedModel, effort: options.effort,
    items: scopes.map(scope_id => ({ scope_id, paths: [file], units: 2 })) });
  const prepared = cli(root, 'maintenance', 'closeout', 'prepare', 'delivery');
  if (options.prepareCode) {
    assert.equal(prepared.code, options.prepareCode);
    assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 0);
    return;
  }
  assert.equal(prepared.status, 'prepared');
  writeFileSync(join(root, file), after);
  input('task-delivery.finish', { checkpoint: 0, status: 'completed', summary: '主窗口交付内容不应交接',
    files: { [file]: createHash('sha256').update(after).digest('hex') },
    checks: [{ path: file, expected: '合成规则检查通过', actual: '合成规则检查通过' }] });
  assert.equal(cli(root, 'finish', 'delivery', '--attempt', 'finish').status, 'completed');
  const { batch } = cli(root, 'maintenance', 'closeout', 'finish', 'delivery');
  if (options.expectedReason) {
    assert.equal(batch.items[0].reason, options.expectedReason);
    assert.equal(batch.items[0].request, undefined);
    assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 0);
    return { root, batchId: batch.id };
  }
  assert.equal(batch.items[0].status, 'processing');
  return { root, batchId: batch.id, requestId: batch.items[0].request.id, check: batch.items[0].test_evidence[0],
    requests: Object.fromEntries(batch.items.map(item => [item.scope_id, item.request.id])) };
}

test('主窗口可按批次查询查证状态，首次查询不领取或读原件', t => {
  const { root, batchId, requestId } = fixture(t);
  const result = cli(root, 'maintenance', 'verification', 'status', batchId, requestId);
  assert.deepEqual(result, { status: 'ready', batch_id: batchId, request_id: requestId });
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.reserved, 2);
});

test('查证只交接本范围索引，按需读取固定原件，主窗口只收摘要和回执', async t => {
  const { root, batchId, requestId, check } = fixture(t);
  const { runMaintenanceVerification, readMaintenanceCandidate } = await import(rootModule('core/maintenance/verification').href);
  const outcome = await runMaintenanceVerification(root, batchId, requestId, async (handoff, read) => {
    assert.equal(handoff.model, model);
    assert.equal(handoff.scope_id, '收货');
    assert.deepEqual(handoff.materials, [file]);
    assert.doesNotMatch(JSON.stringify(handoff), /主会话内容|主窗口交付|unrelated\.txt|export const/);
    assert.equal(await read('unrelated.txt', 'after'), undefined);
    assert.equal(await read(file, 'before'), before);
    assert.equal(await read(file, 'after'), after);
    return { status: 'completed', call: { host: 'codex', model, session_id: 'sample-thread' },
      output: { summary: '普通仓上限从 5% 改为 10%', conditions: ['普通仓收货'], exceptions: [],
        citations: [{ path: file, version: 'before', line: 1 }, { path: file, version: 'after', line: 1 }],
        tests: [{ evidence_id: check, result: 'passed' }], pending: ['未核对现场角色'] } };
  });
  assert.equal(outcome.status, 'submitted');
  assert.match(outcome.receipt_id, /^verification-[a-f0-9]{64}$/);
  assert.equal(outcome.summary, '普通仓上限从 5% 改为 10%');
  assert.equal(outcome.candidate, undefined);
  const stored = await readMaintenanceCandidate(root, outcome.receipt_id);
  assert.equal(stored.candidate.schema_version, 1);
  assert.equal(stored.candidate.scope_id, '收货');
  assert.equal(stored.candidate.request_id, requestId);
  assert.equal(stored.candidate.call.model, model);
  assert.deepEqual(stored.candidate.result.conditions, ['普通仓收货']);
  assert.deepEqual(stored.candidate.result.pending, ['未核对现场角色']);
  const handoff = cli(root, 'maintenance', 'verification', 'handoff', outcome.receipt_id);
  assert.equal(handoff.status, 'submitted');
  assert.equal(handoff.evidence.summary, stored.candidate.result.summary);
  assert.deepEqual(handoff.evidence.sources, [{ path: file, before: [1], after: [1] }]);
  assert.equal(handoff.evidence.applicability, 'current');
  assert.deepEqual(handoff.evidence.pending, ['未核对现场角色']);
  assert.equal(handoff.evidence.publication.status, 'unpublished');
  assert.doesNotMatch(JSON.stringify(handoff.evidence), /sample-thread|authorization|git_head/);
  writeFileSync(join(root, file), 'export const limit = 12;\n');
  assert.equal(cli(root, 'maintenance', 'verification', 'handoff', outcome.receipt_id).evidence.applicability, 'needs_recheck');
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.used, 1);
  assert.equal(cli(root, 'maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
  assert.equal((await readMaintenanceCandidate(root, outcome.receipt_id)).code, 'authorization_revoked');
  assert.deepEqual(cli(root, 'maintenance', 'verification', 'handoff', outcome.receipt_id),
    { status: 'blocked', code: 'authorization_revoked' });
});

test('同一请求争用期间只有一个查证，过期接续拒绝旧持有者，重放读回同一回执', async t => {
  const { root, batchId, requestId, check } = fixture(t);
  const { runMaintenanceVerification } = await import(rootModule('core/maintenance/verification').href);
  let clock = 1;
  const timing = { leaseMs: 50, now: () => clock };
  const entered = Promise.withResolvers<void>();
  const resumeOld = Promise.withResolvers<void>();
  const completed = { status: 'completed', call: { host: 'codex', model, session_id: 'new-thread' },
    output: { summary: '独立查证已完成', conditions: ['普通仓'], exceptions: [],
      citations: [{ path: file, version: 'after', line: 1 }], tests: [{ evidence_id: check, result: 'passed' }], pending: [] } };
  const abandoned = runMaintenanceVerification(root, batchId, requestId, async (_handoff, read) => {
    await read(file, 'after');
    entered.resolve();
    await resumeOld.promise;
    assert.equal(await read(file, 'after'), undefined);
    return completed;
  }, timing);
  await entered.promise;
  const unexpectedHost = () => assert.fail('请求仍由同一持有者查证，或已有可重用回执');
  assert.equal((await runMaintenanceVerification(root, batchId, requestId, unexpectedHost, timing)).status, 'in_progress');
  clock += 51;
  const newOwner = await runMaintenanceVerification(root, batchId, requestId, async (_handoff, read) => {
    assert.equal(await read(file, 'after'), after);
    return completed;
  }, timing);
  resumeOld.resolve();
  assert.equal((await abandoned).code, 'VERIFICATION_LEASE_EXPIRED');
  assert.equal(newOwner.status, 'submitted');
  assert.deepEqual(await runMaintenanceVerification(root, batchId, requestId, unexpectedHost, timing), newOwner);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.used, 2);
});

test('独立上下文不可用保留额度，已提交证据与剩余额度随断点接续', async t => {
  const { root, batchId, requestId, check } = fixture(t);
  const { runMaintenanceVerification } = await import(rootModule('core/maintenance/verification').href);
  const unavailable = await runMaintenanceVerification(root, batchId, requestId, async () =>
    ({ status: 'paused', reason: 'independent_context_unavailable', charge: false }));
  assert.equal(unavailable.reason, 'independent_context_unavailable');
  assert.equal(unavailable.remaining_units, 2);
  const paused = await runMaintenanceVerification(root, batchId, requestId, async (_handoff, read) => {
    await read(file, 'before');
    return { status: 'checkpoint', call: { host: 'claude', model, session_id: 'first' },
      output: { summary: '旧规则 5%', conditions: ['普通仓'], exceptions: [], citations: [{ path: file, version: 'before', line: 1 }],
        tests: [], pending: ['补查新规则'] } };
  });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.reason, 'evidence_checkpoint');
  assert.equal(paused.remaining_units, 1);
  const final = await runMaintenanceVerification(root, batchId, requestId, async (handoff, read) => {
    assert.deepEqual(handoff.prior_evidence?.citations, [{ path: file, version: 'before', line: 1 }]);
    assert.equal(handoff.model, model);
    await read(file, 'after');
    return { status: 'completed', call: { host: 'claude', model, session_id: 'second' },
      output: { summary: '普通仓收货上限已改', conditions: ['普通仓'], exceptions: [],
        citations: [{ path: file, version: 'after', line: 1 }], tests: [{ evidence_id: check, result: 'passed' }], pending: [] } };
  });
  const stored = cli(root, 'maintenance', 'verification', 'candidate', final.receipt_id);
  assert.deepEqual(stored.candidate.calls.map(call => call.session_id), ['first', 'second']);
  assert.deepEqual(stored.candidate.result.citations.map(citation => citation.version), ['before', 'after']);
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.used, 2);
});

async function assertCodexEffort(t: TestContext, configured?: string) {
  const model = 'gpt-6.1-terra';
  const expectedEffort = configured ?? 'low';
  const { root, batchId, requestId, check } = fixture(t, ['收货'], {
    model,
    modelEfforts: configured ? { [model]: configured } : undefined,
  });
  const script = join(root, 'codex-double.mjs');
  writeFileSync(script, `
    import assert from 'node:assert/strict';
    import { createInterface } from 'node:readline';
    import { readdirSync } from 'node:fs';
    const argv = JSON.parse(process.argv[2]);
    assert.ok(argv.includes('app-server') && argv.includes('shell_tool') && argv.includes('unified_exec'));
    assert.deepEqual(readdirSync(process.cwd()), []);
    assert.notEqual(process.cwd(), ${JSON.stringify(root)});
    const emit = value => console.log(JSON.stringify(value));
    const observed = process.argv[3];
    let steps = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') emit({ id: msg.id, result: { userAgent: 'codex-double' } });
      if (msg.method === 'config/read') emit({ id: msg.id, result: { config: { web_search: 'disabled',
        mcp_servers: {}, features: Object.fromEntries(argv.flatMap((arg, i) => arg === '--disable' ? [[argv[i + 1], false]] : [])) } } });
      if (msg.method === 'thread/start') {
        assert.equal(msg.params.model, ${JSON.stringify(model)});
        assert.equal(msg.params.config.model_reasoning_effort, ${JSON.stringify(expectedEffort)});
        assert.equal(msg.params.allowProviderModelFallback, false);
        assert.equal(msg.params.cwd, process.cwd());
        assert.equal(msg.params.approvalPolicy, 'never');
        assert.equal(msg.params.sandbox, 'read-only');
        assert.equal(msg.params.ephemeral, true);
        assert.deepEqual(msg.params.environments, []);
        assert.deepEqual(msg.params.dynamicTools.map(x => x.name), ['read_verification_material']);
        emit({ id: msg.id, result: { model: ${JSON.stringify(model)}, reasoningEffort: observed,
          cwd: process.cwd(), approvalPolicy: 'never',
          sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [], thread: { id: 'isolated-thread',
            ephemeral: true, path: null, environments: [], parentThreadId: null, forkedFromId: null, cliVersion: '0.177.4' } } });
      }
      if (msg.method === 'mcpServerStatus/list') emit({ id: msg.id, result: { data: [], nextCursor: null } });
      if (msg.method === 'turn/start') {
        assert.equal(observed, ${JSON.stringify(expectedEffort)});
        assert.deepEqual(msg.params.environments, []);
        assert.equal(msg.params.effort, ${JSON.stringify(expectedEffort)});
        assert.doesNotMatch(msg.params.input[0].text, /主会话内容|主窗口交付|unrelated\\.txt|export const/);
        emit({ id: msg.id, result: { turn: { id: 'isolated-turn' } } });
        emit({ id: 'deny', method: 'item/tool/call', params: { threadId: 'isolated-thread', turnId: 'isolated-turn',
          tool: 'read_verification_material', arguments: { path: '../unrelated.txt', version: 'after' } } });
      }
      if (msg.id === 'deny') {
        assert.equal(msg.result.success, false);
        emit({ id: 'read', method: 'item/tool/call', params: { threadId: 'isolated-thread', turnId: 'isolated-turn',
          tool: 'read_verification_material', arguments: { path: ${JSON.stringify(file)}, version: 'after' } } });
      }
      if (msg.id === 'read') {
        assert.equal(msg.result.contentItems[0].text, ${JSON.stringify(after)});
        const reply = { disposition: 'candidate', result: { summary: '已查证新规则', conditions: ['普通仓'], exceptions: [],
          citations: [{ path: ${JSON.stringify(file)}, version: 'after', line: 1 }],
          tests: [{ evidence_id: ${JSON.stringify(check)}, result: 'passed' }], pending: [] } };
        emit({ method: 'item/completed', params: { threadId: 'isolated-thread', turnId: 'isolated-turn',
          item: { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(reply) } } });
        emit({ method: 'turn/completed', params: { threadId: 'isolated-thread', turn: { id: 'isolated-turn', status: 'completed' } } });
        steps++;
      }
    }
    assert.equal(steps, observed === ${JSON.stringify(expectedEffort)} ? 1 : 0);
  `);
  const { spawn } = await import('node:child_process');
  const { nativeVerificationHost } = await import(rootModule('adapters/hosts/verification').href);
  const { runMaintenanceVerification, readMaintenanceCandidate } = await import(rootModule('core/maintenance/verification').href);
  const host = (observed: string) => nativeVerificationHost('codex', (_host, args, options) =>
    args[0] === 'mcp' ? spawn(process.execPath, ['-e', 'console.log("[]")'], options)
      : spawn(process.execPath, [script, JSON.stringify(args), observed], options));
  if (configured) {
    const refused = await runMaintenanceVerification(root, batchId, requestId, host('low'));
    assert.equal(refused.reason, 'effort_mismatch');
    assert.equal(refused.remaining_units, 2);
  }
  const result = await runMaintenanceVerification(root, batchId, requestId, host(expectedEffort));
  assert.equal(result.status, 'submitted', JSON.stringify(result));
  const receipt = await readMaintenanceCandidate(root, result.receipt_id);
  assert.deepEqual(receipt.candidate.call, { host: 'codex', model, effort: expectedEffort, session_id: 'isolated-thread',
    turn_id: 'isolated-turn', version: '0.177.4' });
}

test('Codex 适配器启动独立线程并沿用历史 low，只响应范围内读原件', t => assertCodexEffort(t));
test('Codex 适配器启动独立线程并沿用 medium，宿主返回不同强度时禁止启动回合', t => assertCodexEffort(t, 'medium'));

test('Codex 只允许已登记且显式禁用的 MCP，线程不得暴露能力', async () => {
  const { nativeVerificationHost } = await import(rootModule('adapters/hosts/verification').href);
  const model = 'gpt-6.1-terra';
  const double = String.raw`
    import { createInterface } from 'node:readline';
    const [scenario,args] = process.argv.slice(1).map(JSON.parse);
    if (args[0] === 'mcp') {
      console.log(JSON.stringify([{name:scenario==='unsafe'?'service;unknown':'safe-service'}]));
      process.exit(0);
    }
    const emit=(value)=>console.log(JSON.stringify(value));
    const config={web_search:'disabled',features:Object.fromEntries(args.flatMap((arg,i) =>
      arg==='--disable'?[[args[i+1],false]]:[])),mcp_servers:{'safe-service':{enabled:false}}};
    if(scenario==='unknown')config.mcp_servers.extra={enabled:false};
    if(scenario==='enabled')config.mcp_servers['safe-service'].enabled=true;
    if(scenario==='ambiguous')delete config.mcp_servers['safe-service'].enabled;
    for await(const line of createInterface({input:process.stdin})){
      const m=JSON.parse(line);
      if(m.method==='initialize')emit({id:m.id,result:{}});
      if(m.method==='config/read')emit({id:m.id,result:{config}});
      if(m.method==='thread/start')emit({id:m.id,result:{model:'gpt-6.1-terra',reasoningEffort:'medium',cwd:process.cwd(),
        approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:false},instructionSources:[],
        thread:{id:'test',ephemeral:true,path:null,parentThreadId:null,forkedFromId:null,environments:[]}}});
      if(m.method==='mcpServerStatus/list') {
        const row={name:'safe-service',tools:{},resources:[],resourceTemplates:[]};
        if(scenario==='tools')row.tools={fetch:{}};
        if(scenario==='resources')row.resources=[{}];
        if(scenario==='templates')row.resourceTemplates=[{}];
        if(scenario==='incomplete')delete row.resources;
        if(scenario==='unknown_status')row.name='extra';
        emit({id:m.id,result:{data:[row],nextCursor:null}});
      }
      if(m.method==='turn/start'){
        if(!args.includes('mcp_servers.safe-service.enabled=false'))process.exit(2);
        emit({id:m.id,result:{turn:{id:'t1'}}});
        emit({method:'item/completed',params:{threadId:'test',turnId:'t1',item:{type:'agentMessage',
          phase:'final_answer',text:JSON.stringify({disposition:'candidate',result:{}})}}});
        emit({method:'turn/completed',params:{threadId:'test',turn:{id:'t1',status:'completed'}}});
      }
    }
  `;
  const run = (scenario: string) => nativeVerificationHost('codex', (_host, args, options) =>
    spawn(process.execPath, ['--input-type=module', '-e', double, JSON.stringify(scenario), JSON.stringify(args)], options))(
    { model, effort: 'medium', materials: [] }, async () => undefined, AbortSignal.timeout(10_000));
  assert.equal((await run('disabled')).status, 'completed');
  for (const scenario of ['unsafe', 'unknown', 'enabled', 'ambiguous', 'tools', 'resources', 'templates', 'unknown_status', 'incomplete']) {
    assert.deepEqual(await run(scenario), { status: 'paused', reason: 'independent_context_unavailable', charge: false }, scenario);
  }
});

test('Claude Code 暂收已证实的消息别名，最终回执才确认完整型号和用量', async t => {
  const model = 'deepseek-flash[1m]';
  const session = 'claude-independent-session';
  const observed = { input_tokens: 1625, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
  const finalUsage = { ...observed, output_tokens: 120 };
  const zeroUsage = { ...observed, input_tokens: 0 };
  const { root, batchId, requestId, check } = fixture(t, ['收货'], { model });
  const script = join(root, 'claude-double.mjs');
  writeFileSync(script, `
    import assert from 'node:assert/strict';
    import { readFileSync, readdirSync } from 'node:fs';
    import { join } from 'node:path';
    const argv = JSON.parse(process.argv[2]);
    const scenario = JSON.parse(process.argv[3]);
    for (const flag of ['--restricted','--safe-mode','--strict-mcp-config','--no-session-persistence']) assert.ok(argv.includes(flag));
    assert.equal(argv[argv.indexOf('--tools') + 1], 'Read');
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(argv[argv.indexOf('--model') + 1], scenario.expectedModel ?? ${JSON.stringify(model)});
    assert.ok(!argv.includes('--resume') && !argv.includes('--fallback-model'));
    assert.notEqual(process.cwd(), ${JSON.stringify(root)});
    const raw = readFileSync(0, 'utf8');
    assert.doesNotMatch(raw, /主会话内容|主窗口交付|unrelated\\.txt|export const/);
    const payload = JSON.parse(raw);
    assert.equal(payload.readable_files.length, 2);
    assert.deepEqual(readdirSync(process.cwd()), ['material-1.txt', 'material-2.txt']);
    const material = payload.readable_files.find(entry => entry.version === 'after');
    const selected = join(process.cwd(), material.file);
    const emit = value => console.log(JSON.stringify(value));
    const requestedModel = payload.model;
    const hostModel = scenario.initModel ?? requestedModel;
    const session = ${JSON.stringify(session)};
    emit({ type: 'system', subtype: 'init', model: hostModel, permissionMode: 'dontAsk', cwd: process.cwd(),
      session_id: session, tools: ['Read'], mcp_servers: [], claude_code_version: '2.1.346' });
    assert.equal(readFileSync(selected, 'utf8'), ${JSON.stringify(after)});
    const message = { id: 'synthetic-assistant-message', model: scenario.messageModel ?? 'deepseek-flash',
      usage: scenario.zeroUsage ? ${JSON.stringify(zeroUsage)} : ${JSON.stringify(observed)},
      content: scenario.assistantError ? [] : [{ type: 'tool_use', name: 'Read', id: 'r1', input: { file_path: selected } }] };
    emit({ type: 'assistant', session_id: scenario.messageSession ?? session, error: scenario.assistantError, message });
    if (!scenario.assistantError) {
      emit({ type: 'assistant', session_id: scenario.messageSession ?? session, message: { ...message, content: [] } });
      emit({ type: 'user', session_id: scenario.noToolSession ? undefined : scenario.toolSession ?? session,
        message: { content: [{ type: 'tool_result', tool_use_id: scenario.toolId ?? 'r1', is_error: false }] } });
    }
    const result = { disposition: 'candidate', result: { summary: '新规则已查证', conditions: ['普通仓'], exceptions: [],
      citations: [{ path: ${JSON.stringify(file)}, version: 'after', line: 1 }],
      tests: [{ evidence_id: ${JSON.stringify(check)}, result: 'passed' }], pending: [] } };
    if (!scenario.noResult) emit({ type: 'result', subtype: scenario.resultType ?? 'success', is_error: !!scenario.resultType,
      session_id: scenario.resultSession ?? session,
      usage: scenario.noUsage ? undefined : scenario.zeroUsage ? ${JSON.stringify(zeroUsage)} : ${JSON.stringify(finalUsage)},
      modelUsage: Object.fromEntries((scenario.billedModels ?? [requestedModel]).map(model => [model, {}])),
      result: JSON.stringify(result) });
  `);
  const { spawn } = await import('node:child_process');
  const { nativeVerificationHost } = await import(rootModule('adapters/hosts/verification').href);
  const { runMaintenanceVerification, readMaintenanceCandidate } = await import(rootModule('core/maintenance/verification').href);
  const host = (scenario = {}) => nativeVerificationHost('claude', (_host, args, options) =>
    spawn(process.execPath, [script, JSON.stringify(args), JSON.stringify(scenario)], options));
  const handoff = { model, materials: [file], evidence: [check] };
  const read = async (_path: string, version: string) => version === 'before' ? before : after;
  const authentication = { assistantError: 'authentication_failed', messageModel: '<synthetic>',
    resultType: 'error_during_execution', billedModels: [], zeroUsage: true };
  await t.test('同会话 synthetic 认证失败保留失败用量和断点，未提交候选', async t => {
    const failed = fixture(t, ['收货'], { model });
    const result = await runMaintenanceVerification(failed.root, failed.batchId, failed.requestId, host(authentication));
    assert.equal(result.status, 'paused');
    assert.equal(result.reason, 'authentication_failed');
    assert.equal(result.receipt_id, undefined);
    assert.equal(result.remaining_units, 1);
    assert.deepEqual(result.usage, [{ attempt: 1, session_id: session, observed: zeroUsage,
      final: { tokens: zeroUsage, confirmed: false } }]);
    assert.deepEqual(cli(failed.root, 'maintenance', 'verification', 'status', failed.batchId, failed.requestId), result);
  });
  await t.test('认证错误只认已绑定会话的结构化 synthetic 事件', async () => {
    for (const [scenario, reason] of [
      [{ ...authentication, messageModel: 'another-model' }, 'model_mismatch'],
      [{ ...authentication, assistantError: 'billing_error' }, 'model_mismatch'],
      [{ ...authentication, messageSession: 'another-session' }, 'independent_context_unavailable'],
      [{ ...authentication, resultSession: 'another-session' }, 'independent_context_unavailable'],
      [{ ...authentication, noResult: true }, 'authentication_failed'],
      [{ ...authentication, resultType: undefined, zeroUsage: false, billedModels: [model] }, 'authentication_failed'],
    ] as const) {
      const result = await host(scenario)(handoff, read, AbortSignal.timeout(10000));
      assert.equal(result.status, 'paused');
      assert.equal(result.reason, reason);
    }
  });
  await t.test('完整启动、基础消息、完整用量的脱敏顺序得到候选', async () => {
    const result = await host()(handoff, read, AbortSignal.timeout(10000));
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.call.model, model);
    assert.deepEqual(result.call.usage, finalUsage);
  });
  await t.test('工具回执省略会话字段时仍须关联同一会话已知的读取调用', async () => {
    const confirmed = await host({ noToolSession: true })(handoff, read, AbortSignal.timeout(10000));
    assert.equal(confirmed.status, 'completed', JSON.stringify(confirmed));
    const unlinked = await host({ noToolSession: true, toolId: 'unlinked-read' })(handoff, read, AbortSignal.timeout(10000));
    assert.deepEqual(unlinked, { status: 'paused', reason: 'host_failed' });
  });
  for (const [label, scenario, reason] of [
    ['基础启动型号', { initModel: 'deepseek-flash' }, 'model_mismatch'],
    ['其他消息型号', { messageModel: 'another-model' }, 'model_mismatch'],
    ['不同完整消息型号', { messageModel: 'another-model[1m]' }, 'model_mismatch'],
    ['跨会话消息', { messageSession: 'another-session' }, 'independent_context_unavailable'],
    ['跨会话工具回执', { toolSession: 'another-session' }, 'independent_context_unavailable'],
    ['跨会话最终回执', { resultSession: 'another-session' }, 'independent_context_unavailable'],
    ['缺最终回执', { noResult: true }, 'host_failed'],
    ['最终只报基础型号', { billedModels: ['deepseek-flash'] }, 'model_mismatch'],
    ['最终型号不符', { billedModels: ['another-model[1m]'] }, 'model_mismatch'],
    ['最终型号混合', { billedModels: [model, 'deepseek-flash'] }, 'model_mismatch'],
    ['最终用量缺失', { noUsage: true }, 'host_failed'],
    ['触及宿主轮次限制', { resultType: 'error_max_turns' }, 'host_failed'],
  ] as const) {
    await t.test(label, async () => {
      const reports = [];
      const result = await host(scenario)(handoff, read, AbortSignal.timeout(10000), async usage => { reports.push(usage); });
      assert.equal(result.status, 'paused', JSON.stringify(result));
      assert.equal(result.reason, reason);
      if ('billedModels' in scenario || 'resultType' in scenario) {
        assert.deepEqual(reports.at(-1), { session_id: session, observed, final: { tokens: finalUsage, confirmed: false } });
      } else {
        assert.ok(reports.every(usage => usage.final === undefined));
      }
    });
  }
  const otherModel = 'another-model[1m]';
  const unrelated = await host({ expectedModel: otherModel, messageModel: 'another-model' })(
    { ...handoff, model: otherModel }, read, AbortSignal.timeout(10000));
  assert.equal(unrelated.reason, 'model_mismatch');
  const refused = await runMaintenanceVerification(root, batchId, requestId, host({ noResult: true }));
  assert.equal(refused.reason, 'host_failed');
  assert.equal(refused.remaining_units, 1);
  assert.deepEqual(refused.usage, [{ attempt: 1, session_id: session, observed }]);
  assert.deepEqual(cli(root, 'maintenance', 'verification', 'status', batchId, requestId), refused);
  const result = await runMaintenanceVerification(root, batchId, requestId, host());
  assert.equal(result.status, 'submitted', JSON.stringify(result));
  const stored = await readMaintenanceCandidate(root, result.receipt_id);
  assert.deepEqual(stored.candidate.call, { host: 'claude', model, effort: 'low',
    session_id: session, version: '2.1.346', usage: finalUsage });
});

test('已授权 medium 时要求 high 的查证不会登记派工或预留额度', t => {
  fixture(t, ['收货'], { modelEfforts: { [model]: 'medium' }, effort: 'high', expectedReason: 'effort_not_allowed' });
});

test('未知推理强度和没有获准的 Claude 完整型号在派工前被拒绝', async t => {
  fixture(t, ['收货'], { effort: 'automatic', prepareCode: 'CLOSEOUT_PLAN_INVALID' });
  const { root } = fixture(t, ['收货'], { model: 'deepseek-flash[1m]', approvedModel: 'deepseek-flash',
    expectedReason: 'model_not_allowed' });
  const { grantMaintenanceAuthorization } = await import(rootModule('core/maintenance/authorization').href);
  for (const model_efforts of [{ [model]: 'automatic' }, { 'not-approved': 'medium' }]) {
    await assert.rejects(() => grantMaintenanceAuthorization(root, { base_revision: 1, models: [model], model_efforts,
      scopes: [{ scope_id: '收货', materials: [file] }], actions: ['read', 'dispatch'], budget_limit: 2 }));
  }
  const { nativeVerificationHost } = await import(rootModule('adapters/hosts/verification').href);
  const host = nativeVerificationHost('claude', () => assert.fail('坏参数不能启动宿主'));
  for (const [handoff, reason] of [[{ model: 'deepseek-flash[1m] --help' }, 'model_mismatch'],
    [{ model: 'deepseek-flash[1m]', effort: null }, 'effort_not_allowed']]) {
    const result = await host(handoff, () => assert.fail('坏参数不能读取材料'), AbortSignal.timeout(1000));
    assert.deepEqual(result, { status: 'paused', reason, charge: false });
  }
});

test('超时和额度不足保留断点并阻止超额调用，原预留只结算一次', async t => {
  const { root, batchId, requestId } = fixture(t);
  const { runMaintenanceVerification } = await import(rootModule('core/maintenance/verification').href);
  let invocations = 0;
  const waits = async (_handoff, _read, signal) => {
    invocations++;
    await new Promise<void>(done => {
      const hold = setTimeout(done, 2000);
      signal.addEventListener('abort', () => { clearTimeout(hold); done(); }, { once: true });
    });
    return { status: 'paused', reason: 'timeout' };
  };
  const first = await runMaintenanceVerification(root, batchId, requestId, waits, { timeoutMs: 40 });
  assert.equal(first.reason, 'timeout');
  assert.equal(first.remaining_units, 1);
  const second = await runMaintenanceVerification(root, batchId, requestId, async () => {
    invocations++;
    return { status: 'paused', reason: 'host_quota' };
  });
  assert.equal(second.reason, 'host_quota');
  assert.equal(second.remaining_units, 0);
  assert.deepEqual(await runMaintenanceVerification(root, batchId, requestId, waits), second);
  assert.equal(invocations, 2);
  assert.deepEqual(cli(root, 'maintenance', 'authorization', 'status').budget, { limit: 2, used: 2, reserved: 0, remaining: 0 });
});

test('撤权或来源漂移阻止新调用', async t => {
  const { root, batchId, requestId } = fixture(t);
  const { runMaintenanceVerification } = await import(rootModule('core/maintenance/verification').href);
  const neverInvoke = () => assert.fail('超出原授权的请求不得启动查证');
  writeFileSync(join(root, file), 'export const limit = 20;\n');
  assert.equal((await runMaintenanceVerification(root, batchId, requestId, neverInvoke)).code, 'VERIFICATION_SOURCE_CHANGED');
  writeFileSync(join(root, file), after);
  assert.equal(cli(root, 'maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
  assert.equal((await runMaintenanceVerification(root, batchId, requestId, neverInvoke)).code, 'authorization_revoked');
  assert.equal(cli(root, 'maintenance', 'verification', 'status', batchId, requestId).code, 'authorization_revoked');
  assert.equal(cli(root, 'maintenance', 'authorization', 'status').budget.used, 0);
});

test('查证中撤权后按已完成的查证结一次账，旧任务保持拒绝', async t => {
  const { root, batchId, requestId, check } = fixture(t);
  const { runMaintenanceVerification } = await import(rootModule('core/maintenance/verification').href);
  const result = await runMaintenanceVerification(root, batchId, requestId, async (_handoff, read) => {
    assert.equal(await read(file, 'after'), after);
    assert.equal(cli(root, 'maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
    assert.equal(cli(root, 'maintenance', 'verification', 'settle', batchId, requestId, '--yes').reason, 'in_progress');
    assert.deepEqual(cli(root, 'maintenance', 'authorization', 'status').budget,
      { limit: 2, used: 0, reserved: 2, remaining: 0 });
    assert.equal(await read(file, 'before'), undefined);
    return { status: 'completed', call: { host: 'codex', model, session_id: 'withdrawn-fixture' },
      output: { summary: '普通仓上限 10%', conditions: ['普通仓'], exceptions: [],
        citations: [{ path: file, version: 'after', line: 1 }],
        tests: [{ evidence_id: check, result: 'passed' }], pending: [] } };
  });
  assert.equal(result.code, 'authorization_revoked');
  const retry = await runMaintenanceVerification(root, batchId, requestId, async () => {
    assert.fail('撤权后不得启动宿主');
  });
  assert.equal(retry.code, 'authorization_revoked');
  const replay = cli(root, 'maintenance', 'verification', 'settle', batchId, requestId, '--yes');
  assert.equal(replay.status, 'settled');
  assert.equal(replay.used_units, 1);
  assert.deepEqual(cli(root, 'maintenance', 'verification', 'settle', batchId, requestId, '--yes'), replay);
  assert.deepEqual(cli(root, 'maintenance', 'authorization', 'status').budget,
    { limit: 2, used: 1, reserved: 0, remaining: 1 });
});

test('未领取的旧预留可并发释放，关联工作树和新授权均不能借结账领取旧任务', async t => {
  const { root, batchId, requestId } = fixture(t);
  const settle = (...options: string[]) => cli(root, 'maintenance', 'verification', 'settle', batchId, requestId, ...options);
  assert.equal(settle().code, 'VERIFICATION_ARGUMENT_INVALID');
  assert.equal(settle('--yes').code, 'VERIFICATION_AUTHORIZATION_ACTIVE');
  assert.equal(cli(root, 'maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
  const sibling = join(root, '关联树');
  execFileSync('git', ['-C', root, 'worktree', 'add', '--detach', sibling, 'HEAD'], { stdio: 'pipe' });
  cpSync(join(root, '.product-docs', 'maintenance'), join(sibling, '.product-docs', 'maintenance'), { recursive: true });
  assert.equal(cli(sibling, 'maintenance', 'verification', 'settle', batchId, requestId, '--yes').code,
    'VERIFICATION_REQUEST_NOT_FOUND');
  writeFileSync(join(root, '.product-docs/inputs/maintenance-authorization.json'), JSON.stringify({
    base_revision: 2, scopes: [{ scope_id: '收货', materials: [file] }], models: [model],
    actions: ['read', 'dispatch', 'claim', 'submit', 'publish'], budget_limit: 2,
  }));
  assert.equal(cli(root, 'maintenance', 'authorization', 'grant', '--yes').authorization.revision, 3);
  const settleProcess = async () => {
    const { stdout } = await promisify(execFile)(process.execPath,
      [entry, 'maintenance', 'verification', 'settle', batchId, requestId, '--yes', '--json'], { cwd: root, timeout: 15000 });
    return JSON.parse(stdout);
  };
  const [released, concurrent] = await Promise.all([settleProcess(), settleProcess()]);
  assert.equal(released.status, 'released');
  assert.equal(released.used_units, 0);
  assert.deepEqual(concurrent, released);
  assert.deepEqual(settle('--yes'), released);
  assert.equal(cli(root, 'maintenance', 'verification', 'run', batchId, requestId, 'codex').code, 'authorization_stale');
  assert.deepEqual(cli(root, 'maintenance', 'authorization', 'status').budget,
    { limit: 2, used: 0, reserved: 0, remaining: 2 });
});

test('查证前置检查明确未执行并发撤权时释放全部原预留', async t => {
  const { root, batchId, requestId } = fixture(t);
  const { runMaintenanceVerification } = await import(rootModule('core/maintenance/verification').href);
  await runMaintenanceVerification(root, batchId, requestId, async () => {
    assert.equal(cli(root, 'maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
    return { status: 'paused', reason: 'independent_context_unavailable', charge: false };
  });
  assert.deepEqual(cli(root, 'maintenance', 'authorization', 'status').budget,
    { limit: 2, used: 0, reserved: 0, remaining: 2 });
});

test('查证进程强退后按已持久的计量确认结账，片段计量留待核对', async t => {
  const { once } = await import('node:events');
  const { createInterface } = await import('node:readline');
  for (const confirmed of [true, false]) await t.test(confirmed ? '最终计量已确认' : '只有片段计量', async t => {
    const { root, batchId, requestId } = fixture(t);
    const script = join(root, 'ledger-process.mjs');
    writeFileSync(script, `
      import { runMaintenanceVerification } from ${JSON.stringify(rootModule('core/maintenance/verification').href)};
      import { once } from 'node:events';
      await runMaintenanceVerification(...process.argv.slice(2, 5), async (_handoff, _read, _signal, observe) => {
        const tokens = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 2 };
        await observe({ session_id: 'local-ledger-process', observed: tokens,
          ...(${confirmed} ? { final: { tokens, confirmed: true } } : {}) });
        const wait = once(process.stdin, 'data');
        console.log('已写入本地替身用量');
        await wait;
      }, { now: () => Date.now() - 300000 });
    `);
    const worker = spawn(process.execPath, [script, root, batchId, requestId]);
    t.after(() => worker.kill());
    const closed = once(worker, 'close');
    const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, '已写入本地替身用量');
    assert.equal(cli(root, 'maintenance', 'authorization', 'revoke', '1', '--yes').status, 'revoked');
    worker.kill('SIGKILL');
    await closed;
    const settle = () => cli(root, 'maintenance', 'verification', 'settle', batchId, requestId, '--yes');
    const first = settle();
    assert.equal(first.status, confirmed ? 'settled' : 'pending_review');
    if (!confirmed) assert.equal(first.reason, 'execution_unverified');
    assert.deepEqual(settle(), first);
    assert.equal(cli(root, 'maintenance', 'verification', 'run', batchId, requestId, 'claude').code, 'authorization_revoked');
    assert.deepEqual(cli(root, 'maintenance', 'authorization', 'status').budget,
      { limit: 2, used: confirmed ? 1 : 0, reserved: confirmed ? 0 : 2, remaining: confirmed ? 1 : 0 });
  });
});

test('同批的另一个请求等待当前会话释放租约', async t => {
  const { root, batchId, requests } = fixture(t, ['收货', '例外']);
  const { runMaintenanceVerification } = await import(rootModule('core/maintenance/verification').href);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = runMaintenanceVerification(root, batchId, requests.收货, async () => {
    held.resolve();
    await release.promise;
    return { status: 'paused', reason: 'host_quota' };
  });
  await held.promise;
  try {
    const waiting = await runMaintenanceVerification(root, batchId, requests.例外, () => assert.fail('同批只允许一个有效持有者'));
    assert.equal(waiting.status, 'in_progress');
  } finally { release.resolve(); await first; }
  const resumed = await runMaintenanceVerification(root, batchId, requests.例外, async handoff => {
    assert.equal(handoff.scope_id, '例外');
    return { status: 'paused', reason: 'host_quota' };
  });
  assert.equal(resumed.reason, 'host_quota');
  assert.equal(resumed.remaining_units, 1);
});

test('两个本地进程争用同批，败方读到处理中且不会启动第二个宿主', async t => {
  const { root, batchId, requestId, check } = fixture(t);
  const { spawn } = await import('node:child_process');
  const script = join(root, 'process-double.mjs');
  writeFileSync(script, `
    import { runMaintenanceVerification } from ${JSON.stringify(rootModule('core/maintenance/verification').href)};
    import { once } from 'node:events';
    const result = await runMaintenanceVerification(...process.argv.slice(2, 5), async (_handoff, read) => {
      const gate = once(process.stdin, 'data');
      console.log(JSON.stringify({ started: true }));
      await gate;
      process.stdin.pause();
      await read(${JSON.stringify(file)}, 'after');
      return { status: 'completed', call: { host: 'codex', model: ${JSON.stringify(model)}, session_id: 'local-process' },
        output: { summary: '规则已查证', conditions: [], exceptions: [],
          citations: [{ path: ${JSON.stringify(file)}, version: 'after', line: 1 }],
          tests: [{ evidence_id: ${JSON.stringify(check)}, result: 'passed' }], pending: [] } };
    });
    console.log(JSON.stringify(result));
  `);
  const first = spawn(process.execPath, [script, root, batchId, requestId]);
  const { createInterface } = await import('node:readline');
  const { once } = await import('node:events');
  const lines = createInterface({ input: first.stdout })[Symbol.asyncIterator]();
  const closed = once(first, 'close');
  t.after(() => first.kill());
  assert.deepEqual(JSON.parse((await lines.next()).value), { started: true });
  try {
    const rival = spawnSync(process.execPath, [script, root, batchId, requestId], { encoding: 'utf8', timeout: 10000 });
    assert.equal(rival.status, 0, rival.stderr);
    assert.equal(JSON.parse(rival.stdout).status, 'in_progress');
  } finally { first.stdin.end('继续'); }
  const winner = JSON.parse((await lines.next()).value);
  assert.equal(winner.status, 'submitted');
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(cli(root, 'maintenance', 'verification', 'status', batchId, requestId), winner);
});
