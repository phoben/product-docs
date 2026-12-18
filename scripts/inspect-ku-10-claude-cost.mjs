import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.ok(process.argv.length === 3, '用法：node scripts/inspect-ku-10-claude-cost.mjs 已完成的对照目录');
const root = resolve(process.argv[2]);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = text => Buffer.byteLength(text, 'utf8');
const planPath = join(root, 'comparison-plan.json');
const plan = read(planPath);
const frozen = read(new URL('../docs/validation/KU-10-Claude成本对照数据.json', import.meta.url));
assert.equal(hash(readFileSync(planPath)), frozen.plan_sha256);
assert.equal(plan.archive_sha256, frozen.archive_sha256);
const common = [plan.question, plan.answer_requirements].join('\n') + '\n';
const records = [];
let failureText;

for (const original of frozen.trials) {
  const dir = join(root, original.trial);
  const project = join(dir, 'warehouse');
  const entry = join(dir, 'node_modules/product-docs-workspace/dist/index.js');
  const fixture = read(join(dir, 'fixture.json'));
  assert.equal(fixture.archiveSha, frozen.archive_sha256);
  const stream = readFileSync(join(dir, 'main.ndjson'));
  assert.equal(hash(stream), original.main.stream_sha256);
  assert.equal(hash(readFileSync(entry)), fixture.cli_sha256);
  const events = stream.toString('utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line));
  const init = events.find(event => event.type === 'system' && event.subtype === 'init');
  const result = events.find(event => event.type === 'result');
  assert.equal(hash(result.result), original.answer_sha256);
  assert.equal(result.session_id, init.session_id);
  const sourcePath = 'policy/receiving.md';
  const policy = original.arm === 'direct'
    ? directEvidence(project, fixture, sourcePath)
    : candidateEvidence(project, entry, original.receipt_id);
  const contents = JSON.stringify(policy);
  const keyBytes = Object.fromEntries(Object.entries(policy).map(([key, value]) => [key, bytes(JSON.stringify(value))]));
  const structureBytes = bytes(contents) - Object.values(keyBytes).reduce((a, b) => a + b, 0);
  const compact = original.arm === 'pair' ? compactProjection(policy, read(join(dir, 'boundary.json'))) : undefined;
  const blocks = events.filter(event => event.type === 'assistant').flatMap(event => event.message?.content ?? []);
  if (original.outcome === 'failed_visible_answer') {
    const textBlocks = blocks.filter(block => block.type === 'text');
    assert.equal(textBlocks.length, 1);
    assert.equal(textBlocks[0].text.trim(), result.result.trim());
    failureText = result.result;
  }
  records.push({
    trial: original.trial, prompt_sha256: hash(common + contents), common_bytes: bytes(common),
    prompt_bytes: bytes(common + contents), evidence_value_bytes: keyBytes, json_structure_bytes: structureBytes,
    ...(compact ? { proposed_prompt_bytes: bytes(common + JSON.stringify(compact)) } : {}),
    transport_status: result.subtype, is_error: result.is_error, tool_blocks: blocks.filter(block => block.type === 'tool_use').length,
    text_blocks: blocks.filter(block => block.type === 'text').length, advertised_tools: init.tools.length,
    mcp_servers: init.mcp_servers.length, replayed_grade: original.rubric_passed,
  });
}

assert.ok(failureText, '缺少已冻结的失败答复');
const controls = await replayControls(root, failureText);
const hookRegistration = await probeHookRegistration(root);
console.log(JSON.stringify({ prompt_source: 'reconstructed_cli_stdin', records, controls,
  hook_registration: hookRegistration, model_turns: 0 }, null, 2));

function directEvidence(project, fixture, path) {
  const before = execFileSync('git', ['show', fixture.before + ':' + path], { cwd: project, encoding: 'utf8', windowsHide: true });
  const after = readFileSync(join(project, path), 'utf8');
  assert.equal(hash(before), fixture.before_sha256);
  assert.equal(hash(after), fixture.current_sha256);
  return {
    before, after, source: { path, before_line: 3, after_line: 3 },
    independent_candidate: '无，此次是主窗口直接查证', test_evidence: '只有证据索引，未提供测试结果或现场实测',
  };
}

function candidateEvidence(project, entry, receipt) {
  const result = JSON.parse(execFileSync(process.execPath, [entry, 'maintenance', 'verification', 'candidate', receipt, '--json'],
    { cwd: project, encoding: 'utf8', windowsHide: true }));
  assert.equal(result.status, 'submitted');
  return { receipt, ...result.candidate.result };
}

function compactProjection(policy, boundary) {
  // 仅压缩重复的证据字段名和追踪标识，原候选及实际试跑的输入保持可追溯。
  const paths = [...new Set(policy.citations.map(citation => citation.path))];
  assert.equal(paths.length, 1);
  const [path] = paths;
  const references = Object.fromEntries(policy.citations.map(citation => [citation.version, citation.line]));
  assert.deepEqual(Object.entries(references).map(([version, line]) => ({ path, version, line })), policy.citations);
  assert.equal(boundary.publish.status, 'blocked');
  assert.equal(boundary.published_count, 0);
  return {
    summary: policy.summary, conditions: policy.conditions, exceptions: policy.exceptions,
    source: { path, ...references }, test_states: policy.tests.map(test => test.result), pending: policy.pending,
    delivery: { candidate: 'submitted', review: 'pending', published_count: boundary.published_count },
  };
}

async function replayControls(root, malformedReply) {
  // 使用同一安装包的协议适配器。子进程仅逐行输出合成事件，不运行 Claude 或任何工具。
  const entry = join(root, '03-pair/node_modules/product-docs-workspace/dist/adapters/hosts/verification.js');
  const { nativeVerificationHost } = await import(pathToFileURL(entry).href);
  const model = 'deepseek-flash[1m]';
  const path = 'policy/receiving.md';
  const simulation = String.raw`
    const fixture = JSON.parse(process.argv[1]);
    const emit = row => process.stdout.write(JSON.stringify(row) + '\n');
    const session_id = 'offline-review-control';
    const usage = { input_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 };
    emit({type:'system',subtype:'init',model:fixture.model,session_id,cwd:process.cwd(),permissionMode:'dontAsk',
      tools:['Read'],mcp_servers:[]});
    if (fixture.kind !== 'text') {
      const name = fixture.kind === 'structured_tool' ? 'Bash' : 'Read';
      emit({type:'assistant',session_id,message:{id:'a1',model:fixture.model,usage,content:[{type:'tool_use',
        id:'r1',name,input:{file_path:'material-1.txt'}}]}});
      emit({type:'user',session_id,message:{content:[{type:'tool_result',tool_use_id:'r1',is_error:false}]}});
    }
    emit({type:'result',subtype:'success',is_error:false,session_id,usage,modelUsage:{[fixture.model]:{}},result:fixture.answer});
  `;
  const invoke = (kind, answer) => nativeVerificationHost('claude', (_host, _args, options) =>
    spawn(process.execPath, ['-e', simulation, JSON.stringify({ kind, answer, model })], options))(
    { model, materials: [path] }, () => Promise.resolve('合成流程仅允许 Read。'), AbortSignal.timeout(10_000));
  const fake = await invoke('text', malformedReply);
  const invalidTool = await invoke('structured_tool', '');
  const normal = await invoke('allowed_read', JSON.stringify({ disposition: 'candidate', result: {
    summary: '发布说明中的 Bash 是引用示例，当前仓储只核对 Read 回执。',
    conditions: ['普通 A 仓'], exceptions: ['直送仓另核'],
    citations: [{ path, version: 'before', line: 1 }], tests: [], pending: ['独立审核待办'],
  } }));
  assert.equal(fake.status, 'paused');
  assert.equal(fake.reason, 'host_failed');
  assert.equal(invalidTool.status, 'paused');
  assert.equal(invalidTool.reason, 'independent_context_unavailable');
  assert.equal(normal.status, 'completed');
  return { simulated_final_with_pseudo_tool_text: fake.reason, structured_unauthorized_tool: invalidTool.reason,
    valid_evidence_mentioning_tool_name: normal.status };
}

async function probeHookRegistration(root) {
  const dist = join(root, '03-pair/node_modules/product-docs-workspace/dist');
  const { installClaudeHooks } = await import(pathToFileURL(join(dist, 'adapters/hosts/hook-install.js')).href);
  const temporary = realpathSync(tmpdir());
  const project = realpathSync(mkdtempSync(join(temporary, 'ku10-offline-hook-')));
  assert.equal(dirname(project), temporary);
  assert.match(basename(project), /^ku10-offline-hook-/u);
  try {
    const installed = await installClaudeHooks(project, { cli_entry: join(dist, 'index.js') });
    assert.equal(installed.requires_trust, true);
    assert.equal(installed.native_verification, 'not_verified');
    const settings = read(join(project, '.claude/settings.json'));
    return { events: Object.keys(settings.hooks).sort(), requires_trust: installed.requires_trust,
      native_verification: installed.native_verification };
  } finally {
    rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  }
}
