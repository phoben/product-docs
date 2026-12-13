import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const execute = promisify(execFile);
const entry = process.env.OW28_ENTRY ? resolve(process.env.OW28_ENTRY) : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const rule = warehouse.records[2].id;

async function cli(root: string, ...args: string[]) {
  const { stdout } = await execute(process.execPath, [entry, ...args, '--json'], { cwd: root, timeout: 15000 })
    .catch(error => { if (error.code === 1 && error.stdout) return error; throw error; });
  return JSON.parse(stdout);
}

async function start(root: string, preload?: string) {
  const child = spawn(process.execPath, [...(preload ? ['--import', pathToFileURL(preload).href] : []), entry, 'watch', '--json'],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(child, 'close');
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  try {
    const line = await lines.next();
    assert.equal(line.done, false, errors);
    return { ready: JSON.parse(line.value!), async stop() { if (child.exitCode === null) child.stdin.end(); await exit; reader.close(); } };
  } catch (error) { child.kill(); await exit; throw error; }
}

async function knowledge(root: string) {
  await mkdir(join(root, '.product-docs/inputs'), { recursive: true });
  await writeFile(join(root, 'agreement.md'), await readFile(new URL('../fixtures/ow-03/agreement.md', import.meta.url)));
  await writeFile(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(warehouse));
  assert.equal((await cli(root, 'knowledge', 'save')).status, 'completed');
}

async function project(run: (root: string, sandbox: string) => Promise<void>) {
  const sandbox = await mkdtemp(join(tmpdir(), '补查 来源-'));
  const root = join(sandbox, '项目');
  try {
    await mkdir(root);
    await knowledge(root);
    await run(root, sandbox);
  } finally { await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

async function poll<T>(read: () => Promise<T>, check: (value: T) => boolean) {
  const until = performance.now() + 10000;
  for (;;) {
    const result = await read();
    if (check(result)) return result;
    if (performance.now() > until) assert.fail(JSON.stringify(result));
    await delay(25);
  }
}

async function git(root: string, ...args: string[]) {
  return (await execute('git', ['-C', root, ...args], { timeout: 10000 })).stdout.trim();
}

async function preload(root: string, code: string) {
  const path = join(root, '.product-docs/fault.mjs');
  await writeFile(path, code);
  return path;
}

test('停掉监听以后增加和批量删除未引用文件，首次定位会补查并保留待办', { timeout: 25000 }, async () => {
  await project(async root => {
    await mkdir(join(root, 'policy'));
    await writeFile(join(root, 'policy/one.md'), '第一条例外');
    await writeFile(join(root, 'policy/two.md'), '第二条例外');
    const watcher = await start(root);
    await watcher.stop();
    await rm(join(root, 'policy'), { recursive: true });
    await writeFile(join(root, 'substitute.md'), '替代规则');

    const result = await cli(root, 'locate', rule);
    assert.equal(result.source_check.status, 'review_required');
    assert.ok(result.source_check.sequence > watcher.ready.sequence);
    const status = await cli(root, 'watch', 'status');
    assert.deepEqual(status.last_batch.changes.map(({ path, state }: { path: string; state: string }) => [path, state]),
      [['policy/one.md', 'removed'], ['policy/two.md', 'removed'], ['substitute.md', 'present']]);
    const again = await cli(root, 'locate', rule);
    assert.equal(again.source_check.sequence, result.source_check.sequence);
    assert.equal(again.source_check.status, 'review_required');
  });
});

test('首次定位可以建立普通目录的检查点，下一次定位发现离线新增', { timeout: 20000 }, async () => {
  await project(async root => {
    const first = await cli(root, 'locate', rule);
    assert.equal(first.source_check.compensation, 'complete');
    await writeFile(join(root, 'exception.md'), '没有触发监听的例外规则');
    const result = await cli(root, 'locate', rule);
    assert.equal(result.source_check.status, 'review_required');
    assert.ok(result.source_check.sequence > first.source_check.sequence);
  });
});

test('重连先订阅，扫描期间保存时首次定位报告未知，且自动补扫漏通知', { timeout: 25000 }, async () => {
  await project(async root => {
    const baseline = await start(root);
    await baseline.stop();
    const guard = await preload(root, `
      import fs from 'node:fs';
      import fsp from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { resolve } from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      const { watch } = fs, { readdir } = fsp;
      const root = await fsp.realpath(process.cwd());
      let subscribed = false, paused = false;
      fs.watch = (path, options, listener) => {
        const subscription = watch(path, options, (kind, file) => {
          if (!fs.existsSync('.product-docs/drop-events')) listener(kind, file);
        });
        subscribed = true;
        return subscription;
      };
      fsp.readdir = async (path, ...args) => {
        if (!paused && resolve(path) === root) {
          if (!subscribed) throw new Error('扫描先于订阅');
          paused = true;
          await fsp.writeFile('.product-docs/scan-paused', '等待再次保存');
          while (!(await fsp.stat('.product-docs/continue').catch(() => undefined))) await delay(20);
        }
        return readdir(path, ...args);
      };
      syncBuiltinESMExports();
    `);
    const reconnecting = start(root, guard);
    try {
      await poll(() => readFile(join(root, '.product-docs/scan-paused'), 'utf8').catch(() => ''), Boolean);
      const during = await cli(root, 'locate', rule);
      assert.equal(during.source_check.status, 'unknown');
      await writeFile(join(root, 'during.md'), '重连扫描期间的保存');
      await poll(() => cli(root, 'watch', 'status'), status => status.sequence > baseline.ready.sequence);
      await writeFile(join(root, '.product-docs/continue'), '继续');
      const listener = await reconnecting;
      assert.equal(listener.ready.compensation, 'complete');
      assert.equal(listener.ready.last_batch.changes[0].path, 'during.md');
      await delay(listener.ready.quiet_ms + 100);
      await writeFile(join(root, '.product-docs/drop-events'), '丢弃后续通知');
      await writeFile(join(root, 'missed.md'), '模拟被丢掉的通知');
      assert.equal((await cli(root, 'watch', 'status')).sequence, listener.ready.sequence);
      const caught = await poll(() => cli(root, 'watch', 'status'), status => status.sequence > listener.ready.sequence);
      assert.equal(caught.last_batch.changes[0].path, 'missed.md');
      assert.equal((await cli(root, 'locate', rule)).source_check.status, 'review_required');
    } finally {
      await writeFile(join(root, '.product-docs/continue'), '继续');
      await reconnecting.then(listener => listener.stop());
    }
  });
});

test('实际 Git 拉取与忽略策略补查多来源，两个工作树的任务和通知互不影响', { timeout: 35000 }, async () => {
  await project(async (root, sandbox) => {
    const peer = join(sandbox, '另一个工作树'), remote = join(sandbox, '上游'), external = join(sandbox, '业务资料');
    await mkdir(external);
    await writeFile(join(external, 'receipt.md'), '入库收据');
    await git(root, 'init', '-b', 'main');
    await writeFile(join(root, '.gitignore'), '.product-docs/\n/exception.md\n');
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'docs/product',
      sources: [{ path: '.' }, { path: '../业务资料' }] }));
    await git(root, 'add', '.gitignore', 'agreement.md', 'product-docs.config.json');
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', '初始规则');
    await git(root, 'worktree', 'add', '-b', 'peer', peer);
    await knowledge(peer);
    await git(root, 'clone', '.', remote);
    await writeFile(join(root, 'exception.md'), '未跟踪的例外规则');
    const first = await start(root);
    await first.stop();
    const sibling = await start(peer);
    try {
      const draft = await cli(root, 'context', rule, '--task-id', 'branch-draft');
      const other = await cli(peer, 'context', rule, '--task-id', 'branch-draft');
      assert.notEqual(other.project.worktree_id, draft.project.worktree_id);
      assert.equal(other.checkpoint, 0);

      await git(root, 'switch', '-c', 'switch-same-commit');
      const frozen = await cli(root, 'context', '--task-id', 'branch-draft');
      assert.equal(frozen.status, 'blocked');
      assert.ok(frozen.pending.some((item: { code: string }) => item.code === 'TASK_INPUT_CHANGED'));

      await writeFile(join(remote, '.gitignore'), '.product-docs/\n');
      await writeFile(join(remote, 'added.md'), '上游新规则');
      await git(remote, 'add', '.gitignore', 'added.md');
      await git(remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', '开放例外范围');
      const head = await git(remote, 'rev-parse', 'HEAD');
      await git(root, 'pull', '--ff-only', remote, 'main');
      const found = await cli(root, 'locate', rule);
      assert.equal(found.source_check.status, 'review_required');
      const status = await cli(root, 'watch', 'status');
      assert.equal(status.sources.length, 2);
      assert.ok(status.sources.some((source: { kind: string; commit: string; branch: string }) =>
        source.kind === 'git' && source.commit === head && source.branch === 'refs/heads/switch-same-commit'));
      assert.ok(status.sources.some((source: { kind: string; files: number }) => source.kind === 'directory' && source.files === 1));
      assert.deepEqual(status.last_batch.changes.map(({ path }: { path: string }) => path).sort(),
        ['.', '.gitignore', 'added.md', 'exception.md']);
      const unchanged = await cli(peer, 'locate', rule);
      assert.equal(unchanged.source_check.status, 'checked');
      assert.equal(unchanged.source_check.sequence, sibling.ready.sequence);
      assert.equal((await cli(peer, 'context', '--task-id', 'branch-draft')).status, other.status);

      // 已登记外部来源的真实保存只在各自工作树的来源检查里核对。
      await writeFile(join(external, 'receipt.md'), '新版本的入库收据');
      const externalChange = await cli(root, 'locate', rule);
      assert.ok(externalChange.source_check.sequence > found.source_check.sequence);
      assert.equal((await cli(root, 'watch', 'status')).last_batch.changes[0].path, 'receipt.md');
    } finally { await sibling.stop(); }
  });
});

test('监听资源耗尽但扫描也受阻时有限退避，恢复清单与独立读取一致', { timeout: 25000 }, async () => {
  await project(async root => {
    const first = await start(root);
    await first.stop();
    await writeFile(join(root, 'new.md'), '恢复时应可见');
    const guard = await preload(root, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      fs.watch = () => { throw Object.assign(new Error('监听句柄耗尽'), { code: 'ENOSPC' }); };
      syncBuiltinESMExports();
    `);
    const began = performance.now();
    const failing = await start(root, guard);
    await failing.stop();
    assert.equal(failing.ready.status, 'degraded');
    assert.equal(failing.ready.code, 'WATCH_OBSERVER_FAILED');
    assert.equal(failing.ready.attempts, 3);
    assert.ok(performance.now() - began >= 350);
    assert.equal(failing.ready.reconciled_sequence, first.ready.reconciled_sequence);

    // 配置保留，但来源路径暂不可用；查询不能把旧清单当成已恢复。
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: 'docs/product',
      sources: [{ path: 'missing' }] }));
    const unavailable = await cli(root, 'locate', rule);
    assert.equal(unavailable.source_check.status, 'degraded');
    assert.equal(unavailable.source_check.reconciled_sequence, first.ready.reconciled_sequence);
    await rm(join(root, 'product-docs.config.json'));

    const recovered = await start(root);
    try {
      assert.equal(recovered.ready.compensation, 'complete');
      assert.ok(recovered.ready.reconciled_sequence > failing.ready.reconciled_sequence);
      const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
      const files = await Promise.all(['agreement.md', 'new.md'].map(async path => ({ path, hash: hash(await readFile(join(root, path))) })));
      assert.equal(recovered.ready.sources[0].manifest_sha256, hash(JSON.stringify(files)));
      assert.equal((await cli(root, 'locate', rule)).source_check.status, 'review_required');
    } finally { await recovered.stop(); }
  });
});
