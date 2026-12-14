import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const [mode, baseDir, executable] = process.argv.slice(2);
assert.ok(['probe', 'native', 'claude-config'].includes(mode) && baseDir &&
  (mode === 'claude-config' || executable), '用法：validate-kr21-host.mjs <probe|native|claude-config> <验收根> [Codex 二进制]');
const base = resolve(baseDir);
const owner = join(base, 'owner');
const consumer = join(base, 'codex');
const state = JSON.parse(readFileSync(join(base, 'state.json'), 'utf8'));
const policyFile = join(base, 'policy.json');
const server = 'warehouse_review';
const tool = 'ontowick_context';
const model = 'gpt-6.1-terra';
const effort = 'medium';
const env = { ONTOWICK_QUERY_POLICY_FILE: policyFile,
  ONTOWICK_EVALUATION_TRUST: join(base, 'evaluation-trust.json'), ONTOWICK_EVIDENCE_MODE: 'compatible' };
const settings = { command: process.execPath,
  args: [join(owner, 'node_modules/product-docs-workspace/dist/index.js'), 'mcp', '--project', owner], env };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
for (const host of ['codex', 'claude']) {
  const root = join(base, host);
  assert.equal(sha(readFileSync(join(root, state.material))), state.materialHash);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), state.git[host]);
}
assert.ok(Date.parse(state.reportExpires) > Date.now() + 180000, '评测授权临近到期');
if (mode === 'claude-config') {
  writeFileSync(join(base, 'claude-mcp.json'), JSON.stringify({ mcpServers: { [server]: settings } }));
  writeFileSync(join(base, 'claude-settings.json'), JSON.stringify({ disableAllHooks: true }));
  process.exit(0);
}

// 使用与 KR-23 相同的 App Server 结构化线程配置，不拼接 shell 中的 MCP 参数。
const args = ['app-server', '--disable', 'hooks', '--disable', 'plugins'];
if (process.platform === 'win32') args.push('-c', 'windows.sandbox="unelevated"');
const child = spawn(resolve(executable), args, { cwd: consumer, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ONTOWICK_/i.test(key))) });
const closed = once(child, 'close');
const log = join(base, `codex-${mode}-${Date.now()}.ndjson`);
child.stderr.on('data', bytes => appendFileSync(log + '.stderr', bytes));
const pending = new Map();
const events = [];
let sequence = 0;
const send = value => child.stdin.write(JSON.stringify(value) + '\n');
createInterface({ input: child.stdout }).on('line', line => {
  appendFileSync(log, line + '\n');
  const value = JSON.parse(line);
  if (value.method) events.push(value);
  pending.get(value.id)?.(value);
});
async function rpc(method, params) {
  const id = ++sequence;
  const value = await new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' 超时')); }, 35000);
    pending.set(id, reply => { clearTimeout(timer); pending.delete(id); resolveReply(reply); });
    send({ id, method, params });
  });
  if (value.error) throw new Error(method + '：' + value.error.message);
  return value.result;
}
const callCount = () => events.filter(event => event.method === 'turn/started').length;
const content = result => result?.structuredContent ?? JSON.parse(result.content[0].text);
const check = ({ questions, results }) => {
  assert.deepEqual(questions.map(item => item.confidence?.may_rely_on_scope), state.adoption);
  assert.ok(results.every(item => !item.basis?.length || item.basis.some(ref => ref.sha256 === state.materialHash)));
};

try {
  await rpc('initialize', { clientInfo: { name: 'kr21_followup', version: '1' }, capabilities: { experimentalApi: true } });
  send({ method: 'initialized' });
  const thread = await rpc('thread/start', { cwd: consumer, ephemeral: true, model, approvalPolicy: 'never',
    sandbox: 'workspace-write', config: { mcp_servers: { [server]: { ...settings, enabled_tools: [tool], required: true } },
      model_reasoning_effort: effort } });
  const threadId = thread.thread.id;
  assert.ok(thread.instructionSources?.some(file => resolve(file) === join(consumer, 'AGENTS.md')));
  const status = await rpc('mcpServerStatus/list', { threadId, serverName: server, detail: 'toolsAndAuthOnly' });
  const tools = Object.keys(status.data.find(item => item.name === server)?.tools ?? {});
  assert.deepEqual(tools, [tool]);
  const meta = { model: thread.model, effort: thread.reasoningEffort, sandbox: thread.sandbox.type, tools };
  const invoke = async (maxTokens, cursor) => content(await rpc('mcpServer/tool/call', { threadId, server, tool,
    arguments: { taskId: state.task, goal: state.goal, maxTokens, ...(cursor ? { cursor } : {}) } }));
  if (mode === 'probe') {
    const page = await invoke(state.budget);
    const rest = await invoke(12000, page.next_cursor);
    assert.ok(page.next_cursor && page.results.length === state.firstPage);
    assert.equal(rest.results.length, state.remainder);
    assert.deepEqual(page.questions.map(item => item.confidence?.may_rely_on_scope), [true, false, false]);
    assert.ok(page.results.every(item => item.basis?.some(ref => ref.sha256 === state.materialHash)));
    check(rest);
    const original = readFileSync(policyFile);
    const bundleFile = join(owner, 'docs/knowledge/reliability/0000000000000001.json');
    const originalBundle = readFileSync(bundleFile);
    const initial = await invoke(12000);
    const keys = result => result.results.map(item => [item.question_id, item.record.id, item.basis.map(ref => ref.sha256)]);
    const rebuild = () => JSON.parse(execFileSync(process.execPath, [settings.args[0], 'knowledge', 'rebuild-index', '--json'],
      { cwd: owner, encoding: 'utf8' })).index.status;
    assert.equal(rebuild(), 'ready');
    const index = join(owner, '.product-docs/cache/knowledge.sqlite');
    renameSync(index, index + '.kr21-' + Date.now());
    const missingIndex = await invoke(12000);
    assert.deepEqual(keys(missingIndex), keys(initial));
    assert.equal(missingIndex.index.status, 'degraded');
    const rebuiltStatus = rebuild();
    assert.equal(rebuiltStatus, 'ready');
    const rebuilt = await invoke(12000);
    assert.deepEqual(keys(rebuilt), keys(initial));
    try {
      const policy = JSON.parse(original);
      writeFileSync(policyFile, JSON.stringify({ ...policy, permissionVersion: '2', records: [] }));
      const invalid = await invoke(12000, page.next_cursor);
      assert.equal(invalid.code, 'CURSOR_INVALID');
      const withheld = await invoke(12000);
      assert.equal(withheld.results.length, 0);
      const { digest } = await import(pathToFileURL(join(owner, 'node_modules/product-docs-workspace/dist/schema/knowledge.js')));
      const seal = ({ digest: _previous, ...body }) => ({ ...body, digest: digest(body) });
      const [entry] = policy.evaluationAuthority.entries;
      const pin = ({ id, revision, digest: hash }) => ({ id, revision, digest: hash });
      const authorize = (report, extra = {}) => writeFileSync(policyFile, JSON.stringify({
        ...policy, ...extra, evaluationAuthority: { ...policy.evaluationAuthority, entries: [{ ...entry, report }] },
      }));
      // 这里只切换合成授权，用以探测宿主投影。真实报告发布和恢复门槛由 KR-19 专项执行。
      const paused = seal({ ...entry.report, revision: 2, status: 'suspended', supersedes: pin(entry.report),
        statistics: { ...entry.report.statistics, critical_false_accepts: 1 } });
      authorize(paused);
      assert.equal((await invoke(12000, page.next_cursor)).code, 'CURSOR_INVALID');
      const held = await invoke(12000);
      assert.deepEqual(held.questions.slice(0, 2).map(item => item.confidence.assessment.status), ['suspended', 'suspended']);
      const replacement = seal({ ...entry.report, revision: 3, supersedes: pin(paused),
        inputs: { ...entry.report.inputs, digest: digest('合成的替代报告输入') } });
      const bundle = JSON.parse(originalBundle);
      const [source, runtime] = bundle.scope_reports;
      const updated = seal({ ...bundle, scope_reports: [seal({ ...source, evaluation: pin(replacement) }), runtime],
        evaluations: [replacement] });
      writeFileSync(bundleFile, JSON.stringify(updated));
      authorize(replacement, { checkReports: policy.checkReports.map(item => ({ ...item, bundleDigest: updated.digest })) });
      const recovered = await invoke(12000);
      check(recovered);
      assert.equal(recovered.questions[0].confidence.assessment.report.revision, 3);
    } finally {
      writeFileSync(bundleFile, originalBundle);
      writeFileSync(policyFile, original);
    }
    const restored = await invoke(12000);
    check(restored);
    assert.equal(callCount(), 0);
    const result = { ...meta, first: page.results.length, rest: rest.results.length, revoked: 'CURSOR_INVALID',
      index: [missingIndex.index.status, rebuiltStatus], paused: 2, replacement: 3,
      restored: restored.results.length, modelTurns: 0 };
    writeFileSync(join(base, 'codex-probe.json'), JSON.stringify(result));
    console.log(JSON.stringify(result));
  } else {
    assert.equal(JSON.parse(readFileSync(join(base, 'codex-probe.json'), 'utf8')).modelTurns, 0);
    const { turn } = await rpc('turn/start', { threadId, effort,
      input: [{ type: 'text', text: readFileSync(join(base, 'prompt.txt'), 'utf8'), text_elements: [] }] });
    const completed = () => events.find(event => event.method === 'turn/completed' && event.params.turn.id === turn.id);
    const deadline = Date.now() + 150000;
    while (!completed() && Date.now() < deadline) await new Promise(done => setTimeout(done, 350));
    if (!completed()) await rpc('turn/interrupt', { threadId, turnId: turn.id });
    const items = events.filter(event => event.method === 'item/completed' && event.params.turnId === turn.id)
      .map(event => event.params.item);
    const first = items.find(item => /ToolCall|commandExecution/.test(item.type));
    const queries = items.filter(item => item.type === 'mcpToolCall' && item.server === server && item.tool === tool);
    const receipts = queries.filter(item => item.result).map(item => ({ query: item, receipt: content(item.result) }));
    const initial = receipts.find(item => item.receipt.next_cursor);
    const next = initial && receipts.find(item => item.query.arguments?.cursor === initial.receipt.next_cursor);
    const answer = items.filter(item => item.type === 'agentMessage').at(-1)?.text;
    const result = { ...meta, turns: callCount(), status: completed()?.params.turn.status, first: first?.type,
      firstServer: first?.server, calls: queries.length, cursor: Boolean(initial), continued: Boolean(next),
      answer: Boolean(answer), usage: events.filter(event => event.method === 'thread/tokenUsage/updated').at(-1)?.params.tokenUsage?.total };
    writeFileSync(join(base, 'codex-native-result.json'), JSON.stringify(result));
    if (answer) writeFileSync(join(base, 'codex-answer.txt'), answer);
    console.log(JSON.stringify(result));
    assert.ok(result.status === 'completed' && result.turns === 1 && first === queries[0] &&
      result.cursor && result.continued && answer, '宿主没有在一次回合完成首查与真实续页');
  }
} finally {
  child.stdin.end();
  await closed;
}
