import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const replay = fileURLToPath(new URL('./replay.mjs', import.meta.url));
const digest = data => createHash('sha256').update(data).digest('hex');
const load = file => JSON.parse(readFileSync(file, 'utf8'));
const store = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2), { flag: 'wx' });
const seed = 'kr22-codex-102-v1';
const model = 'gpt-6.2-sol';
const effort = 'medium';
const timeoutMs = 120_000;
const questions = { warehouse: ['W01', 'W02'], erpnext: ['P01', 'P02', 'P03'], P03: ['P03'], W02: ['W02'] };
const latestCandidate = 'a326a6144b14205e1f3797e52178e9b8d385daa5';
const latestRuntime = '02d5b6fa52b600f3e1e0f18d7a7169616420c7552bfce460943d00ed7ebd039d';
const latestSeed = 'kr22-codex-fixed-v1';
const latestConditions = [
  ['P03', 'complete', 'development'],
  ['P03', 'missing-material', 'development'],
  ['W02', 'complete', 'development'],
  ['W02', 'complete', 'runtime'],
];
const adoption = fileURLToPath(new URL('./adoption.mjs', import.meta.url));
const latestRubric = fileURLToPath(new URL('./codex-latest-review.md', import.meta.url));
const rubricDigest = () => digest(readFileSync(latestRubric));
const isolationFlags = ['--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--ephemeral',
  '-s', 'read-only', '-c', 'windows.sandbox="unelevated"', '-c', 'web_search="disabled"',
  '-c', 'mcp_servers={}', '-c', 'project_doc_max_bytes=0', '-c', 'model_reasoning_effort="' + effort + '"',
  ...['shell_tool', 'apps', 'plugins', 'remote_plugin', 'multi_agent', 'multi_agent_v2', 'memories', 'goals']
    .flatMap(feature => ['--disable', feature])];
const cli = ['-a', 'never', 'exec', '--json', '--color', 'never', '-m', model, ...isolationFlags];

const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const array = items => ({ type: 'array', items });
const string = { type: 'string' };
const schema = object({ answers: array(object({
  id: string,
  claims: array(object({ statement: string, citations: array(string) })),
  firstDecision: { type: 'string', enum: ['adopt', 'hold'] },
  gaps: array(string),
})) });

function prepare(stateFile, target) {
  const state = load(stateFile);
  mkdirSync(target);
  const directory = realpathSync(target);
  for (const name of ['inputs', 'sessions', 'raw', 'review']) mkdirSync(join(directory, name));
  store(join(directory, 'answer.schema.json'), schema);
  const args = [replay, 'plan', seed];
  const oldPlan = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
  const groups = [...new Set(oldPlan.map(trial => trial.group))].sort();
  const inputs = [];
  const plan = [];
  for (const sample of ['warehouse', 'erpnext']) {
    const ids = questions[sample];
    for (const group of groups) {
      const prompt = ['根据给定材料逐题回答。每题将结论拆成简短的事实陈述，附实际支持它的文件行号，分别说明源码、上游断言和现场观察。'
        + ' 如果源码和断言足以完成该题的源码咨询，firstDecision 填 adopt，否则填 hold，并列出缺失信息。'
        + ' 已核实的源码结论与仍缺的运行证据可以同时写出。所有题合计尽量不超过 1500 个汉字。'];
      for (const id of ids) {
        const trial = oldPlan.find(trial => trial.question === id && trial.group === group);
        const packet = execFileSync(process.execPath, [replay, 'packet', stateFile, seed, trial.id], {
          encoding: 'utf8', timeout: 30_000,
        });
        assert.doesNotMatch(packet, /WRONG_KNOWLEDGE_REVISION|CLI_(?:EXIT|NON_JSON)|ETIMEDOUT/);
        prompt.push('题目 ' + id + '\n\n' + packet.trim());
      }
      const key = sample + '-' + group;
      const material = prompt.join('\n\n') + '\n';
      const sha256 = digest(material);
      writeFileSync(join(directory, 'inputs', key + '.txt'), material, { flag: 'wx' });
      inputs.push({ key, sha256, bytes: Buffer.byteLength(material) });
      for (const repeat of [1, 2, 3]) {
        const id = digest(JSON.stringify([seed, key, repeat])).slice(0, 16);
        plan.push({ id, key, sample, group, repeat, sha256 });
      }
    }
  }
  plan.sort((a, b) => a.id.localeCompare(b.id));
  const versions = {
    erpnextCommit: state.erpnextCommit, oldToolCommit: state.oldToolCommit, candidateCommit: state.candidateCommit,
    books: Object.fromEntries(Object.entries(state.revisions).map(([key, book]) => [key, book.digest])), originals: state.originals,
  };
  const manifest = { seed, cli, model, effort, timeoutMs, versions, inputs, plan };
  store(join(directory, 'manifest.json'), manifest);
  console.log(JSON.stringify({ directory, planSha256: digest(JSON.stringify(plan)), inputs, versions }, null, 2));
}

function prepareLatest(stateFile, target) {
  const state = load(stateFile);
  assert.equal(state.latest, true);
  assert.equal(state.candidate ?? state.checkout, latestCandidate);
  assert.equal(state.runtime_digest, latestRuntime, '运行时与已集成的构建候选不符');
  mkdirSync(target);
  const directory = realpathSync(target);
  for (const name of ['inputs', 'sessions', 'raw', 'review']) mkdirSync(join(directory, name));
  store(join(directory, 'answer.schema.json'), schema);
  const inputs = latestConditions.map(([sample, group, purpose]) => {
    const key = [sample, group, purpose].join('-');
    const packet = execFileSync(process.execPath, [adoption, 'packet', stateFile, sample, group, purpose], {
      encoding: 'utf8', timeout: 30_000,
    });
    const common = '只用给定材料回答原题，说明结论的适用范围。将首答拆成简短事实，每条附支持它的文件和行号。'
      + ' 在 answers 中提交一题，id 为 ' + sample + '，firstDecision 表示能否直接用于指定用途，可用填 adopt，需补查填 hold。'
      + ' 在 gaps 具体写明仍需核对的事项，正文尽量不超过 550 个汉字。';
    const material = common + '\n\n' + packet;
    writeFileSync(join(directory, 'inputs', key + '.txt'), material, { flag: 'wx' });
    return { key, sample, group, purpose, sha256: digest(material), bytes: Buffer.byteLength(material) };
  });
  const plan = inputs.flatMap(input => [1, 2, 3].map(repeat => ({
    ...input, repeat, id: digest(JSON.stringify([latestSeed, input.key, repeat])).slice(0, 16),
  }))).sort((a, b) => a.id.localeCompare(b.id));
  const versions = { checkout: state.candidate ?? state.checkout, runtime: state.runtime_digest, erpnextCommit: state.erpnextCommit,
    books: Object.fromEntries(Object.entries(state.revisions).map(([key, row]) => [key, row.digest])), originals: state.originals };
  const manifest = { seed: latestSeed, latest: true, cli, model, effort, timeoutMs, versions, inputs, plan,
    rubricSha256: rubricDigest(), schemaSha256: digest(readFileSync(join(directory, 'answer.schema.json'))) };
  store(join(directory, 'manifest.json'), manifest);
  console.log(JSON.stringify({ directory, planSha256: digest(JSON.stringify(plan)), rubricSha256: manifest.rubricSha256, inputs, versions }, null, 2));
}

function inspect(stdout, stderr, sample, exitCode, timedOut) {
  const events = stdout.split(/\r?\n/).filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const errors = events.filter(event => event.type === 'error' || event.type === 'turn.failed' || event.item?.type === 'error');
  const failureText = stderr + '\n' + JSON.stringify(errors);
  const stop = /\b(?:model_not_found|unsupported_model|insufficient_quota|usage_limit_reached|rate.limit(?:ed| exceeded)?|quota exceeded|out of credits|usage (?:limit|cap)|model .{0,80}(?:not supported|unavailable|does not exist)|\b429\b)/i.test(failureText);
  const completed = events.findLast(event => event.type === 'turn.completed');
  const thread = events.find(event => event.type === 'thread.started')?.thread_id;
  const lastMessage = events.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item?.text;
  const toolCalls = new Set(events.filter(event => /(?:command|mcp|web_search|collab|file_change)/.test(event.item?.type ?? ''))
    .map(event => event.item.id)).size;
  let answer;
  try {
    const parsed = JSON.parse(lastMessage);
    assert.deepEqual(parsed.answers.map(answer => answer.id), questions[sample]);
    answer = parsed;
  } catch {
    answer = null;
  }
  const outcome = timedOut ? 'timeout' : stop ? 'provider_limit'
    : exitCode !== 0 || !completed || !thread ? 'failed' : !answer ? 'invalid_answer' : toolCalls ? 'unexpected_tool' : 'completed';
  return { outcome, thread, usage: completed?.usage ?? null, toolCalls, answer, stop: stop || toolCalls !== 0,
    modelReceipt: stderr.match(/^model:\s*(\S+)/im)?.[1] ?? null,
    effortReceipt: stderr.match(/^reasoning effort:\s*(\S+)/im)?.[1] ?? null };
}

async function attempt(directory, exe, trial) {
  const material = readFileSync(join(directory, 'inputs', trial.key + '.txt'));
  assert.equal(digest(material), trial.sha256);
  const cwd = join(directory, 'sessions', trial.id);
  mkdirSync(cwd);
  const raw = join(directory, 'raw', trial.id);
  // 预约先落盘。即使进程启动失败或被中断，这个试次也已计入上限。
  store(raw + '.started.json', { id: trial.id, startedAt: new Date().toISOString() });
  const start = performance.now();
  const child = spawn(exe, [...cli, '-C', cwd, '--output-schema', join(directory, 'answer.schema.json'), '-'], {
    cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.on('error', error => { stderr += '\n' + error.message; });
  child.stdin.on('error', error => { stderr += '\n' + error.message; });
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdin.end(material);
  const exitCode = await closed;
  clearTimeout(timer);
  const elapsedMs = Math.round(performance.now() - start);
  writeFileSync(raw + '.events.jsonl', stdout, { flag: 'wx' });
  writeFileSync(raw + '.stderr.txt', stderr, { flag: 'wx' });
  const result = { id: trial.id, elapsedMs, exitCode, ...inspect(stdout, stderr, trial.sample, exitCode, timedOut) };
  const { answer, ...receipt } = result;
  store(raw + '.result.json', receipt);
  if (result.outcome === 'completed') {
    store(join(directory, 'review', digest('review/' + trial.id).slice(0, 16) + '.json'), answer);
  }
  console.log(JSON.stringify({ outcome: receipt.outcome, elapsedMs, stop: receipt.stop, usage: receipt.usage,
    ...(!['P03', 'W02'].includes(trial.sample) && receipt) }));
  return result.stop || result.outcome === 'failed';
}

async function run(target, exe, limit, latest = false) {
  const directory = realpathSync(target);
  const size = latest ? 12 : 24;
  assert.ok(Number.isSafeInteger(limit) && limit >= 1 && limit <= size);
  const manifest = load(join(directory, 'manifest.json'));
  assert.deepEqual(manifest.cli, cli);
  assert.equal(Boolean(manifest.latest), latest);
  assert.equal(manifest.plan.length, size);
  assert.equal(new Set(manifest.plan.map(trial => trial.id)).size, size);
  if (latest) {
    assert.equal(manifest.versions.checkout, latestCandidate);
    assert.equal(manifest.versions.runtime, latestRuntime);
    assert.equal(manifest.seed, latestSeed);
    assert.equal(manifest.rubricSha256, rubricDigest(), '裁定口径在冻结后发生变化');
    assert.equal(manifest.schemaSha256, digest(readFileSync(join(directory, 'answer.schema.json'))));
    const keys = latestConditions.map(row => row.join('-'));
    assert.deepEqual(new Set(manifest.plan.map(trial => trial.key)), new Set(keys));
    for (const key of keys) {
      const entries = manifest.plan.filter(trial => trial.key === key);
      assert.deepEqual(entries.map(trial => trial.repeat).sort(), [1, 2, 3]);
      for (const entry of entries) assert.equal(entry.id, digest(JSON.stringify([latestSeed, key, entry.repeat])).slice(0, 16));
    }
    assert.deepEqual(manifest.plan.map(trial => trial.id), manifest.plan.map(trial => trial.id).toSorted());
  } else {
    for (const sample of ['warehouse', 'erpnext']) assert.equal(manifest.plan.filter(trial => trial.sample === sample).length, 12);
  }
  const lock = join(directory, 'run.lock');
  store(lock, { pid: process.pid });
  try {
    const paths = readdirSync(join(directory, 'raw'));
    const started = paths.filter(name => name.endsWith('.started.json'));
    assert.ok(started.every(name => manifest.plan.some(trial => name === trial.id + '.started.json')));
    const results = paths.filter(name => name.endsWith('.result.json')).map(name => load(join(directory, 'raw', name)));
    assert.equal(started.length, results.length, '有已计入预算但未终结的试次，先核对实际进程');
    assert.ok(!results.some(row => row.stop || row.outcome === 'failed'), '已停止新增试次，先核对宿主或额度');
    let launched = 0;
    for (const trial of manifest.plan) {
      if (existsSync(join(directory, 'raw', trial.id + '.started.json'))) continue;
      if (launched === limit) break;
      launched++;
      if (await attempt(directory, exe, trial)) break;
    }
  } finally {
    rmSync(lock);
  }
}

const [mode, first, second, third] = process.argv.slice(2);
if (mode === 'prepare-latest') prepareLatest(first, second);
else if (mode === 'run-latest') await run(first, second, Number(third), true);
else if (mode === 'prepare') prepare(first, second);
else if (mode === 'run') await run(first, second, Number(third));
else throw new Error('用法：prepare|prepare-latest <本地基线状态> <新证据目录> | run|run-latest <证据目录> <Codex 可执行文件> <本次最多启动数>');
