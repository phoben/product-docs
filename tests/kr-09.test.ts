import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { digest } from '../src/schema/knowledge.ts';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const compiled = process.env.KR09_COMPILED === '1';
const entry = fileURLToPath(new URL(compiled ? '../dist/index.js' : '../src/index.ts', import.meta.url));
const method: typeof import('../src/core/orchestration/task.ts') = await import(new URL(compiled
  ? '../dist/core/orchestration/task.js' : '../src/core/orchestration/task.ts', import.meta.url).href);
const rule = knowledge.inventory[0].id;
const goal = '核对确认入库前的约束';
const cursorKey = Buffer.alloc(32, 3);
const auth = { subject: 'reader', permissionVersion: 'v1', cursorKey, records: knowledge.records,
  now: () => new Date('2026-12-13T12:00:00Z') };
const reportFile = 'docs/knowledge/reliability/0000000000000001.json';
const indexFile = '.product-docs/cache/knowledge.sqlite';
const fixedClock = 'data:text/javascript,' + encodeURIComponent(`
  globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['2026-12-13T12:00:00Z'])); } };
  Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => 1 });
`);
const exhaustedClock = 'data:text/javascript,' + encodeURIComponent(`
  let ticks = 0;
  Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => (ticks += 500) });
`);
const conditions = { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' };
const questions = [
  { id: 'Q1', purpose: 'development', text: '确认前的限制', lookup: '无直接名称匹配',
    checks: { report: 'receipt-development', action: reliability.checks[0].action, phase: 'confirm', conditions } },
  ...['Q2', 'Q3', 'Q4'].map(id => ({ id, purpose: 'development', text: '按业务键找超收限制', lookup: knowledge.inventory[0].key })),
];

function seal<T extends object>({ digest: _old, ...body }: T & { digest?: string }) {
  return { ...body, digest: digest(body) };
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'KR-09 分页 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, data: unknown) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  };
  const cli = (...args: string[]) => invoke(root, undefined, ...args);
  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(root, 'receipt-rule.ts'));
  write('.product-docs/inputs/knowledge.json', knowledge);
  const saved = cli('knowledge', 'save');
  assert.equal(saved.digest, reliability.baseline.digest);
  const [report] = reliability.scope_reports;
  const emptyCheck = { ...reliability.checks[0], id: 'confirm-reservation', name: '确认占用检查', conditions: {} };
  write(reportFile, seal({ ...reliability, checks: [...reliability.checks, emptyCheck],
    scope_reports: [seal({ ...report, inventory: { independence: 'independent',
      candidates: report.inventory.questions, expected: report.inventory.questions, questions: report.inventory.questions },
    items: [...report.items, { check: emptyCheck.id, status: 'uninvestigated', reason: '待核对占用条件' }] })] }));
  write('.product-docs/inputs/task-confirm.json', { questions });
  return { root, cli, write, saved, context: (...args: string[]) => cli('context', goal, '--task-id', 'confirm', ...args) };
}

function invoke(root: string, preload: string | string[] | undefined, ...args: string[]) {
  const imports = ['--import', fixedClock];
  for (const item of preload === undefined ? [] : Array.isArray(preload) ? preload : [preload]) imports.push('--import', item);
  const result = spawnSync(process.execPath, [...imports, entry, ...args, '--json'],
    { cwd: root, encoding: 'utf8', timeout: 30000 });
  return JSON.parse(result.stdout || result.stderr);
}

function fieldCount(root: string) {
  const db = new DatabaseSync(join(root, indexFile), { readOnly: true });
  try { return Number(db.prepare('SELECT COUNT(*) AS n FROM fields').get()?.n); }
  finally { db.close(); }
}

function renameFault(root: string, mode: 'once' | 'always') {
  const preload = join(root, '.product-docs', 'rename-fault.mjs');
  writeFileSync(preload, `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    const fs = createRequire(import.meta.url)('node:fs/promises');
    const rename = fs.rename;
    let injected = 0;
    fs.rename = async (from, to) => {
      if (String(to).endsWith('knowledge.sqlite') && (${JSON.stringify(mode)} === 'always' || injected === 0)) {
        injected += 1;
        throw Object.assign(new Error('index replace busy'), { code: 'EPERM', syscall: 'rename' });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  return pathToFileURL(preload).href;
}

function retryTimeoutFault(root: string) {
  const preload = join(root, '.product-docs', 'retry-timeout.mjs');
  writeFileSync(preload, `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    const fs = createRequire(import.meta.url)('node:fs/promises');
    const rename = fs.rename;
    let injected = 0;
    fs.rename = async (from, to) => {
      if (String(to).endsWith('knowledge.sqlite') && injected === 0) {
        injected += 1;
        setTimeout(() => {
          let ticks = 10000;
          Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => (ticks += 3000) });
        }, 10);
        throw Object.assign(new Error('index replace busy'), { code: 'EPERM', syscall: 'rename' });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  return pathToFileURL(preload).href;
}

test('V06 低预算优先送达必要规则及原始引用，逐页补齐其余项', t => {
  const { context } = project(t);
  const first = context('--max-tokens', '1150');
  assert.equal(first.status, 'needs_agent', JSON.stringify(first));
  assert.equal(first.questions[0].coverage.not_built, 1);
  assert.equal(first.questions[0].coverage.not_fetched, 0);
  assert.equal(first.results[0].question_id, 'Q1');
  assert.equal(first.results[0].record.id, rule);
  assert.equal(first.results[0].basis[0].path, 'receipt-rule.ts');
  assert.equal(first.results[0].record.conditions.warehouse, 'A');
  assert.equal(first.more_required, true);
  assert.ok(first.next_cursor);
  assert.ok(first.questions.some((item: { coverage: { not_delivered: number } }) => item.coverage.not_delivered > 0));
  const delivered = [...first.results];
  let page = first;
  for (let i = 0; page.next_cursor && i < 4; i++) {
    page = context('--max-tokens', '1150', '--cursor', page.next_cursor);
    assert.ok(page.results.length, JSON.stringify(page));
    assert.ok(page.budget.estimated_tokens <= 1150);
    delivered.push(...page.results);
  }
  assert.equal(page.next_cursor, undefined);
  assert.deepEqual(delivered.map(item => [item.question_id, item.record.id]), questions.map(({ id }) => [id, rule]));
});

test('V09 权限、版本或工作树变化必须重新查询，受限题只给通用缺口', async t => {
  const { root, cli, write, saved } = project(t);
  const query = (options: { maxTokens?: number; cursor?: string }, access = auth, directory = root) =>
    method.readAuthorizedTaskContext(directory, 'confirm', goal, access, options);
  const first = await query({ maxTokens: 1000 });
  assert.ok('next_cursor' in first && typeof first.next_cursor === 'string', JSON.stringify(first));
  const cursor = first.next_cursor;
  const next = await query({ cursor });
  assert.ok('results' in next);
  assert.deepEqual(next.results.map(item => item.question_id), ['Q3', 'Q4']);
  const revoked = { ...auth, records: auth.records.filter(item => item.kind !== 'evidence') };
  const rejected = await query({ cursor }, revoked);
  assert.ok('code' in rejected && rejected.code === 'CURSOR_INVALID', JSON.stringify(rejected));
  const restricted = await query({ maxTokens: 1000 }, revoked);
  assert.ok('results' in restricted && 'questions' in restricted);
  assert.deepEqual(restricted.results, []);
  assert.equal('next_cursor' in restricted, false);
  const serialized = JSON.stringify(restricted);
  for (const hidden of [rule, 'receipt-rule.ts', 'confirm-reservation', 'receipt-development']) assert.equal(serialized.includes(hidden), false);
  const renewed = await query({ cursor }, { ...auth, permissionVersion: 'v2' });
  assert.ok('code' in renewed && renewed.code === 'CURSOR_INVALID');
  const bundle = JSON.parse(readFileSync(join(root, reportFile), 'utf8'));
  const granted = { ...auth, checkReports: [{ id: 'receipt-development', bundleDigest: bundle.digest }] };
  const scoped = await query({ maxTokens: 1150 }, granted);
  assert.ok('results' in scoped && scoped.results[0].question_id === 'Q1');
  assert.ok('next_cursor' in scoped && typeof scoped.next_cursor === 'string');
  assert.match(JSON.stringify(scoped), /"not_built":1/);
  const lostReport = await query({ cursor: scoped.next_cursor });
  assert.ok('code' in lostReport && lostReport.code === 'CURSOR_INVALID');
  const lostMaterial = await query({ maxTokens: 1150 }, { ...granted, records: revoked.records });
  assert.equal(JSON.stringify(lostMaterial).includes('"not_built":1'), false);

  const other = mkdtempSync(join(tmpdir(), 'KR-09 另一工作树 '));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  cpSync(root, other, { recursive: true });
  const copied = await query({ cursor }, auth, other);
  assert.ok('code' in copied && copied.code === 'CURSOR_INVALID');

  write('.product-docs/inputs/knowledge.json', { ...knowledge, base_digest: saved.digest });
  assert.equal(cli('knowledge', 'save').revision, 2);
  const updated = await query({ cursor });
  assert.ok('code' in updated && updated.code === 'CURSOR_INVALID', JSON.stringify(updated));
});

test('V06 原件缺失记为未取，索引缺行时本地重建和受限降级保留引用及顺序', async t => {
  const { root, context } = project(t);
  const first = context('--max-tokens', '1150');
  const final = context('--cursor', first.next_cursor);
  const restrictedBaseline = await method.readAuthorizedTaskContext(root, 'confirm', goal, auth, { maxTokens: 1000 });
  const index = join(root, indexFile);
  const db = new DatabaseSync(index);
  try { db.exec('DELETE FROM fields'); } finally { db.close(); }
  const restricted = await method.readAuthorizedTaskContext(root, 'confirm', goal, auth, { maxTokens: 1000 });
  assert.ok('results' in restricted && 'results' in restrictedBaseline);
  assert.deepEqual(restricted.results, restrictedBaseline.results);
  assert.deepEqual(restricted.index, { status: 'degraded' });
  assert.ok('next_cursor' in restricted && 'next_cursor' in restrictedBaseline);
  assert.equal(restricted.next_cursor, restrictedBaseline.next_cursor);
  const rebuilt = context('--cursor', first.next_cursor);
  assert.equal(rebuilt.index.recovery.status, 'recovered');
  assert.deepEqual(rebuilt.results, final.results);
  assert.deepEqual(rebuilt.questions, final.questions);

  const file = join(root, 'receipt-rule.ts');
  const original = readFileSync(file);
  rmSync(file);
  const missing = context('--max-tokens', '1150');
  assert.equal(missing.questions[0].coverage.not_built, 1);
  assert.equal(missing.questions[0].coverage.not_fetched, 1);
  assert.equal(missing.questions[0].coverage.not_delivered, 0);
  assert.equal(context('--cursor', first.next_cursor).code, 'CURSOR_INVALID');
  writeFileSync(file, original);
  writeFileSync(index, '损坏文件');
  const restored = context('--max-tokens', '1150');
  assert.equal(restored.index.recovery.status, 'recovered');
  assert.deepEqual(restored.results, first.results);
  const restoredFinal = context('--cursor', restored.next_cursor);
  assert.deepEqual(restoredFinal.results, final.results);
});

test('Windows 索引切换首次遇到瞬时 EPERM 后仍恢复同一引用及顺序', {
  skip: process.platform !== 'win32',
}, async t => {
  const { root, context } = project(t);
  const first = context('--max-tokens', '1150');
  const final = context('--cursor', first.next_cursor);
  const db = new DatabaseSync(join(root, indexFile));
  try { db.exec('DELETE FROM fields'); } finally { db.close(); }
  const rebuilt = invoke(root, renameFault(root, 'once'), 'context', goal, '--task-id', 'confirm', '--cursor', first.next_cursor);
  assert.equal(rebuilt.index.recovery.status, 'recovered');
  assert.deepEqual(rebuilt.results, final.results);
  assert.deepEqual(rebuilt.questions, final.questions);
});

test('非 Windows 索引切换遇到 EPERM 时立即降级并保留引用及顺序', {
  skip: process.platform === 'win32',
}, async t => {
  const { root, context } = project(t);
  const first = context('--max-tokens', '1150');
  const final = context('--cursor', first.next_cursor);
  const db = new DatabaseSync(join(root, indexFile));
  try { db.exec('DELETE FROM fields'); } finally { db.close(); }
  const deferred = invoke(root, renameFault(root, 'once'), 'context', goal, '--task-id', 'confirm', '--cursor', first.next_cursor);
  assert.equal(deferred.index.recovery.status, 'deferred');
  assert.deepEqual(deferred.results, final.results);
  assert.deepEqual(deferred.questions, final.questions);
});

test('恢复预算耗尽时不切换索引，降级后仍保留引用及顺序', async t => {
  const { root, context } = project(t);
  const first = context('--max-tokens', '1150');
  const final = context('--cursor', first.next_cursor);
  const db = new DatabaseSync(join(root, indexFile));
  try { db.exec('DELETE FROM fields'); } finally { db.close(); }
  const deferred = invoke(root, exhaustedClock, 'context', goal, '--task-id', 'confirm', '--cursor', first.next_cursor);
  assert.equal(deferred.index.status, 'degraded');
  assert.deepEqual(deferred.index.recovery, { attempts: 1, status: 'deferred', reason: 'unavailable' });
  assert.deepEqual(deferred.results, final.results);
  assert.deepEqual(deferred.questions, final.questions);
  assert.equal(fieldCount(root), 0);
});

test('Windows 重试等待后预算耗尽时不切换索引', {
  skip: process.platform !== 'win32',
}, async t => {
  const { root, context } = project(t);
  const first = context('--max-tokens', '1150');
  const final = context('--cursor', first.next_cursor);
  const db = new DatabaseSync(join(root, indexFile));
  try { db.exec('DELETE FROM fields'); } finally { db.close(); }
  const deferred = invoke(root, retryTimeoutFault(root), 'context', goal, '--task-id', 'confirm', '--cursor', first.next_cursor);
  assert.equal(deferred.index.recovery.status, 'deferred');
  assert.deepEqual(deferred.results, final.results);
  assert.deepEqual(deferred.questions, final.questions);
  assert.equal(fieldCount(root), 0);
});

test('索引切换持续失败时一次尝试后降级并保留引用及顺序', async t => {
  const { root, context } = project(t);
  const first = context('--max-tokens', '1150');
  const final = context('--cursor', first.next_cursor);
  const db = new DatabaseSync(join(root, indexFile));
  try { db.exec('DELETE FROM fields'); } finally { db.close(); }
  const deferred = invoke(root, renameFault(root, 'always'), 'context', goal, '--task-id', 'confirm', '--cursor', first.next_cursor);
  assert.equal(deferred.index.status, 'degraded');
  assert.deepEqual(deferred.index.recovery, { attempts: 1, status: 'deferred', reason: 'unavailable' });
  assert.deepEqual(deferred.results, final.results);
  assert.deepEqual(deferred.questions, final.questions);
});

test('预算连发出一条所需的空间也不足时保留起点，增加预算可以重试', t => {
  const { context } = project(t);
  const tiny = context('--max-tokens', '1');
  assert.equal(tiny.code, 'QUERY_BUDGET_TOO_SMALL');
  assert.equal(tiny.more_required, true);
  assert.ok(tiny.minimum_tokens > 1);
  const retry = context('--max-tokens', String(tiny.minimum_tokens), '--cursor', tiny.next_cursor);
  assert.equal(retry.results[0].question_id, 'Q1');
});

test('低预算优先交付必要规则的限制和反例，反例缺少授权时不泄露引用', async t => {
  const { root, write, cli, context, saved } = project(t);
  const [action, original, claim] = knowledge.records;
  const counterSource = 'export const importedReceipt = { ordered: 100, accepted: 107, warehouse: "A" };\n';
  const counter = { ...original, id: 'evidence_103aac56-8303-4128-adca-d1c19861c865', name: '反例定位',
    source_id: 'public-counterexample', path: 'counterexample.ts', locator: 'importedReceipt',
    sha256: createHash('sha256').update(counterSource).digest('hex'), supports: [], refutes: [rule] };
  writeFileSync(join(root, counter.path), counterSource);
  const records = [action, original, { ...claim, revision: 2, evidence_ids: [original.id, counter.id] }, counter];
  write('.product-docs/inputs/knowledge.json', { ...knowledge, records, base_digest: saved.digest });
  const revision = cli('knowledge', 'save');
  assert.equal(revision.revision, 2, JSON.stringify(revision));
  const baseline = { ...reliability.baseline, revision: 2, digest: revision.digest };
  const [report] = reliability.scope_reports;
  write('docs/knowledge/reliability/0000000000000002.json',
    seal({ ...reliability, baseline, scope_reports: [seal({ ...report, baseline })] }));
  write('.product-docs/inputs/task-confirm.json', { questions: [...questions.slice(1), questions[0]] });
  const first = context('--max-tokens', '1450');
  assert.equal(first.results[0].question_id, 'Q1');
  assert.deepEqual(first.results[0].basis.map((item: { relation: string; path: string }) => [item.relation, item.path]),
    [['supports', 'receipt-rule.ts'], ['refutes', 'counterexample.ts']]);
  assert.equal(first.results[0].record.conditions.warehouse, 'A');
  const partial = await method.readAuthorizedTaskContext(root, 'confirm', goal, {
    ...auth, records: records.filter(item => item.id !== counter.id),
  }, { maxTokens: 1450 });
  assert.ok('results' in partial && partial.results.length);
  assert.equal(JSON.stringify(partial).includes(counter.path), false);
  assert.equal(JSON.stringify(partial).includes(counter.id), false);

  rmSync(join(root, 'receipt-rule.ts'));
  const onlyCounterexample = context('--max-tokens', '1450');
  assert.equal(onlyCounterexample.results[0].question_id, 'Q1');
  assert.deepEqual(onlyCounterexample.results[0].basis.map((item: { path: string }) => item.path), [counter.path]);
  assert.equal(onlyCounterexample.questions.find((item: { id: string }) => item.id === 'Q1').status, 'ambiguous');
});

test('V06 同一已确认别名命中 14 项时明确歧义，索引重建后续完全部 14 项', async t => {
  const { root, write, cli, context, saved } = project(t);
  const hits = Array.from({ length: 14 }, (_, i) => ({
    schema_version: '2.0', kind: 'feature', id: 'feature_10000000-0000-4000-a000-' + String(i + 1).padStart(12, '0'),
    name: '确认规则入口 ' + (i + 1), domain: 'wms', lifecycle: 'active', revision: 1,
    aliases: [{ name: '入库上限', confirmed: true }], references: [{ relation: 'uses', target: rule }],
  }));
  write('.product-docs/inputs/knowledge.json', { ...knowledge, records: [...knowledge.records, ...hits], base_digest: saved.digest });
  const revision = cli('knowledge', 'save');
  assert.equal(revision.revision, 2);
  write('.product-docs/inputs/task-confirm.json', { questions: [{ id: 'ALIAS', text: '入库上限', purpose: 'development' }] });
  const first = context('--max-tokens', '1250');
  assert.equal(first.questions[0].status, 'ambiguous');
  assert.equal(first.total, 14);
  assert.ok(first.next_cursor);
  rmSync(join(root, indexFile));
  const final = context('--cursor', first.next_cursor);
  assert.equal(final.index.recovery.status, 'recovered');
  const items = [...first.results, ...final.results];
  assert.deepEqual(items.map(item => item.record.id), hits.map(item => item.id));
  assert.ok(items.every(item => item.match === 'alias' && item.sources[0].path === 'receipt-rule.ts'));
  assert.equal(final.questions[0].coverage.not_delivered, 0);
});
