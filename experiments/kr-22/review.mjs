import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// 裁定材料单独读取。受测进程和试次提示包均不加载本文件。
const warehouse = (path, ...keys) => ['warehouse/' + path + '.md', 1, keys];
const receipt = 'erpnext/stock/doctype/purchase_receipt/purchase_receipt.py';
const invoice = 'erpnext/accounts/doctype/purchase_invoice/purchase_invoice.py';
const receiptTest = receipt.replace('/purchase_receipt.py', '/test_purchase_receipt.py');
const invoiceTest = invoice.replace('/purchase_invoice.py', '/test_purchase_invoice.py');
export const rubric = {
  W01: [
    ['余量为 80', warehouse('remaining', 'remaining')],
    ['原计划和执行量保留', warehouse('remaining', 'remaining')],
    ['去向为上架', warehouse('pending', 'pending')],
    ['计划中或执行中', warehouse('pending', 'pending')],
    ['余量为正', warehouse('pending', 'pending')],
    ['已提交入库', warehouse('selection', 'selection', 'candidate')],
    ['位置在原仓', warehouse('selection', 'selection', 'candidate')],
    ['位置已启用', warehouse('selection', 'selection', 'candidate')],
    ['位置非内置', warehouse('selection', 'candidate')],
    ['续交实体位在目标仓', warehouse('continue', 'unit-target', 'continue')],
    ['续交实体位已启用', warehouse('continue', 'unit-target', 'continue')],
    ['续交实体位非内置', warehouse('continue', 'unit-target', 'continue')],
    ['续交实体位仅普通存储', warehouse('continue', 'unit-target', 'continue')],
    ['无实体位用受控坐标', warehouse('continue', 'unit-target', 'continue')],
  ],
  W02: [
    ['已提交入库', warehouse('selection', 'selection', 'candidate')],
    ['候选在原仓', warehouse('selection', 'selection', 'candidate')],
    ['候选已启用', warehouse('selection', 'selection', 'candidate')],
    ['候选非内置', warehouse('selection', 'candidate')],
    ['回显清理上次任务执行身份', warehouse('selection', 'selection', 'display')],
    ...['原仓', '普通存储', '无库存', '无预占', '锁定后复核'].map(
      condition => ['整单确认 ' + condition, warehouse('confirm', 'confirm')],
    ),
  ],
  P01: [
    ['按订单行归并并换算单位', [
      [receipt, 168, ['po-mixed']],
      ['erpnext/controllers/status_updater.py', 514, ['p2']],
    ]],
    ['采购发票须更新库存才计收货', [invoice, 832, ['f1', 'invoice-stock']]],
    ['累计排除当前取消单据', ['erpnext/controllers/status_updater.py', 486, ['po-cancel']]],
    ['收货退货与更新库存的发票退货合并退货量', [receipt, 240, ['po-return']]],
    ['可定位发票退货的交叉回写路径', [invoice, 874, ['po-return-invoice']]],
    ['上游断言退 6 件后实收半箱、已退半箱', [receiptTest, 1375, ['po-return-test']]],
  ],
  P02: [
    ['收货单取消先更新前置与开票状态，再处理库存及总账', [receipt, 427, ['receipt-cancel']]],
    ['发票取消库存处理受更新库存开关限制', [invoice, 1989, ['invoice-cancel']]],
    ['上游断言已提交发票阻止关联收货单取消', [receiptTest, 8420, ['cancel-rollback']]],
    ['上游回滚后断言仍已提交且两类账数不变', [receiptTest, 8420, ['cancel-rollback']]],
  ],
  P03: [
    ['发票退货的开票金额与更新库存条件分立', [invoice, 914, ['debit-note']]],
    ['上游断言借项单关闭更新库存后仍可实物退货', [invoiceTest, 478, ['debit-stock-test']]],
    ['非直连收货行的开票走按订单行分配的暂估路径', [receipt, 1878, ['provisional']]],
    ['上游断言重开后的暂估余额为零', [receiptTest, 9260, ['cancel-rebill-test']]],
    ['负 600 属于特定费率及随后冲回用例', [receiptTest, 9260, ['cancel-rebill-test']]],
  ],
};

function review(auditPath) {
  const samples = JSON.parse(readFileSync(auditPath, 'utf8'));
  assert.ok(samples.length > 0);
  assert.equal(new Set(samples.map(sample => sample.id)).size, samples.length);
  const byDomain = new Map();

  for (const { domain, group, question, book, lookups } of samples) {
    const checks = rubric[question];
    assert.ok(checks, '未冻结的题目 ' + question);
    const label = domain + '/' + group;
    if (!byDomain.has(label)) {
      byDomain.set(label, { durations: [], attempted: 0, checks: 0, inBook: 0, retrieved: 0, withCitation: 0, failures: 0 });
    }
    const row = byDomain.get(label);
    row.attempted++;
    row.checks += checks.length;
    if (!book) continue;
    const claims = lookups.flatMap(result => result.claims);
    row.failures += lookups.filter(result => result.failure).length;
    row.durations.push(lookups.reduce((sum, result) => sum + result.elapsedMs, 0));
    for (const [, evidence] of checks) {
      const alternatives = Array.isArray(evidence[0]) ? evidence : [evidence];
      const keys = alternatives.flatMap(([, , keys]) => keys);
      if (!keys.some(key => book.keys.includes(key))) continue;
      row.inBook++;
      const hits = claims.filter(claim => keys.includes(claim.key));
      if (!hits.length) continue;
      row.retrieved++;
      if (alternatives.some(([path, line, keys]) => hits.some(claim => keys.includes(claim.key)
          && claim.citations.some(cite => cite.path === path && cite.locator === 'L' + line)))) row.withCitation++;
    }
  }

  const quantile = (values, quantile) => values.length
    ? values.toSorted((a, b) => a - b)[Math.ceil(values.length * quantile) - 1]
    : null;
  const metrics = Object.fromEntries([...byDomain.entries()].sort().map(([label, { durations, ...row }]) => [
    label, { ...row, p50Ms: quantile(durations, 0.5), p95Ms: quantile(durations, 0.95) },
  ]));
  return metrics;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(review(process.argv[2]), null, 2));
}
