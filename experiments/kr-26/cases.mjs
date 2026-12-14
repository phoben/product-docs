// 两条自然问法沿用 KR-25，用于模型移出后的核心回退。
export const recoveryQuestions = {
  warehouse: ['整单点确认以后还得重新核对有没有预占吗？', ['confirm']],
  purchase: ['采购发票怎样更新订单累计实收数量？', ['invoice-stock']],
};

// 预期按 KR-22 固定独立原件中的规则填写。无关和歧义问题也纳入，以检查误召回。
export const cases = {
  warehouse: [
    ['原单剩余', ['remaining']],
    ['待上架', ['pending']],
    ['原仓选位', ['candidate', 'display']],
    ['U01', ['continue']],
    ['回显', ['display']],
    ['整单确认', ['confirm']],
    recoveryQuestions.warehouse,
    ['计划 100 已经做了 20，账上还能办多少？', ['remaining']],
    ['货架格子被别人占了，我还能给这批货落账吗？', ['confirm']],
    ['半途接着办，没挑具体格子怎么办？', ['continue']],
    ['点开后上一个经办人的名字怎么不见了？', ['display']],
    ['手机可以换绑登录号码吗？', []],
  ],
  purchase: [
    ['收货', ['po-mixed', 'invoice-stock', 'po-return', 'po-return-invoice', 'po-return-test']],
    ['取消', ['po-cancel', 'receipt-cancel', 'invoice-cancel', 'cancel-rollback', 'cancel-rebill-test']],
    ['退货', ['po-return', 'po-return-invoice', 'po-return-test', 'debit-note', 'debit-stock-test']],
    ['库存', ['invoice-stock', 'po-return', 'po-return-invoice', 'receipt-cancel', 'invoice-cancel', 'cancel-rollback', 'debit-note', 'debit-stock-test']],
    ['借项', ['debit-note', 'debit-stock-test', 'cancel-rebill-test']],
    ['暂估', ['provisional', 'cancel-rebill-test']],
    recoveryQuestions.purchase,
    ['作废其中一张后，汇总还算它那份吗？', ['po-cancel']],
    ['箱和件混着填，订单实际拿到多少怎么合起来？', ['po-mixed']],
    ['以前的账冲掉重开，再冲一部分会留多少钱？', ['cancel-rebill-test']],
    ['只冲应付，随后把实物送回去，哪一步动数量？', ['debit-note', 'debit-stock-test']],
    ['年假余额怎么查询？', []],
  ],
};
