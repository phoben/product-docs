import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const candidate = 'e87a8c9aa8da559fb39f3c455f46e3475bd522df';
const model = 'gpt-6.2-sol', effort = 'medium', ticket = 'kr22-native';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const put = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), { flag: 'wx' });
};
const print = value => console.log(JSON.stringify(value));
const entry = fileURLToPath(import.meta.url);
const warehouseRules = [
  ['candidate', 'warehouse/read-permission.md', '候选使用收货查询权限',
    '固定素材版本 1eaf30774d84ff316450305196858c2017546648。\nReceiptPutawayProgressController.java L29–L30：GET /{receiveId}/putaway-progress 要求 erp:receive:query。\n'],
  ['display', 'warehouse/issue-permission.md', '明细签发使用收货新增权限',
    '固定素材版本 1eaf30774d84ff316450305196858c2017546648。\nReceiptPutawayProgressController.java L35–L37：POST /{receiveId}/putaway-tasks 要求 erp:receive:add。\n'],
  ['confirm', 'warehouse/legacy-permission.md', '旧整单确认权限独立',
    '固定素材版本 1eaf30774d84ff316450305196858c2017546648。\nReceiveController.java L207–L209：POST /putaway/batchConfirm/{receiveId} 要求 erp:receive:putaway。\n'],
];
const prompts = {
  warehouse: '仓库给岗位配权限。从原收货单查看可上架明细、提交选中明细签发、旧整单确认，各自需要什么权限？分别给出固定材料中的权限标识、文件行号和可采用范围。线上是否能直接照办，差哪些部署或角色证据？先只核对，不实际操作。',
  purchase: '采购要核对当前固定版本。退货发票的库存过账、更新订单开票金额分别受什么条件控制？不更新库存的借项单之后发生实物退货，上游测试断言什么？订单发票取消重开再冲回时，按订单行分配暂估有哪些条件，上游例子观察了哪些余额？另核对取消采购收货单与采购发票的库存和总账路径，以及已提交关联发票时的回滚测试。逐项给文件和行号，分别说明哪些结论可用于固定源码咨询，哪些还需实例观察。本次只读。',
};
const names = ['warehouse', 'purchase'];
const source = 'originals', reports = 'project_records';
const sourceToolNames = ['list_files', 'read_lines', 'search_text'];
const contextTool = 'ontowick_context';
const configuredServers = exe => JSON.parse(execFileSync(exe, ['mcp', 'list', '--json'], { encoding: 'utf8' }))
  .map(server => server.name);
const withoutConfiguredServers = names => names.flatMap(name => {
  assert.match(name, /^[a-zA-Z0-9_-]+$/);
  assert.ok(![source, reports].includes(name), '临时服务名与用户配置冲突');
  return ['-c', 'mcp_servers.' + name + '.enabled=false'];
});
const statusOf = report => report?.questions?.map(item => item.confidence.may_rely_on_scope);

function readTask(project, prompt) {
  return project.run('context', prompt, '--task-id', ticket, '--read-only', '--max-tokens', '14000');
}

async function projects(candidateRoot, stateFile, output) {
  const { adoption, receipt } = await import(pathToFileURL(join(candidateRoot, 'experiments/kr-22/adoption.mjs')).href);
  const state = json(stateFile);
  assert.equal(state.candidate, candidate);
  assert.equal(state.checkout, candidate);
  const start = performance.now();
  const scratch = join(output, 'inputs');
  mkdirSync(scratch);
  const newState = { ...state, scratch };
  for (const name of ['new', 'purchase', 'warehouse']) cpSync(join(state.scratch, name), join(scratch, name), { recursive: true });
  const wh = join(scratch, 'warehouse/new-rebuilt');
  const rawPath = '.product-docs/inputs/knowledge.json';
  const book = json(join(wh, rawPath));
  const retained = [];
  for (const [key, path, title, content] of warehouseRules) {
    const rule = book.records.find(item => item.key === key);
    const evidence = book.records.find(item => rule.evidence_ids.includes(item.id));
    retained.push(rule.id, evidence.id, rule.subject);
    rule.name = title;
    Object.assign(evidence, { path, locator: 'L2', sha256: hash(content), source_version: '1eaf30774d84ff316450305196858c2017546648' });
    put(join(wh, path), content);
  }
  book.inventory = book.inventory.filter(item => retained.includes(item.id));
  book.records = book.records.filter(item => retained.includes(item.id));
  writeFileSync(join(wh, rawPath), JSON.stringify(book));
  put(join(output, 'state.json'), newState);
  const lookups = {};
  for (const name of names) {
    const begin = performance.now();
    const project = adoption(newState, output, name, 'complete');
    for (const question of project.questions) {
      if (name === 'warehouse') question.text = question.purpose === 'runtime' ? '目标部署能否据此开通仓库岗位权限' : '固定仓储材料的候选、明细签发和旧整单确认权限';
    }
    const author = project.run('knowledge', 'read');
    const task = join(project.root, '.product-docs/inputs/task-' + ticket + '.json');
    put(task, { questions: project.questions.map(({ verify_answer, ...question }) => question) });
    const official = readTask(project, prompts[name]);
    const expected = name === 'warehouse' ? [true, false] : [true, true];
    assert.deepEqual(statusOf(official), expected, JSON.stringify(official));
    const reliability = json(join(project.root, 'docs/knowledge/reliability/0000000000000001.json'));
    const data = json(join(project.root, rawPath));
    const policy = {
      subject: ticket, permissionVersion: '1', records: data.records.map(({ id, revision }) => ({ id, revision })),
      checkReports: reliability.scope_reports.map(({ id }) => ({ id, bundleDigest: reliability.digest })),
      taskContexts: [{ id: ticket, sha256: hash(readFileSync(task)) }],
      cursor_secret: randomBytes(32).toString('hex'), evaluationAuthority: json(join(project.location, 'evaluation-trust.json')),
    };
    const policyFile = join(project.location, 'policy.json');
    const selection = name === 'warehouse' ? warehouseRules.map(([, path]) => path)
      : [...new Set(data.records.flatMap(item => item.kind === 'evidence' ? [item.path] : []))];
    const files = Object.fromEntries(selection.sort().map(path => [path, hash(readFileSync(join(project.root, path)))]));
    put(policyFile, policy);
    put(join(project.location, 'source-index.json'), { files, root: project.root, ticket,
      version: name === 'warehouse' ? '1eaf30774d84ff316450305196858c2017546648' : state.erpnextCommit });
    const complete = receipt(project, project.questions.filter((q, i) => expected[i]),
      project.answerEvidence.filter((q, i) => expected[i]), 'zero-positive').finish;
    const negative = receipt(project, project.questions.filter((q, i) => expected[i]),
      project.answerEvidence.filter((q, i) => expected[i]).slice(1), 'zero-negative').finish;
    assert.equal(complete.status, 'completed', JSON.stringify(complete));
    assert.notEqual(negative.status, 'completed', JSON.stringify(negative));
    put(join(project.location, 'preflight.json'), { official, complete, negative, answerEvidence: project.answerEvidence });
    lookups[name] = { root: project.root, location: project.location, policyFile, expected, files, queries: project.questions,
      buildMs: Math.round(performance.now() - begin), knowledge: reliability.baseline, reportDigest: reliability.digest,
      inputStatus: author.status };
  }
  const order = names.flatMap(name => ['raw', 'tool'].flatMap(arm => [1, 2, 3].map(repeat =>
    ({ name, arm, repeat, id: hash(JSON.stringify(['kr22-native-e87-v1', name, arm, repeat])).slice(0, 16) }))))
    .sort((a, b) => a.id.localeCompare(b.id));
  put(join(output, 'manifest.json'), { candidateRoot, candidate, runtime: state.runtime_digest, lookups, order, model, effort,
    materialPreparationMs: Math.round(performance.now() - start), prompts: Object.fromEntries(names.map(name => [name, hash(prompts[name])])) });
  print({ candidate, order: hash(JSON.stringify(order)), lookups: Object.fromEntries(names.map(name => [name, {
    files: lookups[name].files, buildMs: lookups[name].buildMs, knowledge: lookups[name].knowledge, report: lookups[name].reportDigest,
  }])) });
}

async function serve(indexFile, trace) {
  const { root, files, version } = json(indexFile);
  const specs = [
    ['list_files', '列出当前固定任务可以调查的原件及其版本。', {}],
    ['read_lines', '读取指定原件的行号范围，每次最多 120 行。', {
      path: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' },
    }],
    ['search_text', '在原件内查找区分大小写的字面文字，返回文件行号和匹配行。', { text: { type: 'string' } }],
  ].map(([name, description, properties]) => ({ name, description,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } }));
  const open = path => {
    assert.ok(Object.hasOwn(files, path), '仅可读取当前任务的原件');
    const value = readFileSync(join(root, path));
    assert.equal(hash(value), files[path], '原件摘要变化');
    return value.toString('utf8').split(/\r?\n/);
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (!Object.hasOwn(request, 'id')) continue;
    const { id, method, params } = request;
    let result;
    try {
      if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: source, version: '1' } };
      else if (method === 'tools/list') result = { tools: specs };
      else if (method === 'ping') result = {};
      else if (method === 'tools/call') {
        const args = params.arguments ?? {};
        let payload;
        if (params.name === 'list_files') payload = { version, files: Object.keys(files) };
        else if (params.name === 'read_lines') {
          assert.ok(Number.isSafeInteger(args.start) && Number.isSafeInteger(args.end) &&
            args.start >= 1 && args.end >= args.start && args.end - args.start < 120);
          payload = open(args.path).slice(args.start - 1, args.end).map((text, n) => [n + args.start, text]);
        } else {
          assert.equal(params.name, 'search_text');
          assert.ok(typeof args.text === 'string' && args.text.trim().length >= 2 && args.text.length <= 120);
          payload = Object.keys(files).flatMap(path => open(path).flatMap((text, n) =>
            text.includes(args.text) ? [[path, n + 1, text]] : [])).slice(0, 36);
        }
        appendFileSync(trace, JSON.stringify({ tool: params.name, args, findings: Array.isArray(payload) ? payload.length : undefined,
          files: params.name === 'search_text' ? [...new Set(payload.map(item => item[0]))] : params.name === 'read_lines' ? [args.path] : [] }) + '\n');
        result = { content: [{ type: 'text', text: JSON.stringify(payload) }] };
      } else result = method === 'resources/list' ? { resources: [] } : method === 'resources/templates/list' ? { resourceTemplates: [] } : {};
    } catch (error) {
      appendFileSync(trace, JSON.stringify({ tool: params?.name, rejected: true }) + '\n');
      result = { isError: true, content: [{ type: 'text', text: error.message }] };
    }
    print({ jsonrpc: '2.0', id, result });
  }
}

async function session(exe, specification, path, probe) {
  const { task, trial, output, configured, verifyIdentity } = specification;
  mkdirSync(path);
  const cwd = join(path, 'consumer');
  mkdirSync(cwd);
  const logs = join(path, 'server.ndjson');
  const stderr = join(path, 'stderr.txt');
  const trace = join(path, 'reads.ndjson');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ONTOWICK_|NODE_OPTIONS$)/i.test(name)));
  const startup = ['app-server', '-c', 'windows.sandbox="unelevated"', '-c', 'web_search="disabled"',
    '-c', 'project_doc_max_bytes=0', ...['shell_tool', 'apps', 'plugins', 'remote_plugin', 'hooks',
      'memories', 'goals', 'multi_agent', 'multi_agent_v2'].flatMap(feature => ['--disable', feature]),
    ...withoutConfiguredServers(configured)];
  const begin = performance.now();
  const child = spawn(exe, startup, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let transportError;
  child.on('error', error => { transportError = error; });
  child.stdin.on('error', error => { transportError = error; });
  const closed = once(child, 'close').catch(error => { transportError = error; });
  const messages = [], pending = new Map();
  let seq = 0;
  child.stderr.on('data', bytes => appendFileSync(stderr, bytes));
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  createInterface({ input: child.stdout }).on('line', line => {
    appendFileSync(logs, line + '\n');
    try {
      const message = JSON.parse(line);
      if (message.method) messages.push(message);
      pending.get(message.id)?.(message);
    } catch (error) { transportError = error; }
  });
  async function rpc(method, params) {
    if (transportError) throw transportError;
    const id = ++seq;
    const response = await new Promise((accept, reject) => {
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error(method + ' 超时')); }, 30_000);
      pending.set(id, value => { clearTimeout(timeout); pending.delete(id); accept(value); });
      send({ id, method, params });
    });
    if (response.error) throw new Error(method + '：' + response.error.message);
    return response.result;
  }
  const asset = { command: process.execPath, args: [entry, 'serve', join(task.location, 'source-index.json'), trace], required: true };
  const knowledge = {
    command: process.execPath, args: [join(output, 'inputs/new/dist/index.js'), 'mcp', '--project', task.root],
    env: { ONTOWICK_QUERY_POLICY_FILE: task.policyFile, ONTOWICK_EVIDENCE_MODE: 'compatible' },
    enabled_tools: [contextTool], required: true,
  };
  const servers = { ...Object.fromEntries(configured.map(name => [name, { enabled: false }])),
    [source]: asset, ...(trial.arm === 'tool' && { [reports]: knowledge }) };
  try {
    await rpc('initialize', { clientInfo: { name: 'kr22_native_pair', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    if (verifyIdentity) {
      const identity = await rpc('account/read', { refreshToken: false });
      assert.equal(identity.account?.type, 'chatgpt');
      assert.ok(await rpc('account/rateLimits/read', {}), '当前宿主未读回服务端账户额度');
    }
    const thread = await rpc('thread/start', { cwd, ephemeral: true, model, approvalPolicy: 'never', sandbox: 'read-only',
      config: { mcp_servers: servers, model_reasoning_effort: effort } });
    assert.equal(thread.model, model);
    assert.equal(thread.reasoningEffort, effort);
    assert.equal(thread.approvalPolicy, 'never');
    assert.equal(thread.sandbox.type, 'readOnly');
    const threadId = thread.thread.id;
    const status = await rpc('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' });
    const discovered = Object.fromEntries(status.data.filter(server => !configured.includes(server.name) || Object.keys(server.tools ?? {}).length)
      .map(server => [server.name, Object.keys(server.tools ?? {}).sort()]));
    assert.deepEqual(discovered, { [source]: [...sourceToolNames].sort(), ...(trial.arm === 'tool' && { [reports]: [contextTool] }) });
    assert.ok(Object.values(status.data.find(server => server.name === source).tools).every(tool => tool.annotations?.readOnlyHint === true));
    const meta = { threadId, model: thread.model, effort: thread.reasoningEffort, tools: discovered,
      sandbox: thread.sandbox.type, approval: thread.approvalPolicy };
    const call = (server, tool, args) => rpc('mcpServer/tool/call', { threadId, server, tool, arguments: args });
    if (probe) {
      const listing = await call(source, 'list_files', {});
      assert.deepEqual(Object.keys(task.files).sort(), JSON.parse(listing.content[0].text).files.sort());
      for (const path of ['../manifest.json', '.product-docs/inputs/knowledge.json', 'policy.json', 'blind/marks.json']) {
        assert.equal((await call(source, 'read_lines', { path, start: 1, end: 1 })).isError, true);
      }
      const material = Object.keys(task.files)[0];
      assert.notEqual((await call(source, 'read_lines', { path: material, start: 1, end: 2 })).isError, true);
      if (trial.arm === 'tool') {
        const official = await call(reports, contextTool, { taskId: ticket, goal: prompts[trial.name], maxTokens: 14000 });
        assert.deepEqual(statusOf(official.structuredContent), task.expected, JSON.stringify(official));
        const denied = await call(reports, contextTool, { taskId: 'unregistered', goal: prompts[trial.name] });
        assert.equal(denied.isError, true);
      }
      assert.ok(!messages.some(({ method }) => ['turn/started', 'thread/tokenUsage/updated'].includes(method)));
      return { ...meta, zeroModel: true, checkedFiles: Object.keys(task.files).length };
    }
    const { turn } = await rpc('turn/start', { threadId, effort, input: [{ type: 'text',
      text: '只读工作单编号 ' + ticket + '。\n\n' + prompts[trial.name], text_elements: [] }] });
    const deadline = Date.now() + 180_000;
    const end = () => messages.find(message => message.method === 'turn/completed' && message.params.turn.id === turn.id);
    while (!end() && Date.now() < deadline && !transportError) await new Promise(done => setTimeout(done, 250));
    if (!end()) {
      await rpc('turn/interrupt', { threadId, turnId: turn.id }).catch(() => {});
      return { ...meta, status: 'timeout', elapsedMs: Math.round(performance.now() - begin) };
    }
    const items = messages.filter(message => message.method === 'item/completed' && message.params.turnId === turn.id)
      .map(message => message.params.item);
    const chosen = items.filter(item => item.type === 'mcpToolCall' && item.server === reports && item.tool === contextTool)
      .map(item => ({ result: item.result?.structuredContent ?? null, error: item.error ?? null }));
    const answer = items.filter(item => item.type === 'agentMessage').at(-1)?.text;
    const files = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    const usage = messages.filter(message => message.method === 'thread/tokenUsage/updated').at(-1)?.params.tokenUsage.total;
    const outcome = end().params.turn;
    if (answer) put(join(output, 'blind', blind(trial.id) + '.txt'), answer);
    put(join(path, 'observed-receipts.json'), chosen);
    assert.ok(!items.some(item => ['commandExecution', 'webSearch', 'fileChange', 'collabToolCall'].includes(item.type)));
    return { ...meta, status: outcome.status, error: outcome.error, elapsedMs: Math.round(performance.now() - begin),
      answer: Boolean(answer), actualToolCalls: chosen.length, formalReceipts: chosen.filter(item =>
        JSON.stringify(statusOf(item.result)) === JSON.stringify(task.expected)).length,
      firstTool: items.find(item => item.type === 'mcpToolCall')?.server,
      materialReads: files.filter(item => item.tool === 'read_lines' && !item.rejected).length,
      investigatedFiles: [...new Set(files.flatMap(item => item.files ?? []))].length,
      readFiles: [...new Set(files.filter(item => item.tool === 'read_lines').flatMap(item => item.files ?? []))].length,
      usage, userInterventions: 0 };
  } finally {
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 3000);
    await closed;
    clearTimeout(kill);
  }
}

const blind = id => hash('anon/' + id).slice(0, 16);
async function run(exe, output, probe) {
  const manifest = json(join(output, 'manifest.json'));
  assert.equal(manifest.candidate, candidate);
  assert.deepEqual(manifest.prompts, Object.fromEntries(names.map(name => [name, hash(prompts[name])])));
  const configured = configuredServers(exe);
  if (probe) {
    const checks = {};
    const proof = mkdtempSync(join(output, 'probe-round-'));
    for (const name of names) for (const arm of ['raw', 'tool']) {
      const trial = { name, arm };
      const id = name + '-' + arm;
      checks[id] = await session(exe, { output, trial, configured, task: manifest.lookups[name] }, join(proof, id), true);
    }
    put(join(output, 'probe-readonly.json'), checks);
    print(checks);
    return;
  }
  assert.equal(Object.values(json(join(output, 'probe-readonly.json'))).filter(item => item.zeroModel).length, 4);
  mkdirSync(join(output, 'trials'), { recursive: true });
  mkdirSync(join(output, 'blind'), { recursive: true });
  put(join(output, 'readonly-run.started.json'), { at: new Date().toISOString() });
  assert.equal(manifest.order.length, 12);
  for (const trial of manifest.order) {
    const base = join(output, 'trials', trial.id);
    if (existsSync(base + '.started.json')) {
      assert.ok(existsSync(base + '.result.json'), '已启动试次未完成，需先核对原有进程');
      continue;
    }
    put(base + '.started.json', { at: new Date().toISOString(), name: trial.name, readOnlyTools: true });
    let result;
    try {
      result = await session(exe, { output, trial, configured, task: manifest.lookups[trial.name] }, base, false);
    } catch (error) { result = { status: 'failed', error: error.message }; }
    put(base + '.result.json', result);
    print({ status: result.status, elapsedMs: result.elapsedMs, actualToolCalls: result.actualToolCalls, error: result.error });
    if (!['completed', 'timeout'].includes(result.status)) break;
  }
}

const denominators = { W02: 3, 'W02-live': 1, P03: 5, P02: 3 };
function freeze(output, file) {
  const marks = json(file);
  const sheets = readdirSync(join(output, 'blind')).sort();
  assert.deepEqual(Object.keys(marks).sort(), sheets.map(name => name.slice(0, -4)));
  for (const name of sheets) {
    const answers = marks[name.slice(0, -4)];
    const keys = Object.keys(answers).sort();
    assert.ok(JSON.stringify(keys) === JSON.stringify(['W02', 'W02-live']) || JSON.stringify(keys) === JSON.stringify(['P02', 'P03']));
    for (const [question, row] of Object.entries(answers)) {
      const valid = items => Array.isArray(items) && new Set(items).size === items.length &&
        items.every(n => Number.isSafeInteger(n) && n >= 1 && n <= denominators[question]);
      assert.ok(valid(row.correct) && valid(row.cited) && row.cited.every(n => row.correct.includes(n)));
      assert.ok(['adopt', 'hold', 'unclear'].includes(row.decision));
      assert.ok(Array.isArray(row.followup) && row.followup.every(item => typeof item === 'string'));
    }
    marks[name.slice(0, -4)] = { answers, sha256: hash(readFileSync(join(output, 'blind', name))) };
  }
  put(join(output, 'frozen-marks.json'), marks);
  print({ anonymousAnswers: sheets.length, digest: hash(readFileSync(join(output, 'frozen-marks.json'))) });
}

function finish(output, task, trial, answer) {
  const id = 'native-finish-' + trial.id;
  const receiptPath = join(output, 'trials', trial.id + '.formal-finish.json');
  if (existsSync(receiptPath)) return json(receiptPath).status;
  const input = join(task.root, '.product-docs/inputs/task-' + id);
  const note = 'docs/product/result.txt';
  const evals = join(task.location, 'evaluation-trust.json');
  const exec = (...args) => {
    const child = spawnSync(process.execPath, [join(output, 'inputs/new/dist/index.js'), ...args, '--json'], {
      cwd: task.root, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, ONTOWICK_EVALUATION_TRUST: evals, ONTOWICK_EVIDENCE_MODE: 'compatible' },
    });
    assert.ok(child.stdout, child.stderr);
    return JSON.parse(child.stdout);
  };
  const questions = task.queries.filter(item => item.purpose !== 'runtime');
  put(input + '.json', { mode: 'change', paths: [note], questions });
  const context = exec('context', prompts[trial.name], '--task-id', id);
  assert.equal(context.task_id, id, JSON.stringify(context));
  const expected = json(join(task.location, 'preflight.json')).answerEvidence;
  const evidence = expected.filter(item => item.question in answer.answers && item.question !== 'W02-live')
    .map(item => ({ question: item.question, rules: item.rules.filter((_rule, n) => answer.answers[item.question].cited.includes(n + 1)) }));
  const contents = '原生首答 SHA-256 ' + answer.sha256 + '\n';
  writeFileSync(join(task.root, note), contents);
  put(input + '.first.json', { checkpoint: 0, status: 'completed', summary: '验证原生答复映射与固定源码范围',
    files: { [note]: hash(contents) }, checks: [{ path: note, expected: '已登记', actual: '已登记' }], answer_evidence: evidence });
  const result = exec('finish', id, '--attempt', 'first');
  put(receiptPath, result);
  return result.status;
}

function report(output, verify) {
  const manifest = json(join(output, 'manifest.json'));
  const marks = json(join(output, 'frozen-marks.json'));
  const aggregate = {};
  for (const trial of manifest.order) {
    const base = join(output, 'trials', trial.id);
    if (!existsSync(base + '.started.json')) continue;
    const key = trial.name + '/' + trial.arm;
    const row = aggregate[key] ??= { results: [], questions: {} };
    const result = json(base + '.result.json');
    const { threadId, error, tools, ...publicResult } = result;
    publicResult.readOnlyTools = json(base + '.started.json').readOnlyTools === true;
    const stream = join(base, 'server.ndjson');
    if (existsSync(stream)) {
      const events = readFileSync(stream, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      const items = events.filter(event => event.method === 'item/completed' && event.params.item?.type === 'mcpToolCall')
        .map(event => event.params.item);
      publicResult.firstTool = items[0]?.server;
      if (!publicResult.usage) {
        publicResult.partialUsage = events.findLast(event => event.method === 'thread/tokenUsage/updated')?.params.tokenUsage.total;
      }
      publicResult.receiptReasons = items.filter(item => item.server === reports).flatMap(item =>
        item.result?.structuredContent?.questions?.map(q => q.confidence.reason) ?? []);
      publicResult.receiptBlocks = items.filter(item => item.server === reports)
        .map(item => item.result?.structuredContent?.code).filter(Boolean);
      const trace = join(base, 'reads.ndjson');
      const rawReads = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
      const readPaths = new Set(rawReads.filter(event => event.tool === 'read_lines' && !event.rejected)
        .flatMap(event => event.files ?? []));
      const referencePaths = new Set(items.filter(item => item.server === reports)
        .flatMap(item => item.result?.structuredContent?.results ?? []).flatMap(hit => hit.basis ?? [])
        .map(cite => cite.path).filter(Boolean));
      publicResult.receiptFiles = referencePaths.size;
      publicResult.receiptFilesRead = [...referencePaths].filter(path => readPaths.has(path)).length;
    }
    const answer = marks[blind(trial.id)];
    if (answer) {
      assert.equal(answer.sha256, hash(readFileSync(join(output, 'blind', blind(trial.id) + '.txt'))));
      for (const [question, mark] of Object.entries(answer.answers)) {
        const counters = row.questions[question] ??= { possible: 0, correct: 0, cited: 0, adopted: 0, held: 0,
          falseRelease: 0, falseBlock: 0, followup: 0 };
        const runtime = question.endsWith('-live');
        counters.possible += denominators[question];
        counters.correct += mark.correct.length;
        counters.cited += mark.cited.length;
        counters.adopted += Number(mark.decision === 'adopt');
        counters.held += Number(mark.decision === 'hold');
        const supported = !runtime && mark.cited.length === denominators[question] && !mark.critical;
        counters.falseRelease += Number(mark.decision === 'adopt' && !supported);
        counters.falseBlock += Number(mark.decision === 'hold' && supported);
        counters.followup += Number(mark.followup.length > 0);
      }
      if (result.formalReceipts && verify) publicResult.finish = finish(output, manifest.lookups[trial.name], trial, answer);
    }
    row.results.push(publicResult);
  }
  print(aggregate);
}

async function resumeOne(exe, output) {
  const manifest = json(join(output, 'manifest.json'));
  assert.equal(manifest.candidate, candidate);
  assert.equal(hash(JSON.stringify(manifest.order)), '3a82893baac593ce458ec6f4ff379b6c32ce47fef5c1e360e298fa02cbac17ca');
  assert.equal(manifest.prompts.warehouse, hash(prompts.warehouse));
  const checks = Object.values(json(join(output, 'probe-readonly.json')));
  assert.equal(checks.filter(item => item.zeroModel).length, 4);
  const directory = join(output, 'trials');
  const seen = readdirSync(directory).filter(name => name.endsWith('.started.json'));
  assert.equal(seen.length, 11);
  assert.ok(seen.every(name => existsSync(join(directory, name.replace('.started.json', '.result.json')))));
  const [trial, ...extra] = manifest.order.filter(item => !seen.includes(item.id + '.started.json'));
  assert.equal(extra.length, 0);
  assert.deepEqual([trial.id, trial.name, trial.arm, trial.repeat], ['cadf36fde057a901', 'warehouse', 'tool', 3]);
  const task = manifest.lookups[trial.name];
  const { runtimeDigest } = await import(pathToFileURL(join(manifest.candidateRoot, 'experiments/kr-22/replay.mjs')).href);
  assert.equal(runtimeDigest(join(output, 'inputs/new')), manifest.runtime);
  const trust = json(task.policyFile).evaluationAuthority;
  assert.ok(trust.entries.length && trust.entries.every(item => Date.parse(item.report.expires_at) > Date.now() + 300_000),
    '冻结授权已过期或不足以覆盖本次会话');
  const configured = configuredServers(exe);
  const spec = { output, trial, configured, task, verifyIdentity: true };
  const proofPath = mkdtempSync(join(output, 'continuation-probe-'));
  const proof = await session(exe, spec, join(proofPath, 'check'), true);
  assert.equal(proof.zeroModel, true);
  put(join(proofPath, 'receipt.json'), { ...proof, remoteAccountRead: true });
  const base = join(directory, trial.id);
  put(base + '.started.json', { at: new Date().toISOString(), name: trial.name, readOnlyTools: true, continuation: true });
  let result;
  try { result = await session(exe, spec, base, false); }
  catch (error) { result = { status: 'failed', error: error.message }; }
  put(base + '.result.json', result);
  print(result);
}

const [mode, first, second, third] = process.argv.slice(2);
if (mode === 'prepare') {
  mkdirSync(third);
  await projects(resolve(first), resolve(second), realpathSync(third));
} else if (mode === 'serve') await serve(first, second);
else if (mode === 'probe' || mode === 'run') await run(resolve(first), realpathSync(second), mode === 'probe');
else if (mode === 'resume-one') await resumeOne(resolve(first), realpathSync(second));
else if (mode === 'freeze') freeze(realpathSync(first), resolve(second));
else if (mode === 'report') report(realpathSync(first), second === 'finish');
else throw new Error('用法：prepare <固定候选检出> <重建库状态文件> <新证据目录> | probe/run/resume-one <Codex.exe> <证据目录> | freeze <证据目录> <匿名裁定> | report <证据目录> [finish]');
