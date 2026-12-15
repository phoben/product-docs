import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const execute = promisify(execFile);
const entry = process.env.OW27_ENTRY ? resolve(process.env.OW27_ENTRY)
  : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const extension = entry.endsWith('.js') ? 'js' : 'ts';
const { queryLocalKnowledge } = await import(new URL('./core/query/index.' + extension, pathToFileURL(entry)).href);
const { readSourceWatch } = await import(new URL('./core/sync/journal.' + extension, pathToFileURL(entry)).href);
const agreement = await readFile(new URL('../fixtures/ow-03/agreement.md', import.meta.url));
const rule = warehouse.records[2].id;

async function cli(root: string, ...args: string[]) {
  const { stdout } = await execute(process.execPath, [entry, ...args, '--json'], { cwd: root, timeout: 10000 });
  return JSON.parse(stdout);
}

async function project(action: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), '来源 监听-'));
  try {
    await mkdir(join(root, '.product-docs/inputs'), { recursive: true });
    await writeFile(join(root, 'agreement.md'), agreement);
    await writeFile(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(warehouse));
    const saved = await cli(root, 'knowledge', 'save');
    assert.equal(saved.status, 'completed');
    await action(root);
  } finally { await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }); }
}

async function start(root: string, preload?: string) {
  const child = spawn(process.execPath, [...(preload ? ['--import', preload] : []), entry, 'watch', '--json'],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  const stopped = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const line = await lines.next();
  if (line.done) {
    await stopped;
    assert.fail(errors);
  }
  return {
    ready: JSON.parse(line.value), pid: child.pid,
    exit: stopped,
    next: async () => {
      const line = await lines.next();
      assert.equal(line.done, false, errors);
      return JSON.parse(line.value!);
    },
    async stop() { child.stdin.end(); await stopped; },
    async kill() { child.kill(); await stopped; },
  };
}

async function poll<T>(read: () => Promise<T>, check: (value: T) => boolean, timeout = 7000) {
  const until = performance.now() + timeout;
  for (;;) {
    const value = await read();
    if (check(value)) return value;
    if (performance.now() > until) assert.fail(JSON.stringify(value));
    await delay(15);
  }
}

test('A03：真实保存后在批处理前返回待复核；新增、重复保存、删除、改名、原子替换均有记录', { timeout: 25000 }, async t => {
  await project(async root => {
    const writer = await start(root);
    try {
      assert.equal(writer.ready.status, 'listening');
      const status = () => cli(root, 'watch', 'status');
      let mark = await status();
      const savedAt = Date.now();
      const started = performance.now();
      await writeFile(join(root, 'agreement.md'), '上限 8%\n');
      const recorded = await poll(() => readSourceWatch(root), value => value.sequence > mark.sequence);
      const result = await queryLocalKnowledge(root, { text: rule, locate: true });
      assert.equal(result.reconciliation.status, 'review_required');
      assert.equal(result.reconciliation.changes[0].code, 'EVIDENCE_CHANGED');
      assert.ok(Number.isFinite(Date.parse(result.source_check.checked_at)));
      assert.equal(result.source_check.merged_sequence, mark.merged_sequence);
      assert.ok(result.source_check.sequence > mark.sequence);
      t.diagnostic('保存至最后一条通知登记 ' + (Date.parse(recorded.last_event_at) - savedAt)
        + ' 毫秒，查询返回 ' + Math.round(performance.now() - started) + ' 毫秒，已记录 ' + recorded.sequence + ' 个原始事件');

      const actions = [
        ['新增', async () => { await writeFile(join(root, 'exception.md'), '新的供应商例外'); }],
        ['同内容再次保存', async () => { await writeFile(join(root, 'exception.md'), '新的供应商例外'); }],
        ['改名', () => rename(join(root, 'exception.md'), join(root, 'vendor.md'))],
        ['删除', async () => { await rm(join(root, 'vendor.md')); await rm(join(root, 'agreement.md')); }],
        ['恢复原文件', () => writeFile(join(root, 'agreement.md'), agreement)],
        ['原子替换', async () => {
          await writeFile(join(root, 'replace.tmp'), '上限 9%\n');
          await rename(join(root, 'replace.tmp'), join(root, 'agreement.md'));
        }],
      ] as const;
      mark = await poll(status, value => value.merged_sequence === value.sequence && value.batch_count > 0);
      for (const [label, change] of actions) {
        await change();
        const next = await poll(status, value => value.sequence > mark.sequence && value.merged_sequence === value.sequence);
        assert.ok(next.batch_count > mark.batch_count, label);
        if (label === '同内容再次保存') assert.equal(next.last_batch.changed_paths, 0);
        if (label === '改名') assert.deepEqual(next.last_batch.changes.map(({ path }: { path: string }) => path).sort(), ['exception.md', 'vendor.md']);
        if (label === '新增') assert.equal((await cli(root, 'locate', rule)).source_check.status, 'review_required');
        if (label === '删除') assert.equal((await cli(root, 'locate', rule)).reconciliation.changes[0].code, 'EVIDENCE_UNAVAILABLE');
        if (label === '恢复原文件') assert.deepEqual((await cli(root, 'locate', rule)).reconciliation.changes, []);
        if (label === '原子替换') assert.equal((await cli(root, 'locate', rule)).reconciliation.changes[0].code, 'EVIDENCE_CHANGED');
        t.diagnostic(label + ' ' + (next.sequence - mark.sequence) + ' 个原始事件');
        mark = next;
      }
    } finally { await writer.stop(); }
  });
});

test('UX11：持续编辑有最长等待，工具输出不自触发，两个进程只有一个写入者', { timeout: 25000 }, async t => {
  await project(async root => {
    await rm(join(root, 'docs'), { recursive: true, force: true });
    await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: '制品 输出' }));
    await mkdir(join(root, '制品 输出'));
    const guard = join(root, '.product-docs/no-model.mjs');
    await writeFile(guard, `
      import child from 'node:child_process';
      import net from 'node:net';
      import { syncBuiltinESMExports } from 'node:module';
      import { promisify } from 'node:util';
      const forbidden = () => { throw new Error('保存检测调用了外部程序或网络'); };
      globalThis.fetch = forbidden;
      net.Socket.prototype.connect = forbidden;
      const { execFile } = child;
      child.execFile = (file, ...args) => file === 'git' ? execFile(file, ...args) : forbidden();
      child.execFile[promisify.custom] = (file, ...args) => file === 'git' ? promisify(execFile)(file, ...args) : forbidden();
      child.exec = child.spawn = child.fork = child.execSync = child.execFileSync = child.spawnSync = forbidden;
      syncBuiltinESMExports();
    `);
    const writer = await start(root, pathToFileURL(guard).href);
    try {
      const peer = await start(root);
      try {
        assert.equal(peer.ready.code, 'WATCH_WRITER_ACTIVE');
        assert.equal((await peer.exit)[0], 1);
      } finally { await peer.stop(); }
      await writeFile(join(root, '制品 输出/generated.md'), '生成文档');
      await writeFile(join(root, '.product-docs/result.json'), '{}');
      const firstRevision = await cli(root, 'knowledge', 'save');
      assert.equal(firstRevision.revision, 1);
      await writeFile(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify({ ...warehouse, base_digest: firstRevision.digest }));
      assert.equal((await cli(root, 'knowledge', 'save')).revision, 2);
      await delay(writer.ready.quiet_ms + 25);
      assert.equal((await cli(root, 'watch', 'status')).sequence, 0);

      const began = performance.now();
      const edits = (async () => {
        for (let index = 0; index < 26; index++) {
          await writeFile(join(root, 'agreement.md'), '上限 ' + index + '%\n');
          await delay(105);
        }
      })();
      const first = await poll(() => cli(root, 'watch', 'status'), state => state.batch_count > 0);
      const elapsed = Math.round(performance.now() - began);
      assert.ok(elapsed < 2700, '持续写入期间应已处理第一批');
      assert.equal(first.last_batch.changed_paths, 1);
      assert.ok(first.last_batch.events > 1);
      await edits;
      const final = await poll(() => cli(root, 'watch', 'status'), state => state.sequence > first.sequence && state.sequence === state.merged_sequence);
      assert.ok(final.batch_count < 26);
      assert.equal(final.status, 'listening');
      t.diagnostic('持续保存 26 次，首批在 ' + elapsed + ' 毫秒内可见，共 ' + final.sequence + ' 个原始事件、' + final.batch_count + ' 批');
    } finally { await writer.stop(); }
    assert.equal((await cli(root, 'watch', 'status')).status, 'stopped');
  });
});

test('进程强退后下个进程取得写入权，已落盘序号继续增长', { timeout: 15000 }, async () => {
  await project(async root => {
    const writer = await start(root);
    let before;
    try {
      await writeFile(join(root, 'agreement.md'), '上限 8%\n');
      before = await poll(() => cli(root, 'watch', 'status'), state => state.sequence > 0);
    } finally { await writer.kill(); }
    const compensated = await cli(root, 'locate', rule);
    assert.equal(compensated.source_check.status, 'review_required');
    assert.equal(compensated.source_check.compensation, 'complete');
    const replacement = await start(root);
    try {
      assert.ok(replacement.ready.sequence >= before.sequence);
      await writeFile(join(root, 'agreement.md'), agreement);
      // 原始通知到达时合并批次可能仍在运行，先等恢复原件的通知完成对账。
      const settled = await poll(() => cli(root, 'watch', 'status'), state =>
        state.sequence > replacement.ready.sequence && state.merged_sequence === state.sequence);
      const result = await cli(root, 'locate', rule);
      assert.equal(result.source_check.compensation, 'complete');
      assert.equal(result.source_check.status, 'checked');
      assert.ok(result.source_check.merged_sequence >= settled.sequence);
      assert.equal(result.results[0].record.id, rule);
      assert.deepEqual(result.reconciliation?.changes ?? [], []);
    } finally { await replacement.stop(); }
  });
});

test('变化日志写失败可见降级；宿主使用任务入口时必须收到待复核', { timeout: 20000 }, async () => {
  await project(async root => {
    const writer = await start(root);
    try {
      const storage = new DatabaseSync(join(root, '.product-docs/source-watch/events.sqlite'));
      try {
        // 模拟底层 SQLite 写事务持续被占用，日志读者仍可打开数据库。
        storage.exec('BEGIN IMMEDIATE');
        await writeFile(join(root, 'new-policy.md'), '待审核的入库例外');
        const stopped = await writer.next();
        assert.equal(stopped.status, 'degraded');
        assert.equal(stopped.code, 'WATCH_JOURNAL_WRITE_FAILED');
      } finally { storage.close(); }
      const answer = await cli(root, 'locate', rule);
      assert.equal(answer.source_check.status, 'review_required');
      assert.equal(answer.source_check.compensation, 'complete');
      assert.equal(answer.reconciliation.status, 'review_required');
      const context = await cli(root, 'context', rule, '--task-id', 'watch-failure');
      assert.equal(context.source_check.status, 'review_required');
      assert.equal(context.status, 'needs_agent');
      assert.ok(context.pending.some(({ code }: { code: string }) => code === 'RECONCILE_REQUIRED'));
      const restarted = await start(root);
      try {
        assert.equal(restarted.ready.status, 'listening');
        await writeFile(join(root, 'agreement.md'), '上限 8%\n');
        const recovered = await poll(() => cli(root, 'watch', 'status'), state => state.sequence > 0);
        assert.equal(recovered.status, 'listening');
      } finally { await restarted.stop(); }
    } finally { await writer.stop(); }
  });
});
