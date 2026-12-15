import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const entry = process.env.OW20_ENTRY ? resolve(process.env.OW20_ENTRY)
  : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const agreement = readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url));
const ruleId = warehouse.records[2].id;
const execute = promisify(execFile);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function project(t: TestContext, withKnowledge = true) {
  const root = mkdtempSync(join(tmpdir(), '可恢复 任务-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  writeFileSync(join(root, 'agreement.md'), agreement);
  writeFileSync(join(root, '.product-docs', 'local-only.mjs'), `
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    import childProcess from 'node:child_process';
    import { existsSync } from 'node:fs';
    import { mock } from 'node:test';
    const expired = existsSync('.product-docs/expired');
    mock.timers.enable({ apis: ['Date'], now: new Date(expired ? '2027-01-02T00:00:00Z' : '2026-12-12T11:30:00Z') });
    if (existsSync('.product-docs/git-blocked')) {
      const execFile = childProcess.execFile;
      childProcess.execFile = (file, args, options, callback) => {
        if (file === 'git') return queueMicrotask(() => callback(Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })));
        return execFile(file, args, options, callback);
      };
      syncBuiltinESMExports();
    }
    registerHooks({ resolve(name, context, next) {
      if (['playwright', 'pptxgenjs', 'pdfjs-dist'].includes(name.split('/')[0])) throw new Error('此环境未安装 ' + name);
      return next(name, context);
    } });
  `);
  if (withKnowledge) {
    input(root, 'knowledge', warehouse);
    cli(root, 'knowledge', 'save');
  }
  return root;
}

function input(root: string, name: string, data: unknown) {
  writeFileSync(join(root, '.product-docs', 'inputs', name + '.json'), JSON.stringify(data), 'utf8');
}

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, command(root, ...args), { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.ok(result.stdout, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(result.status, body.status === 'blocked' ? 1 : 0, result.stderr);
  return body;
}

function command(root: string, ...args: string[]) {
  return ['--import', pathToFileURL(join(root, '.product-docs', 'local-only.mjs')).href, entry, ...args, '--json'];
}

test('一个上下文返回任务身份、依据和下一步，并复用摘要及固定结果，不写知识', t => {
  const root = project(t);
  const before = readdirSync(join(root, '.product-docs'), { recursive: true });
  const accepted = cli(root, 'knowledge', 'read', ruleId);
  input(root, 'task-read-a', { summary: '继续调查普通仓上限' });
  const first = cli(root, 'context', ruleId, '--task-id', 'read-a');
  assert.equal(first.status, 'completed');
  assert.equal(first.task_id, 'read-a');
  assert.equal(first.scope.goal, ruleId);
  assert.equal(first.scope.mode, 'read');
  assert.equal(first.user_summary, '继续调查普通仓上限');
  assert.equal(first.inputs.knowledge.revision, 1);
  assert.equal(first.evidence[0].record.id, ruleId);
  assert.equal(first.evidence[0].basis[0].path, 'agreement.md');
  assert.deepEqual(first.pending, []);
  assert.equal(first.next, null);
  rmSync(join(root, '.product-docs', 'inputs', 'task-read-a.json'));
  assert.deepEqual(cli(root, 'context', '--task-id', 'read-a'), first);
  assert.deepEqual(readdirSync(join(root, '.product-docs'), { recursive: true })
    .filter(path => !/^(tasks|source-watch|cache)([/\\]|$)/.test(String(path))), before);
  assert.deepEqual(cli(root, 'knowledge', 'read', ruleId), accepted);
});

test('Git 子进程受限时首查仍返回对账和时效信息，写任务与收尾保留固定版本要求', t => {
  const root = project(t);
  const git = (...args: string[]) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  git('init', '-q');
  git('add', 'agreement.md');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  input(root, 'task-write', { mode: 'change', paths: ['agreement.md'] });
  assert.match(cli(root, 'context', ruleId, '--task-id', 'write').project.git_head, /^[a-f0-9]{40,64}$/);
  input(root, 'task-write.blocked', { checkpoint: 0, status: 'needs_agent', summary: '收货仍需复核' });
  const before = readdirSync(join(root, '.product-docs/tasks'), { recursive: true });
  writeFileSync(join(root, '.product-docs/git-blocked'), '');

  const available = cli(root, 'context', ruleId);
  assert.equal(available.status, 'needs_agent');
  assert.equal(available.task_id, null);
  assert.equal(available.checkpoint, null);
  assert.equal(available.project.git_head_status, 'unavailable');
  assert.equal(available.evidence[0].basis[0].path, 'agreement.md');
  assert.equal(available.evidence[0].freshness, 'effective');
  assert.ok(available.pending.some((item: { code: string }) => item.code === 'TASK_GIT_HEAD_UNAVAILABLE'));

  writeFileSync(join(root, 'agreement.md'), agreement + '\n业务约定变更\n');
  writeFileSync(join(root, '.product-docs/expired'), '');
  const stale = cli(root, 'context', ruleId);
  assert.equal(stale.evidence[0].freshness, 'expired');
  assert.ok(stale.source_review.some((item: { code: string }) => item.code === 'EVIDENCE_CHANGED'));
  assert.ok(stale.pending.some((item: { code: string }) => item.code === 'RECONCILE_REQUIRED'));
  input(root, 'task-write-new', { mode: 'change', paths: ['agreement.md'] });
  assert.equal(cli(root, 'context', ruleId, '--task-id', 'write-new').code, 'TASK_GIT_HEAD_UNAVAILABLE');
  assert.equal(cli(root, 'finish', 'write', '--attempt', 'blocked').code, 'TASK_GIT_HEAD_UNAVAILABLE');
  assert.deepEqual(readdirSync(join(root, '.product-docs/tasks'), { recursive: true }), before);
});

test('两会话各自固定输入，收尾核对显式结果，重跑原提交只读回原收据', async t => {
  const root = project(t);
  for (const id of ['session-a', 'session-b']) {
    input(root, 'task-' + id, { mode: 'change', paths: [id + '.md'] });
    writeFileSync(join(root, id + '.md'), id + ' 初始');
  }
  const contexts = await Promise.all(['session-a', 'session-b'].map(async id => {
    const run = await execute(process.execPath, command(root, 'context', ruleId, '--task-id', id), { cwd: root });
    return JSON.parse(run.stdout);
  }));
  assert.deepEqual(contexts.map(result => result.inputs.files), [
    { 'session-a.md': sha('session-a 初始') }, { 'session-b.md': sha('session-b 初始') },
  ]);
  for (const id of ['session-a', 'session-b']) writeFileSync(join(root, id + '.md'), id + ' 已校验');
  const request = {
    checkpoint: 0, status: 'completed', summary: 'A 已校验',
    files: { 'session-a.md': sha('session-a 已校验') },
    checks: [{ path: 'session-a.md', expected: 'A 结果可读', actual: 'A 结果可读' }],
  };
  input(root, 'task-session-a.first', request);
  const finish = () => execute(process.execPath,
    command(root, 'finish', 'session-a', '--attempt', 'first'), { cwd: root });
  const [first, second] = await Promise.allSettled([finish(), finish()]);
  if (first.status === 'rejected' || second.status === 'rejected') {
    const diagnostics = [first, second].map(outcome => {
      if (outcome.status === 'fulfilled') return { code: 0, ...outcome.value };
      const { code, signal, message, stdout, stderr } = outcome.reason;
      return { code, signal, message, stdout, stderr };
    });
    assert.fail(`并发收尾的两份子进程结果\n${JSON.stringify(diagnostics, null, 2)}`);
  }
  const result = JSON.parse(first.value.stdout);
  const duplicate = JSON.parse(second.value.stdout);
  assert.equal(result.status, 'completed');
  assert.equal(result.checkpoint, 1);
  assert.deepEqual(result, duplicate);
  assert.deepEqual(result.changes, [{ path: 'session-a.md', before: sha('session-a 初始'), after: sha('session-a 已校验') }]);
  assert.ok(!JSON.stringify(result).includes('session-b'));
  assert.equal(cli(root, 'prepare', '--task-id', 'session-b').checkpoint, 0);
  rmSync(join(root, '.product-docs', 'inputs', 'task-session-a.first.json'));
  assert.deepEqual(JSON.parse((await finish()).stdout), result);
  assert.deepEqual(cli(root, 'context', '--task-id', 'session-a'), result);
  input(root, 'task-session-a.first', { ...request, summary: '不同的提交' });
  assert.equal(cli(root, 'finish', 'session-a', '--attempt', 'first').code, 'TASK_ATTEMPT_CONFLICT');
});

test('缺口交给宿主，只有核验结果齐全才完成，同一任务可从待决和受阻检查点继续', t => {
  const root = project(t, false);
  input(root, 'task-gap', { mode: 'change', paths: ['review.md'] });
  const context = cli(root, 'context', '未建模的退货审批规则', '--task-id', 'gap');
  assert.equal(context.status, 'needs_agent');
  assert.equal(context.pending[0].code, 'EVIDENCE_REQUIRED');
  assert.deepEqual(context.evidence, []);
  assert.equal(context.next.action, 'locate');
  const submit = (name: string, result: unknown) => {
    input(root, 'task-gap.' + name, result);
    return cli(root, 'finish', 'gap', '--attempt', name);
  };
  const decision = submit('decision', { checkpoint: 0, status: 'needs_user', summary: '审核按仓库还是按采购归属？' });
  assert.equal(decision.status, 'needs_user');
  assert.equal(decision.next.action, 'decision');
  const blocked = submit('offline', { checkpoint: 1, status: 'blocked', summary: '原始审批表离线' });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.checkpoint, 2);
  const incomplete = submit('missing-proof', { checkpoint: 2, status: 'completed', summary: '已找到审批表' });
  assert.equal(incomplete.status, 'needs_agent');
  assert.ok(incomplete.pending.some((item: { code: string }) => item.code === 'TASK_VERIFICATION_REQUIRED'));
  const verification = '原始审批表第 3 行：采购复核\n';
  writeFileSync(join(root, 'review.md'), verification);
  const complete = submit('checked', { checkpoint: 3, status: 'completed', summary: '原始审批表已核对',
    files: { 'review.md': sha(verification) },
    checks: [{ path: 'review.md', expected: '采购复核', actual: '采购复核' }] });
  assert.equal(complete.status, 'completed');
  assert.equal(complete.checkpoint, 4);
  assert.deepEqual(complete.pending, []);
  assert.equal(cli(root, 'finish', 'gap', '--attempt', 'decision').status, 'needs_user');
  assert.equal(cli(root, 'prepare', '--task-id', 'gap').status, 'completed');
});

test('准备检测中断的安装事务，修复后同一任务恢复；旧依据续查保留复核待办', t => {
  const root = project(t);
  const journal = join(root, '.product-docs', 'install-journal.json');
  writeFileSync(journal, '{}');
  const preparation = cli(root, 'prepare');
  assert.equal(preparation.status, 'blocked');
  assert.equal(preparation.next.action, 'recover');
  assert.equal(cli(root, 'context', ruleId, '--task-id', 'recover').status, 'blocked');
  rmSync(journal);
  assert.equal(cli(root, 'prepare', '--task-id', 'recover').status, 'completed');
  writeFileSync(join(root, 'agreement.md'), '上限改成 8%，审批中\n');
  const old = cli(root, 'context', '--task-id', 'recover');
  assert.equal(old.status, 'needs_agent');
  assert.equal(old.pending[0].code, 'TASK_UNATTRIBUTED_CHANGES');
  const current = cli(root, 'context', ruleId, '--task-id', 'reconciled');
  assert.equal(current.status, 'needs_agent');
  assert.equal(current.source_review[0].path, 'agreement.md');
  assert.ok(current.pending.some((item: { code: string }) => item.code === 'RECONCILE_REQUIRED'));
});

test('中断安装的原备份可核对时，原任务恢复后继续返回有效依据', async t => {
  const root = project(t);
  const task = cli(root, 'context', ruleId, '--task-id', 'interrupted-install');
  const rules = '项目原有规则\n';
  const journal = join(root, '.product-docs', 'install-journal.json');
  const agents = join(root, 'AGENTS.md');
  writeFileSync(agents, rules);
  const preload = join(root, '.product-docs', 'stop-after-rules.mjs');
  writeFileSync(preload, `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    const fs = createRequire(import.meta.url)('node:fs/promises');
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (!to.endsWith('AGENTS.md')) return;
      process.stdout.write('rules-written\\n');
      await new Promise(() => setInterval(() => {}, 1000));
    };
    syncBuiltinESMExports();
  `);
  input(root, 'init', { hosts: ['codex'] });
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, entry, 'init', '--yes', '--json'],
    { cwd: root, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  let killed = false;
  let output = '', errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    if (output.includes('rules-written')) killed = child.kill('SIGKILL');
  });
  await once(child, 'close');
  assert.equal(killed, true, output + errors);
  const interrupted = readFileSync(journal, 'utf8');
  assert.equal(JSON.parse(interrupted).status, 'prepared');
  const resumed = cli(root, 'context', '--task-id', task.task_id);
  assert.equal(resumed.status, 'completed');
  assert.deepEqual(resumed.evidence, task.evidence);
  assert.equal(resumed.checkpoint, task.checkpoint);
  assert.deepEqual(resumed.installation_recovery, { attempts: 1, reason: 'interrupted_installation', status: 'recovered' });
  assert.equal(readFileSync(agents, 'utf8'), rules);
  assert.throws(() => readFileSync(journal), { code: 'ENOENT' });

  writeFileSync(journal, interrupted);
  writeFileSync(agents, '人工补充与两份记录不同');
  writeFileSync(join(root, '.product-docs/install-manifest.json'), '人工保留的未知安装状态');
  const blocked = cli(root, 'context', '--task-id', task.task_id);
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.evidence, task.evidence);
  assert.equal(blocked.checkpoint, task.checkpoint);
  assert.deepEqual(blocked.installation_recovery, { attempts: 1, reason: 'interrupted_installation', status: 'deferred' });
  assert.equal(readFileSync(agents, 'utf8'), '人工补充与两份记录不同');
  assert.ok(readFileSync(journal).length);
});

test('共享文件被另一会话覆盖时保留待办，曾固定的输入与知识版本保持可核对', t => {
  const root = project(t);
  input(root, 'task-overlap', { mode: 'change', paths: ['shared.md'] });
  writeFileSync(join(root, 'shared.md'), '共同基线');
  const original = cli(root, 'context', ruleId, '--task-id', 'overlap');
  input(root, 'task-overlap', { mode: 'change', paths: ['other.md'] });
  assert.equal(cli(root, 'context', ruleId, '--task-id', 'overlap').code, 'TASK_ID_CONFLICT');
  writeFileSync(join(root, 'shared.md'), '另一会话的文件版本');
  input(root, 'task-overlap.first', { checkpoint: 0, status: 'completed', summary: '准备提交自己的版本',
    files: { 'shared.md': sha('自己的版本') },
    checks: [{ path: 'shared.md', expected: '文件核验通过', actual: '文件核验通过' }] });
  const receipt = cli(root, 'finish', 'overlap', '--attempt', 'first');
  assert.equal(receipt.status, 'needs_agent');
  assert.deepEqual(receipt.separate_pending, ['shared.md']);
  assert.deepEqual(receipt.changes, []);
  assert.deepEqual(receipt.inputs, original.inputs);
  assert.equal(readFileSync(join(root, 'shared.md'), 'utf8'), '另一会话的文件版本');

  const before = cli(root, 'context', ruleId, '--task-id', 'before-new-knowledge');
  input(root, 'knowledge', { ...warehouse, base_digest: before.inputs.knowledge.digest, records: warehouse.records.map(record =>
    record.id === ruleId ? { ...record, name: '更新后规则名', revision: 2 } : record) });
  const publish = cli(root, 'knowledge', 'save');
  assert.equal(publish.revision, 2, JSON.stringify(publish));
  const after = cli(root, 'context', '--task-id', 'before-new-knowledge');
  assert.equal(after.status, 'blocked');
  assert.equal(after.pending[0].code, 'TASK_INPUT_CHANGED');
  assert.deepEqual(after.inputs.knowledge, before.inputs.knowledge);
  assert.deepEqual(after.evidence, before.evidence);
});

test('竞争同一个检查点时只接受一笔提交，并能从中断写入残留接续', async t => {
  const root = project(t, false);
  input(root, 'task-race', { mode: 'change' });
  cli(root, 'context', '确认退货范围', '--task-id', 'race');
  const journal = join(root, '.product-docs', 'tasks', 'race', 'checkpoints');
  mkdirSync(journal);
  writeFileSync(join(journal, '000000000001.json.interrupted.tmp'), '{');
  for (const id of ['one', 'two']) {
    input(root, 'task-race.' + id, { checkpoint: 0, status: 'needs_user', summary: id + '：等待确认退货范围' });
  }
  const replies = await Promise.all(['one', 'two'].map(async id => {
    try {
      const result = await execute(process.execPath, command(root, 'finish', 'race', '--attempt', id), { cwd: root });
      return JSON.parse(result.stdout);
    } catch (error) {
      return JSON.parse((error as { stdout: string }).stdout);
    }
  }));
  assert.deepEqual(replies.map(result => result.status).sort(), ['blocked', 'needs_user']);
  assert.equal(replies.find(result => result.status === 'blocked').code, 'TASK_CHECKPOINT_CONFLICT');
  assert.equal(cli(root, 'prepare', '--task-id', 'race').checkpoint, 1);
  assert.deepEqual(readdirSync(journal).filter(name => name.endsWith('.json')), ['000000000001.json']);
});
