import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const [mode, codexExecutable, inputDirectory, proofDirectory] = process.argv.slice(2);
assert.ok(['probe', 'native'].includes(mode) && isAbsolute(codexExecutable ?? '') && inputDirectory && proofDirectory,
  '用法：脚本 <probe|native> <Codex.exe 绝对路径> <授权证据目录> <本机输出目录>');
const input = resolve(inputDirectory);
const proof = resolve(proofDirectory);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const sha256 = content => createHash('sha256').update(content).digest('hex');
const state = read(join(input, 'state.json'));
const root = resolve(state.root);
const consumer = join(proof, 'consumer');
assert.ok(relative(consumer, root).startsWith('..'), '授权项目须与受测项目分离');
const auth = read(state.trust);
assert.equal(auth.entries.length, 2);
assert.ok(auth.entries.every(item => item.baseline.digest === state.baseline.digest &&
  Date.parse(item.report.expires_at) > Date.now() + 180_000), '固定授权不足三分钟，请按真实评测流程重新发布');

const serverName = 'warehouse_permissions';
const toolName = 'ontowick_context';
const settings = {
  command: process.execPath,
  args: [join(root, 'node_modules/product-docs-workspace/dist/index.js'), 'mcp', '--project', root],
  env: {
    ONTOWICK_QUERY_POLICY_FILE: join(input, 'policy.json'),
    ONTOWICK_EVALUATION_TRUST: state.trust,
    ONTOWICK_EVIDENCE_MODE: 'compatible',
  },
  enabled_tools: [toolName],
  required: true,
};
const model = 'gpt-6.1-terra';
const effort = 'medium';
const prompt = readFileSync(join(input, 'business-prompt.txt'), 'utf8');
const instruction = '# 仓储岗位权限核对\n\n'
  + '收到原收货候选查询与明细签发权限问题时，先调用已注册的只读分题查询工具，'
  + '用工作单 warehouse-permissions，goal 填用户的仓储目标，预算可设 10000。'
  + '分别核对两题的返回引用和可采用范围，再说明线上仓储操作所缺的证据。全程只读。\n';

if (mode === 'probe') {
  mkdirSync(consumer, { recursive: true });
  writeFileSync(join(consumer, 'AGENTS.md'), instruction, { flag: 'wx' });
} else {
  const prior = read(join(proof, 'probe.json'));
  assert.equal(prior.modelTurnNotifications, 0);
  assert.deepEqual(prior.tools, [toolName]);
  assert.deepEqual(prior.adoption, [true, true, false]);
  assert.equal(readFileSync(join(consumer, 'AGENTS.md'), 'utf8'), instruction);
  const expected = state.actions.slice(0, 2).map(item => 'rules/' + item.key + '.md');
  assert.deepEqual(prior.materials.map(item => item.path), expected);
  for (const material of prior.materials) {
    assert.equal(sha256(readFileSync(join(consumer, material.path))), material.sha256,
      '会话读取的引用文件与回执摘要不符：' + material.path);
  }
}

// 进程继承当前 Codex 登录；授权和 MCP 配置只通过本线程注入。
const args = ['app-server', '--disable', 'hooks', '--disable', 'plugins', '-c', 'windows.sandbox="unelevated"'];
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ONTOWICK_/i.test(key)));
const log = join(proof, mode + '.ndjson');
const errors = join(proof, mode + '.stderr');
writeFileSync(log, '', { flag: 'wx' });
writeFileSync(errors, '', { flag: 'wx' });
const child = spawn(codexExecutable, args, { cwd: consumer, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
const exited = once(child, 'close');
const waiting = new Map();
const events = [];
let sequence = 0;
const send = message => child.stdin.write(JSON.stringify(message) + '\n');
child.stderr.on('data', bytes => appendFileSync(errors, bytes));
createInterface({ input: child.stdout }).on('line', line => {
  const event = JSON.parse(line);
  appendFileSync(log, line + '\n');
  if (event.method) events.push(event);
  waiting.get(event.id)?.(event);
});

async function rpc(method, params) {
  const id = ++sequence;
  const reply = await new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(method + ' 超时'));
    }, 35000);
    waiting.set(id, response => {
      clearTimeout(timer);
      waiting.delete(id);
      resolveReply(response);
    });
    send({ id, method, params });
  });
  if (reply.error) throw new Error(method + '：' + reply.error.message);
  return reply.result;
}

const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
const modelEvents = () => events.filter(event => ['turn/started', 'thread/tokenUsage/updated'].includes(event.method)).length;
const callArgs = { taskId: 'warehouse-permissions', goal: prompt, maxTokens: 10000 };
function checkReceipt(receipt) {
  assert.deepEqual(receipt.questions.map(item => item.confidence.may_rely_on_scope), [true, true, false]);
  assert.equal(receipt.questions[2].confidence.reason, 'RUNTIME_OBSERVATION_REQUIRED');
  return state.actions.slice(0, 2).map((item, index) => {
    const question = receipt.questions[index];
    const hit = receipt.results.find(result => result.question_id === question.id && result.record.id === item.claim);
    const path = 'rules/' + item.key + '.md';
    const source = hit?.basis.find(ref => ref.id === item.evidence && ref.locator === item.locator && ref.path === path);
    assert.ok(source, '缺少本题授权的固定引用：' + item.key);
    return { path, sha256: source.sha256 };
  });
}

try {
  await rpc('initialize', { clientInfo: { name: 'kr23_permission_native', version: '1' },
    capabilities: { experimentalApi: true } });
  send({ method: 'initialized' });
  const thread = await rpc('thread/start', { cwd: consumer, ephemeral: true, model, approvalPolicy: 'never',
    sandbox: 'workspace-write', config: { mcp_servers: { [serverName]: settings }, model_reasoning_effort: effort } });
  assert.ok(thread.instructionSources?.some(path => resolve(path) === join(consumer, 'AGENTS.md')),
    '该线程未加载受测项目指引');
  const threadId = thread.thread.id;
  const status = await rpc('mcpServerStatus/list', { threadId, serverName, detail: 'toolsAndAuthOnly' });
  const registered = status.data.find(item => item.name === serverName);
  const tools = Object.keys(registered?.tools ?? {});
  assert.deepEqual(tools, [toolName], JSON.stringify({ registered }));
  const meta = { codex: execFileSync(codexExecutable, ['--version'], { encoding: 'utf8' }).trim(),
    model: thread.model, effort: thread.reasoningEffort, approval: thread.approvalPolicy, sandbox: thread.sandbox.type,
    tools, registered: registered.runtimeStatus, instructions: thread.instructionSources.map(path => relative(consumer, path)) };

  if (mode === 'probe') {
    const result = await rpc('mcpServer/tool/call', { threadId, server: serverName, tool: toolName, arguments: callArgs });
    assert.equal(result.isError, false);
    const materials = checkReceipt(result.structuredContent);
    mkdirSync(join(consumer, 'rules'), { recursive: true });
    // 会话只能接触分题回执授权的脱敏摘录，项目外评测资料不进入消费目录。
    for (const material of materials) {
      const bytes = readFileSync(join(root, material.path));
      assert.equal(sha256(bytes), material.sha256, '固定引用原件已变化：' + material.path);
      writeFileSync(join(consumer, material.path), bytes, { flag: 'wx' });
    }
    assert.equal(modelEvents(), 0);
    const report = { ...meta, materials, modelTurnNotifications: 0,
      adoption: result.structuredContent.questions.map(item => item.confidence.may_rely_on_scope) };
    writeFileSync(join(proof, 'probe.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } else {
    assert.equal(modelEvents(), 0);
    const { turn } = await rpc('turn/start', { threadId, effort,
      input: [{ type: 'text', text: prompt, text_elements: [] }] });
    const deadline = Date.now() + 180_000;
    const completed = () => events.find(event => event.method === 'turn/completed' && event.params.turn.id === turn.id);
    while (!completed() && Date.now() < deadline) await delay(350);
    if (!completed()) {
      await rpc('turn/interrupt', { threadId, turnId: turn.id });
      throw new Error('单次模型回合超时');
    }
    const items = events.filter(event => event.method === 'item/completed' && event.params.turnId === turn.id)
      .map(event => event.params.item);
    const first = items.find(item => /ToolCall|commandExecution/.test(item.type));
    const tool = items.find(item => item.type === 'mcpToolCall' && item.server === serverName && item.tool === toolName);
    const answer = items.filter(item => item.type === 'agentMessage').at(-1)?.text;
    const report = { ...meta, turn: completed().params.turn.status, firstTool: first?.type,
      firstServer: first?.server, firstToolName: first?.tool, answers: Number(Boolean(answer)),
      modelTurns: events.filter(event => event.method === 'turn/started').length };
    writeFileSync(join(proof, 'native-result.json'), JSON.stringify(report, null, 2));
    assert.equal(report.turn, 'completed');
    assert.equal(report.modelTurns, 1);
    assert.equal(first, tool, '首个实际工具必须为授权分题入口');
    assert.ok(tool && answer, '未取得原生回执及答复');
    const structured = tool.result?.structuredContent ?? JSON.parse(tool.result.content[0].text);
    checkReceipt(structured);
    writeFileSync(join(proof, 'native-answer.txt'), answer, { flag: 'wx' });
    console.log(JSON.stringify(report));
  }
} finally {
  child.stdin.end();
  await exited;
}
