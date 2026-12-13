export const erpnextCommit = '835041c951e2b8e33c6c8c7362a16b704d6232ec';
export const oldToolCommit = 'b7117d99d5cb800a0e8e4f563e25709e534443f3';
export const candidateCommit = 'a3737ef72a718737fc4fa797f472060cfaec3f53';

const receipt = 'erpnext/stock/doctype/purchase_receipt/purchase_receipt.py';
const invoice = 'erpnext/accounts/doctype/purchase_invoice/purchase_invoice.py';
const updater = 'erpnext/controllers/status_updater.py';
const receiptTest = receipt.replace('/purchase_receipt.py', '/test_purchase_receipt.py');
const invoiceTest = invoice.replace('/purchase_invoice.py', '/test_purchase_invoice.py');

export const warehouseFiles = {
  'warehouse/remaining.md': '计划和已执行是独立事实。余量取计划减已执行。计划 100，已执行 20，余量 80。',
  'warehouse/pending.md': '去向必须为上架。状态须为计划中或执行中。余量须为正。',
  'warehouse/selection.md': '入库提交后才显示候选位置。候选必须属于原仓、启用、非内置。回显清理上次任务执行身份。',
  'warehouse/confirm.md': '整单确认时，目标须属原仓、用于普通存储、无库存、无预占。必须在锁定后再次核对。',
  'warehouse/continue.md': 'U01 续交若指定实体位，须属于目标仓、启用、非内置并用于普通存储。未指定实体位时使用受控坐标。',
};

export const cases = [
  { id: 'W01', domain: 'warehouse',
    question: '请分开回答四件事。原单计划 100、执行 20，余量和原有数字怎么处理？哪些任务进待上架？什么时候能看到原仓选位？U01 续交有实体位置和没有实体位置分别怎么处理？',
    queries: ['原单剩余', '待上架', '原仓选位', 'U01'],
    clips: Object.keys(warehouseFiles).filter(path => !path.endsWith('/confirm.md')).map(path => [path, 1, 1]) },
  { id: 'W02', domain: 'warehouse',
    question: '仓管员选中了页面给出的库位。请分别说明页面候选、身份回显及整单最终确认各受什么条件约束。若点确认前位置状态变了，什么时候复核？',
    queries: ['原仓选位', '回显', '整单确认'],
    clips: [['warehouse/selection.md', 1, 1], ['warehouse/confirm.md', 1, 1]] },
  { id: 'P01', domain: 'procurement',
    question: '同一采购订单行先由收货单入库，又有直接更新库存的发票。采购人员取消一张单据，随后用不同单位退回另一张的一部分。哪些数量会重新计算，哪些单据及单位会进入计算？',
    queries: ['收货', '取消', '退货'],
    clips: [[receipt, 168, 188], [receipt, 240, 262], [invoice, 832, 853], [invoice, 874, 891],
      [updater, 486, 501], [receiptTest, 1375, 1395]] },
  { id: 'P02', domain: 'stock',
    question: '库存人员试图取消已有已提交发票的收货单。采购收货单与更新库存的发票在取消时如何处理库存和总账？对被挡下的取消能确认什么，还有哪些需要实例核验？',
    queries: ['取消', '库存'],
    clips: [[receipt, 427, 448], [invoice, 1989, 2028], [receiptTest, 8420, 8444]] },
  { id: 'P03', domain: 'accounts',
    question: '采购先开了一张不更新库存的借项单，再发生实物退货。另一个案例里，财务取消第一张订单发票，补开发票后又冲回其中一张。如何区分库存和财务的结果，各自在哪些条件下成立？',
    queries: ['借项', '退货', '取消', '库存', '暂估'],
    clips: [[invoice, 914, 951], [invoice, 1989, 2028], [receipt, 1878, 1905],
      [invoiceTest, 478, 492], [receiptTest, 9260, 9290]] },
];

// 采购旧库按 OW-46 公布的八条已发布结论复建。未覆盖的 P3 仍为空。
export const oldPublicRules = [
  ['p1', receipt, 168, '收货单按订单行回写累计收货量和订单收货进度'],
  ['p2', updater, 514, '超收比较按订单行合并已提交收货及直接过账发票，换算计量单位'],
  ['s1', receipt, 402, '提交收货单先更新和校验前置单据，再做库存过账及总账'],
  ['s2', updater, 708, '超收比例优先用物料非零值，零或空回退库存设置，超额开票用独立金额配置'],
  ['s3', updater, 356, '超收使用库存授权角色，超限超过 0.01 个百分点时无角色报错，有角色警告'],
  ['f1', invoice, 832, '直接更新库存的采购发票也将累计收货写回订单并使用共享超收校验'],
  ['f2', updater, 385, '金额超限使用财务授权角色，内部供应商金额例外不等于数量放行'],
  ['f3', invoice, 939, '更新库存的采购发票写库存明细，提交仍进入总账处理'],
];

export const rebuiltPublicRules = [
  ['po-mixed', receipt, 168, '收货按订单行合并收货单与更新库存的采购发票，按计量单位换算'],
  ['invoice-stock', invoice, 832, '只有更新库存的采购发票进入订单累计实收量的更新路径'],
  ['po-cancel', updater, 486, '取消时共享累计重算排除本次取消的单据'],
  ['po-return', receipt, 240, '退货以相反数量按订单行换算，订单退货累计合并收货退货和更新库存的发票退货'],
  ['po-return-invoice', invoice, 874, '更新库存的发票退货将订单退货量与收货单退货合并'],
  ['po-return-test', receiptTest, 1375, '上游退货测试按不同计量单位核对订单实收和退货量均为半箱'],
  ['receipt-cancel', receipt, 427, '收货单取消先更新前置单据和开票状态，再处理库存、总账和重过账'],
  ['invoice-cancel', invoice, 1989, '采购发票取消先更新前置单据与开票状态，更新库存时才处理库存账，总账走取消路径'],
  ['cancel-rollback', receiptTest, 8420, '上游取消测试预期已提交采购发票阻止取消收货单，事务回滚后仍已提交且库存和总账分录数不变'],
  ['debit-note', invoice, 914, '采购发票退货的订单开票金额更新与更新库存分别受各自条件控制'],
  ['debit-stock-test', invoiceTest, 478, '上游借项与实物退货组合测试断言关闭更新库存的借项单不写库存，随后实物退货写回自身数量'],
  ['provisional', receipt, 1878, '无直接收货行的订单开票按订单行分配暂估，负数量沿释放暂估分配的路径计算'],
  ['cancel-rebill-test', receiptTest, 9260, '上游取消与重开组合测试断言重开后的暂估余额为零，特定费率用例随后借项冲回留下负 600'],
];
