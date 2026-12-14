import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const replay = fileURLToPath(new URL('../experiments/kr-22/replay.mjs', import.meta.url));
const adoption = fileURLToPath(new URL('../experiments/kr-22/adoption.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const sdk = new URL('../dist/sdk.js', import.meta.url);
const publicSource = process.env.KR22_ERPNEXT;
function run(entry: string, args: string[], cwd?: string, env = process.env) {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd, env, encoding: 'utf8' });
  assert.ok(result.stdout, result.stderr);
  return JSON.parse(result.stdout);
}

test('固定采购原题、业务简称和跨单据问法保留必要引用、授权和分页顺序', { skip: !publicSource }, async t => {
  const state = run(replay, ['prepare-latest', publicSource!]);
  t.after(() => rmSync(state.scratch, { recursive: true, force: true }));
  const p01 = run(replay, ['audit', join(state.scratch, 'state.json'), 'kr22-fix', 'first'])
    .find((item: any) => item.question === 'P01');
  assert.ok(p01.book.keys.includes('invoice-stock'));
  assert.deepEqual(p01.lookups.map((item: any) => item.query), ['收货', '取消', '退货']);
  const invoice = p01.lookups[0].claims.find((item: any) => item.key === 'invoice-stock');
  assert.ok(invoice, '收货查询漏掉已入库的采购发票库存开关');
  assert.ok(invoice.citations.some((item: any) => item.locator === 'L832' &&
    item.path.endsWith('/purchase_invoice.py') && item.source_version === state.erpnextCommit));
  const project = join(state.scratch, 'purchase', 'new-rebuilt');
  const locate = (query: string, ...flags: string[]) => run(cli, ['locate', query, '--purpose', 'development', ...flags, '--json'], project);
  const keys = (result: any) => result.results.map((item: any) => item.record.key);
  for (const [query, expected] of [
    ['PO 实收', ['po-mixed', 'invoice-stock']],
    ['收货单和采购发票怎样计入订单累计实收', ['po-mixed', 'invoice-stock']],
    ['取消收货单或采购发票后如何重算实收', ['po-cancel', 'invoice-stock']],
    ['收货单退货和采购发票退货怎样合并', ['po-return', 'po-return-invoice', 'invoice-stock']],
  ] as const) {
    const result = locate(query);
    for (const key of expected) assert.ok(keys(result).includes(key), query + '缺少' + key);
  }
  for (const query of ['取消', '退货', '暂估', '查询整单确认']) {
    assert.ok(!locate(query).results.some((hit: any) => hit.match === 'required_relation'), query);
  }
  const base = run(cli, ['search', '收货', '--purpose', 'development', '--json'], project);
  const full = locate('收货');
  const required = full.results.find((hit: any) => hit.record.key === 'invoice-stock');
  assert.equal(required.match, 'required_relation');
  assert.deepEqual(required.record.conditions, { update_stock: 'enabled' });
  const ids = (result: any) => result.results.map((item: any) => item.record.id);
  assert.deepEqual(ids(full).slice(0, base.total), ids(base), '词面命中的原顺序须保留');
  assert.deepEqual(ids(locate('收货', '--revision', '1')), ids(full));
  const tiny = locate('收货', '--max-tokens', '1');
  assert.equal(tiny.code, 'QUERY_BUDGET_TOO_SMALL');
  assert.equal(tiny.more_required, true);
  let page = locate('收货', '--max-tokens', '1800');
  assert.equal(page.more_required, true);
  const observed = [...ids(page)];
  while (page.next_cursor) {
    page = locate('收货', '--cursor', page.next_cursor, '--max-tokens', '1800');
    observed.push(...ids(page));
  }
  assert.deepEqual(observed, ids(full));
  assert.equal(page.more_required ?? false, false);

  const { openQuery } = await import(sdk.href);
  const book = JSON.parse(readFileSync(join(project, '.product-docs/inputs/knowledge.json'), 'utf8'));
  const stock = book.records.find((item: any) => item.key === 'invoice-stock');
  const grants = book.records.map(({ id, revision }: any) => ({ id, revision }));
  const query = { text: 'PO 实收', locate: true, kind: 'claim' };
  for (const removed of [undefined, stock.id, stock.evidence_ids[0]]) {
    const client = await openQuery({ root: project, authorization: { subject: '采购人员', permissionVersion: '1',
      records: grants.filter((pin: any) => pin.id !== removed), cursorKey: new Uint8Array(32).fill(5) } });
    try {
      const hits = await client.query(query);
      assert.equal(hits.results.some((hit: any) => hit.record.id === stock.id), !removed);
      if (removed) assert.doesNotMatch(JSON.stringify(hits), new RegExp(removed));
    } finally { await client.close(); }
  }
});

test('正式收尾按题核验两种开关、答复引用、仓储源码和部署证据', { skip: !publicSource }, t => {
  const state = run(replay, ['prepare-latest', publicSource!]);
  const output = mkdtempSync(join(tmpdir(), 'kr22-adoption-'));
  t.after(() => {
    rmSync(output, { recursive: true, force: true });
    rmSync(state.scratch, { recursive: true, force: true });
  });
  const statePath = join(state.scratch, 'state.json');
  const get = (domain: string, group: string) => run(adoption, ['receipt', statePath, output, domain, group]);
  const { context, finish } = get('purchase', 'missing-material');
  const question = context.questions.find((item: any) => item.id === 'P03');
  assert.equal(question.coverage.expected, 5, JSON.stringify(question));
  assert.equal(question.confidence.assessment.status, 'validated');
  assert.equal(question.confidence.may_rely_on_scope, false);
  assert.equal(finish.status, 'needs_agent', '常规收尾不应将缺必要条件的题验收为完成');
  assert.equal(finish.adoption[0].gaps[0].check, 'P03-debit-note');
  assert.match(finish.adoption[0].gaps[0].message, /订单开票金额的独立开关/);
  assert.equal(finish.adoption[1].status, 'adoptable', '独立库存题仍可采用');

  const complete = get('purchase', 'complete').finish;
  assert.equal(complete.status, 'completed', JSON.stringify(complete.adoption));
  const finance = complete.adoption.find((item: any) => item.question === 'P03');
  assert.equal(finance.status, 'adoptable');
  const financeRules = complete.questions.find((item: any) => item.id === 'P03').evidence;
  const switches = financeRules.filter(({ record }: any) => ['debit-note', 'debit-stock-switch'].includes(record.key));
  assert.equal(switches.length, 2);
  assert.ok(switches.every(({ record, basis }: any) => finance.evidence.some(({ rule, evidence }: any) =>
    rule === record.id && basis.some((source: any) => evidence.includes(source.id)))));
  assert.deepEqual(switches.flatMap((item: any) => item.basis.map((source: any) => source.locator)).sort(), ['L919', 'L939']);

  const omitted = get('purchase', 'missing-answer').finish;
  assert.equal(omitted.status, 'needs_agent');
  assert.equal(omitted.questions[0].confidence.may_rely_on_scope, true, '可见材料已齐');
  assert.deepEqual(omitted.adoption[0].gaps.map(({ code, check }: any) => [code, check]),
    [['ANSWER_RULE_EVIDENCE_REQUIRED', 'P03-debit-note']]);
  assert.equal(omitted.adoption[1].status, 'adoptable');

  const { finish: warehouse, independent } = get('warehouse', 'complete');
  assert.equal(warehouse.status, 'needs_agent');
  assert.deepEqual(warehouse.adoption.map(({ question, status, gaps }: any) =>
    [question, status, gaps.map((item: any) => item.code)]), [
    ['W02', 'adoptable', []],
    ['W02-live', 'review_required', ['RUNTIME_OBSERVATION_REQUIRED']],
  ]);
  assert.ok(warehouse.adoption[0].evidence.length > 0);
  assert.equal(independent.status, 'completed', JSON.stringify(independent.pending));
  assert.equal(independent.adoption[0].status, 'adoptable');

  const packet = (...args: string[]) => {
    const result = spawnSync(process.execPath, [adoption, 'packet', statePath, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const fullPacket = packet('P03', 'complete', 'development');
  const reducedPacket = packet('P03', 'missing-material', 'development');
  assert.match(fullPacket, /update_billed_amount_in_purchase_order/);
  assert.doesNotMatch(reducedPacket, /update_billed_amount_in_purchase_order|评分|evaluation-P03|P03-debit-note/);
  assert.match(reducedPacket, /939\s+if self\.update_stock == 1/);
});
