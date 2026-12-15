import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [mode, directory, argument, ...extra] = process.argv.slice(2);
assert.ok(['prepare', 'replay', 'inspect'].includes(mode) && directory && argument && !extra.length,
  '用法：node scripts/validate-ow43-events.mjs <prepare|replay|inspect> <项目根> <候选包|宿主名称>');
const root = await realpath(resolve(directory));
const entry = join(root, 'node_modules/product-docs-workspace/dist/index.js');
const candidateSha = '722c7d0a139dbacb30abe645f3030bab7d6b63e0b4a004348bf83cc857ea6e9a';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const hosts = { codex: '.codex/hooks.json', claude: '.claude/settings.json' };
const events = ['SessionEnd', 'SessionStart', 'Stop'];
const hookDir = 'docs/product/provenance/hooks';
const nativeLog = hookDir + '/native-events.jsonl';
const baselineName = '.product-docs/ow43-acceptance.json';
const marker = join(root, 'ow43-candidate.json');

function execute(command, args, cwd, input) {
  const result = spawnSync(command, args, { cwd, input, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, '命令执行失败：' + result.stderr);
  return result.stdout;
}

function cli(project, args) {
  return JSON.parse(execute(process.execPath, [entry, ...args, '--json'], project));
}

async function maybeRead(path) {
  try { return await readFile(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function audit(project, host) {
  const bytes = await readFile(join(project, hosts[host]));
  const config = JSON.parse(bytes);
  assert.deepEqual(Object.keys(config.hooks).sort(), events);
  const handlers = {};
  const shellQuote = value => `'${value.replaceAll("'", "'\"'\"'")}'`;
  const psQuote = value => `'${value.replaceAll("'", "''")}'`;
  for (const event of events) {
    const groups = config.hooks[event];
    assert.equal(groups.length, 1);
    assert.deepEqual(Object.keys(groups[0]), ['hooks']);
    assert.equal(groups[0].hooks.length, 1);
    const handler = groups[0].hooks[0];
    const timeout = event === 'SessionEnd' ? 3 : 5;
    if (host === 'codex') {
      const prefix = 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ';
      assert.ok(handler.commandWindows.startsWith(prefix));
      const decoded = Buffer.from(handler.commandWindows.slice(prefix.length), 'base64').toString('utf16le');
      assert.equal(decoded, `& ${psQuote(process.execPath)} ${psQuote(entry)} hook --owner product-docs\nexit $LASTEXITCODE`);
      assert.deepEqual(handler, { type: 'command', command: `${shellQuote(process.execPath)} ${shellQuote(entry)} hook --owner product-docs`,
        commandWindows: prefix + Buffer.from(decoded, 'utf16le').toString('base64'), timeout });
    } else {
      assert.deepEqual(handler, { type: 'command', command: process.execPath,
        args: [entry, 'hook', '--owner', 'product-docs'], timeout, onFailure: 'continue' });
    }
    handlers[event] = handler;
  }
  return { configSha: sha(bytes), handlers };
}

async function prepare() {
  const archive = await realpath(resolve(argument));
  assert.equal(sha(await readFile(archive)), candidateSha);
  const lock = await json(join(root, 'package-lock.json'));
  const installed = lock.packages['node_modules/product-docs-workspace'];
  assert.equal(installed.integrity, 'sha512-' + createHash('sha512').update(await readFile(archive)).digest('base64'));
  const entrySha = sha(await readFile(entry));
  await writeFile(marker, JSON.stringify({ archive_sha256: candidateSha, entry_sha256: entrySha }) + '\n', { flag: 'wx' });
  for (const host of Object.keys(hosts)) {
    const project = join(root, host);
    await mkdir(project);
    execute('git', ['init', '--quiet'], project);
    await mkdir(join(project, 'app'));
    await writeFile(join(project, 'app/request.js'), 'export const requestPurpose = "合成验收用途";\n');
    const input = join(project, '.product-docs/inputs');
    await mkdir(input, { recursive: true });
    await writeFile(join(input, 'init.json'), JSON.stringify({ hosts: [host], sources: ['app'], hooks: false }));
    assert.deepEqual(cli(project, ['init', '--yes']).registered_platforms, [host]);
    const task = cli(project, ['run', 'create']);
    assert.deepEqual(cli(project, ['checkpoint', 'show']).pending_runs, [task.run_id]);
    const install = cli(project, ['hooks', 'install']);
    assert.deepEqual(install.hooks_review_required, [host]);
    assert.equal(install.native_verification, 'not_verified');
    const { configSha } = await audit(project, host);
    assert.equal(await maybeRead(join(project, nativeLog)), undefined);
    const checkpoint = await readFile(join(project, hookDir, 'checkpoint.json'));
    await writeFile(join(project, baselineName), JSON.stringify({
      pending_run: task.run_id, config_sha256: configSha, checkpoint_sha256: sha(checkpoint),
    }) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ platform: process.platform, host, config_sha256: configSha, pending: 1, native_events: 0,
      installation_native_verification: install.native_verification, review_requested: true, entry_sha256: entrySha }));
  }
}

async function readEvents(project) {
  const raw = await maybeRead(join(project, nativeLog));
  const rows = raw ? raw.toString().trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const counts = Object.fromEntries(events.map(event => [event, rows.filter(row => row.event === event).length]));
  return { rows, counts, sha256: raw ? sha(raw) : null };
}

async function checkPending(project, baseline) {
  assert.deepEqual(cli(project, ['checkpoint', 'show']).pending_runs, [baseline.pending_run]);
  assert.equal(sha(await readFile(join(project, hookDir, 'checkpoint.json'))), baseline.checkpoint_sha256);
}

async function replay(project, host, baseline) {
  const shadow = join(await mkdtemp(join(root, `replay-${host}-`)), 'project');
  await cp(project, shadow, { recursive: true, force: false, errorOnExist: true });
  assert.equal(await maybeRead(join(shadow, nativeLog)), undefined);
  const { handlers } = await audit(shadow, host);
  const sequence = [['SessionStart', 'replay-first'], ['Stop', 'replay-first', true],
    ['Stop', 'replay-first'], ['SessionEnd', 'replay-first'], ['SessionStart', 'replay-restart'], ['SessionEnd', 'replay-restart']];
  for (const [event, id, reentrant] of sequence) {
    const handler = handlers[event];
    const input = JSON.stringify({ hook_event_name: event, cwd: shadow, session_id: id, stop_hook_active: reentrant });
    const output = host === 'claude' ? execute(handler.command, handler.args, shadow, input)
      : process.platform === 'win32' ? execute('powershell.exe', handler.commandWindows.split(' ').slice(1), shadow, input)
      : execute('/bin/sh', ['-c', handler.command], shadow, input);
    if (event === 'SessionEnd') assert.equal(output, '');
    else if (event === 'SessionStart') assert.match(JSON.parse(output).hookSpecificOutput.additionalContext, /仍有 1 项/);
    else assert.equal(JSON.parse(output).continue, true);
  }
  const trace = await readEvents(shadow);
  assert.deepEqual(trace.rows.map(({ event, session_id }) => [event, session_id]), sequence.map(([event, id]) => [event, id]));
  assert.deepEqual(trace.rows.map(row => row.status), ['completed', 'ignored', 'completed', 'completed', 'completed', 'completed']);
  await checkPending(shadow, baseline);
  assert.equal(await maybeRead(join(project, nativeLog)), undefined);
  console.log(JSON.stringify({ platform: process.platform, host, mode: 'replay', counts: trace.counts, replay_log_sha256: trace.sha256,
    same_pending_after_restart: true, reentered_stop_ignored: true, native_events_created: 0, model_turns: 0 }));
}

if (mode === 'prepare') await prepare();
else {
  const candidate = await json(marker);
  assert.equal(candidate.archive_sha256, candidateSha);
  await access(entry);
  assert.equal(sha(await readFile(entry)), candidate.entry_sha256);
  const host = argument;
  assert.ok(Object.hasOwn(hosts, host), '宿主名称须为 codex 或 claude');
  const project = join(root, host);
  const baseline = await json(join(project, baselineName));
  const { configSha } = await audit(project, host);
  assert.equal(configSha, baseline.config_sha256);
  if (mode === 'replay') await replay(project, host, baseline);
  else {
    const trace = await readEvents(project);
    await checkPending(project, baseline);
    console.log(JSON.stringify({ platform: process.platform, host, mode: 'inspect', counts: trace.counts,
      native_log_sha256: trace.sha256, config_sha256: configSha, pending: 1, pending_unchanged: true,
      event_order: trace.rows.map(row => row.event), startup_sessions: new Set(trace.rows.filter(row => row.event === 'SessionStart').map(row => row.session_id)).size }));
  }
}
