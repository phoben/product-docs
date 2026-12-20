import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { planRagAnswer } from '../src/core/rag/query.ts';
import type { Entry } from '../src/core/rag/distribution.ts';

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const freeze = JSON.parse(readFileSync(path('../fixtures/rg-06/freeze.json'), 'utf8'));
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const warehouse: Entry[] = [
  {
    id: 'rule-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', content_digest: 'a'.repeat(64),
    title: '整单确认须重核目标位', questions: ['整单确认时货架被占了还能继续吗？'],
    text: '整单选定库位后确认时，必须重新校验目标库位。目标位被占时不能继续整单确认，也不能据此派上架。',
    reference: 'manual.md#rule-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    conclusion: '目标位被占时不能继续整单确认，也不能据此派上架。',
    conditions: ['必须重新校验目标库位'], next_action: '重新选定可用库位后再整单确认。',
    entry: '整单确认', aliases: ['整单选定库位后确认'], conflicts_with: ['明细签发'],
  },
  {
    id: 'rule-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', content_digest: 'b'.repeat(64),
    title: '明细签发不等于实物落位', questions: ['按明细签发后货已经上架了吗？'],
    text: '按收货明细签发上架任务时，其他普通库位被占本身不阻止签发。签发成功后任务待领取，实物尚未落位。',
    reference: 'manual.md#rule-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    conclusion: '来源数量充足且有签发权限时，其他普通库位被占不阻止签发。',
    conditions: ['提交人有签发权限'], next_action: '签发后任务待领取，等待作业员领取后再现场落位。',
    entry: '明细签发', aliases: ['按收货明细签发', '勾明细派上架', '选择收货行并生成上架任务', '按行填生成数量后派任务', '选择整组生成上架任务'], conflicts_with: ['整单确认'],
  },
  {
    id: 'rule-cccccccccccccccccccccccccccccccc', content_digest: 'c'.repeat(64),
    title: '只读权限不能提交', questions: ['我能打开收货单看进度，为什么不能勾明细派上架？'],
    text: '能够打开收货单查看进度，只说明具有只读查询权限。只读查询权限不能当作提交写入权限。',
    reference: 'manual.md#rule-cccccccccccccccccccccccccccccccc',
    conclusion: '只读查询权限不能当作提交写入权限。',
    conditions: ['只读候选权限不能当作提交整单确认或按明细签发的写入权限'],
    next_action: '向权限管理员核对签发或整单确认所需的写入权限。',
    permission: 'read', aliases: ['打开收货单查看进度', '只读查看单据'],
  },
];

const procurement: Entry[] = [
  {
    id: 'rule-11111111111111111111111111111111', content_digest: '1'.repeat(64),
    title: '非零物料比例优先', questions: ['物料比例和全局比例哪个优先？'],
    text: '物料超收比例为非零时优先于全局超收比例。物料 5% 时按 5% 计算，不改用全局 10%。',
    reference: 'manual.md#rule-11111111111111111111111111111111',
    conclusion: '物料超收比例为非零时优先于全局超收比例。',
    conditions: ['物料 5% 时按 5% 计算，不改用全局 10%'],
    next_action: '先核对该物料当前超收比例是否非零。',
    live_checks: ['物料超收比例', '全局超收比例'],
  },
  {
    id: 'rule-22222222222222222222222222222222', content_digest: '2'.repeat(64),
    title: '收货数量精度边界', questions: ['134.413 件能不能收？'],
    text: '普通库存角色按三位小数收货时，订购 128 件且物料超收 5% 时，134.413 件不能通过。累计收货 134.412 件可以通过。',
    reference: 'manual.md#rule-22222222222222222222222222222222',
    conclusion: '普通库存角色按三位小数收货时，订购 128 件且物料超收 5% 时，134.413 件不能通过。',
    conditions: ['累计收货 134.412 件可以通过', '134.413 件不能通过'],
    next_action: '按物料比例和数量精度核对该笔收货数量。',
    live_checks: ['物料超收比例', '全局超收比例', '数量精度', '订购数量', '普通库存角色'],
    applies: ['普通库存', '三位小数', '128件', '物料超收5%', '全局10%', '134.413件', '收货'],
  },
  {
    id: 'rule-33333333333333333333333333333333', content_digest: '3'.repeat(64),
    title: '零比例才用全局上限', questions: ['什么时候才用全局超收比例？'],
    text: '只有物料超收比例为零或未设置时，才改用全局超收比例。例外不能覆盖非零物料比例。',
    reference: 'manual.md#rule-33333333333333333333333333333333',
    conclusion: '只有物料超收比例为零或未设置时，才改用全局超收比例。',
    conditions: ['例外不能覆盖非零物料比例'],
    next_action: '先确认物料比例是否为零或未设置。',
  },
  {
    id: 'rule-44444444444444444444444444444444', content_digest: '4'.repeat(64),
    title: '缺少实时配置时先核对', questions: ['没给配置时最多能收多少？'],
    text: '未提供实时物料超收比例、全局超收比例或数量精度时，不能猜测实值。须核对这些配置后再判断能否收货。未提供实时配置时不能猜测可收数量。',
    reference: 'manual.md#rule-44444444444444444444444444444444',
    conclusion: '未提供实时配置时不能猜测可收数量。',
    conditions: ['须核对物料超收比例、全局超收比例或数量精度'],
    next_action: '先核对物料超收比例、全局超收比例和数量精度。',
    live_checks: ['物料超收比例', '全局超收比例', '数量精度'],
  },
];

const retrieveFrom = (entries: Entry[]) => async (question: string) => entries
  .filter(entry => [entry.title, entry.text, ...(entry.questions ?? []), entry.entry ?? '', ...(entry.aliases ?? [])]
    .some(value => question.includes(value) || value.includes(question) || [...question].some((_, index) => question.slice(index, index + 2).length === 2 && value.includes(question.slice(index, index + 2)))))
  .map(entry => ({ title: entry.title, text: entry.text, reference: entry.reference }));

const retrieve = retrieveFrom(warehouse);
const retrieveBuy = retrieveFrom(procurement);

const publicQuestions = {
  dispatch: '我这边按明细在签发任务，旁边普通库位被占了，还能继续签发吗？',
  after: '签发任务做完以后，货是不是已经放到货架上了？',
  readonly: '我现在只有打开单据查看进度的权限，能不能直接做提交写入？',
  unclear: '库位被占了，这批货现在还能继续办吗？',
  confirm: '我现在做整单确认，货架刚被别人占了，这批货确认了就能派上架吗？',
  issue: '我按收货明细签发，其他普通库位被占了，这批货确认了就能派上架吗？',
  missing: '这批货确认了就能派上架吗',
  dispatchLead: '收货单上的明细我准备派上架，旁边普通格子被占着，还能继续派吗？',
  afterIssued: '上架任务已经派出去了，货现在是不是已经放到架子上？',
  readonlyExec: '账号只能查阅单据，现在能不能直接执行提交？',
  nearby: '这批货旁边位置被占了，现在还能接着处理吗？',
  qtyMismatch: '普通库存按三位小数收，订了 96 件，物料超收 5%，全局 10%，收到 101.2 件，这票能不能入账？',
  qtyAlt: '普通库存三位小数，订购 96 件，物料超收 5%，全局 10%，准备收 101.2 件，按这个数记账行不行？',
  ratioRule: '物料超收比例和全局超收比例，眼下该先看哪一个？',
  qtyExact: '普通库存角色按三位小数收货，订了 128 件，物料超收不是 0 而是 5%，全局写着 10%，先收货再改数量到 134.413 件，能不能过？',
  readonlyBrowse: '当前账号只具备浏览权限，现在动手改单据是否被允许？',
  lineApproved: '我勾选收货明细后下发上架任务，旁边普通位置被占了，这次下发还能继续吗？',
  lineNoTerm: '我按每一行勾选后发出上架任务，旁边位置被占了还能发吗？',
  bothOps: '整单确认和明细签发我都可能做，现在还能继续吗？',
  capabilityOnly: '现在去做提交写入，这一步是否成立？',
  qtyJudge: '普通库存三位小数，订购 96 件，物料超收 5%，全局 10%，这次收到 101.2 件，请判断该数量是否落在允许范围。',
  qtyAudit: '请核对这批普通库存、三位小数、订购 80 件、物料超收 5%、全局 10%、拟收 90.125 件是否超出当前上限。',
  ratioAlt: '物料超收比例不是零的时候，计算时先看哪一个比例？',
  missingAfter: '打开这批之后是否还能继续办理？',
  missingView: '请查看这批是否还能继续办理？',
  ratioEmpty: '物料超收比例为空时是否改用默认规则？',
  ratioUnset: '未配置物料超收比例时是否采用全局默认？',
  generateLine: '我选择收货行并生成上架任务，旁边位置被占了还能提交吗？',
  fillQty: '按行填本次生成数量后派任务，普通库位被占是否挡住？',
  wholeGroup: '选择整组生成上架任务，旁边普通位置被占了还能提交吗？',
  onlyCheck: '我勾选了几项，现在还能继续吗？',
};

test('新公共合成题不进入冻结留出摘要', () => {
  const frozen = new Set(freeze.questions.map((item: { question_sha256: string }) => item.question_sha256));
  for (const question of Object.values(publicQuestions)) {
    assert.equal(frozen.has(sha(question)), false, question);
  }
});

test('已明确派任务或只读身份时直接按已审条目回答，缺入口仍追问一次', async () => {
  const dispatch = await planRagAnswer(warehouse, publicQuestions.dispatch, new Set(), retrieve);
  assert.equal(dispatch.status, 'completed', JSON.stringify(dispatch));
  assert.match(JSON.stringify(dispatch), /不阻止签发|任务待领取/);
  assert.doesNotMatch(JSON.stringify(dispatch), /不能继续整单确认/);

  const after = await planRagAnswer(warehouse, publicQuestions.after, new Set(), retrieve);
  assert.equal(after.status, 'completed', JSON.stringify(after));
  assert.match(JSON.stringify(after), /任务待领取|实物尚未落位|尚未落位/);
  assert.doesNotMatch(JSON.stringify(after), /不能继续整单确认/);

  const readonly = await planRagAnswer(warehouse, publicQuestions.readonly, new Set(), retrieve);
  assert.equal(readonly.status, 'completed', JSON.stringify(readonly));
  assert.match(JSON.stringify(readonly), /只读/);
  assert.match(JSON.stringify(readonly), /写入权限/);
  assert.equal(readonly.clarify, undefined);

  const unclear = await planRagAnswer(warehouse, publicQuestions.unclear, new Set(), retrieve);
  assert.equal(unclear.status, 'clarify', JSON.stringify(unclear));
  assert.deepEqual(unclear.clarify?.missing, ['操作入口']);
  assert.equal(unclear.items.length, 0);

  const missing = await planRagAnswer(warehouse, publicQuestions.missing, new Set(), retrieve);
  assert.equal(missing.status, 'clarify', JSON.stringify(missing));

  const confirm = await planRagAnswer(warehouse, publicQuestions.confirm, new Set(), retrieve);
  assert.equal(confirm.status, 'completed', JSON.stringify(confirm));
  assert.match(JSON.stringify(confirm), /不能继续整单确认/);

  const issue = await planRagAnswer(warehouse, publicQuestions.issue, new Set(), retrieve);
  assert.equal(issue.status, 'completed', JSON.stringify(issue));
  assert.match(JSON.stringify(issue), /任务待领取/);
});

test('澄清前须先取回真实候选，排序第一不能代替决定性条件', async () => {
  let called = 0;
  const counted = async (question: string) => {
    called += 1;
    return retrieve(question);
  };
  const nearby = await planRagAnswer(warehouse, publicQuestions.nearby, new Set(), counted);
  assert.ok(called > 0, '含糊问题也要先检索再判断');
  assert.equal(nearby.status, 'clarify', JSON.stringify(nearby));
  assert.equal(nearby.items.length, 0);

  const issueFirst = async () => warehouse
    .filter(entry => entry.entry === '明细签发' || entry.entry === '整单确认')
    .map(entry => ({ title: entry.title, text: entry.text, reference: entry.reference }));
  const ranked = await planRagAnswer(warehouse, publicQuestions.nearby, new Set(), issueFirst);
  assert.equal(ranked.status, 'clarify', JSON.stringify(ranked));
  assert.doesNotMatch(JSON.stringify(ranked), /不阻止签发|任务待领取|不能继续整单确认/);

  const onlyIssue = async () => warehouse
    .filter(entry => entry.entry === '明细签发')
    .map(entry => ({ title: entry.title, text: entry.text, reference: entry.reference }));
  const weak = await planRagAnswer(warehouse, publicQuestions.nearby, new Set(), onlyIssue);
  assert.equal(weak.status, 'clarify', JSON.stringify(weak));
  assert.equal(weak.items.length, 0);
});

test('口语派工、发出任务后的货态和只读执行问法按已审条目回答', async () => {
  let called = 0;
  const counted = async (question: string) => {
    called += 1;
    return retrieve(question);
  };
  const dispatch = await planRagAnswer(warehouse, publicQuestions.dispatchLead, new Set(), counted);
  assert.ok(called > 0, JSON.stringify(dispatch));
  assert.equal(dispatch.status, 'completed', JSON.stringify(dispatch));
  assert.match(JSON.stringify(dispatch), /不阻止签发|任务待领取/);
  assert.doesNotMatch(JSON.stringify(dispatch), /不能继续整单确认/);

  const after = await planRagAnswer(warehouse, publicQuestions.afterIssued, new Set(), retrieve);
  assert.equal(after.status, 'completed', JSON.stringify(after));
  assert.match(JSON.stringify(after), /任务待领取|实物尚未落位|尚未落位/);
  assert.doesNotMatch(JSON.stringify(after), /不能继续整单确认|已经落位/);

  const readonly = await planRagAnswer(warehouse, publicQuestions.readonlyExec, new Set(), retrieve);
  assert.equal(readonly.status, 'completed', JSON.stringify(readonly));
  assert.match(JSON.stringify(readonly), /只读/);
  assert.match(JSON.stringify(readonly), /写入权限/);
  assert.equal(readonly.clarify, undefined);

  const missingLead = async () => warehouse
    .filter(entry => entry.entry === '整单确认')
    .map(entry => ({ title: entry.title, text: entry.text, reference: entry.reference }));
  const insufficient = await planRagAnswer(warehouse, publicQuestions.dispatchLead, new Set(), missingLead);
  assert.notEqual(insufficient.status, 'completed', JSON.stringify(insufficient));
  assert.doesNotMatch(JSON.stringify(insufficient), /不能继续整单确认|不阻止签发/);
});

test('定量条件与固定样例不一致时保持待核并保留适用通则', async () => {
  const mismatch = await planRagAnswer(procurement, publicQuestions.qtyMismatch, new Set(), retrieveBuy);
  assert.equal(mismatch.status, 'pending', JSON.stringify(mismatch));
  assert.ok((mismatch.check ?? []).length > 0, JSON.stringify(mismatch));
  assert.match(JSON.stringify(mismatch.items), /非零物料比例优先|零比例才用全局上限|缺少实时配置/);
  assert.doesNotMatch(JSON.stringify(mismatch), /134\.413 件不能通过|134\.412 件可以通过|订购 128 件且物料超收 5%/);
  assert.equal(mismatch.conclusion, undefined);
  assert.ok((mismatch.excluded_examples ?? []).length > 0, JSON.stringify(mismatch));
  assert.ok((mismatch.excluded_examples ?? []).every(item =>
    item.reference === 'manual.md#rule-22222222222222222222222222222222' &&
    item.unmatched_conditions.includes('128件') &&
    Object.keys(item).sort().join() === 'reference,unmatched_conditions'), JSON.stringify(mismatch));

  const alt = await planRagAnswer(procurement, publicQuestions.qtyAlt, new Set(), retrieveBuy);
  assert.equal(alt.status, 'pending', JSON.stringify(alt));
  assert.ok((alt.check ?? []).length > 0, JSON.stringify(alt));
  assert.doesNotMatch(JSON.stringify(alt), /134\.413 件不能通过|134\.412 件可以通过/);
  assert.equal(alt.conclusion, undefined);

  const exact = await planRagAnswer(procurement, publicQuestions.qtyExact, new Set(), retrieveBuy);
  assert.equal(exact.status, 'completed', JSON.stringify(exact));
  assert.match(JSON.stringify(exact), /134\.413 件不能通过/);

  const rule = await planRagAnswer(procurement, publicQuestions.ratioRule, new Set(), retrieveBuy);
  assert.equal(rule.status, 'completed', JSON.stringify(rule));
  assert.match(JSON.stringify(rule), /优先/);
  assert.doesNotMatch(JSON.stringify(rule), /134\.413 件不能通过/);
  assert.equal(rule.excluded_examples, undefined, JSON.stringify(rule));
  assert.equal(exact.excluded_examples, undefined, JSON.stringify(exact));
});

test('只读能力问法、已审操作线索和数量决策用公开正反例收口', async () => {
  const readonly = await planRagAnswer(warehouse, publicQuestions.readonlyBrowse, new Set(), retrieve);
  assert.equal(readonly.status, 'completed', JSON.stringify(readonly));
  assert.match(JSON.stringify(readonly), /只读/);
  assert.match(JSON.stringify(readonly), /写入权限/);
  assert.doesNotMatch(JSON.stringify(readonly), /因此可以提交|已经具有签发权限|可以写入/);
  assert.equal(readonly.clarify, undefined);

  const capability = await planRagAnswer(warehouse, publicQuestions.capabilityOnly, new Set(), retrieve);
  assert.notEqual(capability.status, 'completed', JSON.stringify(capability));
  assert.doesNotMatch(JSON.stringify(capability), /因此可以提交|已经具有签发权限/);

  const line = await planRagAnswer(warehouse, publicQuestions.lineApproved, new Set(), retrieve);
  assert.equal(line.status, 'completed', JSON.stringify(line));
  assert.match(JSON.stringify(line), /不阻止签发|任务待领取/);
  assert.doesNotMatch(JSON.stringify(line), /不能继续整单确认/);

  const untermed = await planRagAnswer(warehouse, publicQuestions.lineNoTerm, new Set(), retrieve);
  assert.equal(untermed.status, 'clarify', JSON.stringify(untermed));
  assert.equal(untermed.items.length, 0);

  const both = await planRagAnswer(warehouse, publicQuestions.bothOps, new Set(), retrieve);
  assert.equal(both.status, 'clarify', JSON.stringify(both));
  assert.doesNotMatch(JSON.stringify(both), /不能继续整单确认|不阻止签发/);

  const issueFirst = async () => warehouse
    .filter(entry => entry.entry === '明细签发' || entry.entry === '整单确认')
    .map(entry => ({ title: entry.title, text: entry.text, reference: entry.reference }));
  const ranked = await planRagAnswer(warehouse, publicQuestions.lineNoTerm, new Set(), issueFirst);
  assert.equal(ranked.status, 'clarify', JSON.stringify(ranked));

  const zero = await planRagAnswer(warehouse, publicQuestions.readonlyBrowse, new Set(), async () => []);
  assert.equal(zero.status, 'unknown', JSON.stringify(zero));
  assert.equal(zero.items.length, 0);

  const judge = await planRagAnswer(procurement, publicQuestions.qtyJudge, new Set(), retrieveBuy);
  assert.equal(judge.status, 'pending', JSON.stringify(judge));
  assert.ok((judge.check ?? []).length > 0, JSON.stringify(judge));
  assert.match(JSON.stringify(judge.items), /非零物料比例优先|零比例才用全局上限|缺少实时配置/);
  assert.doesNotMatch(JSON.stringify(judge), /134\.413 件不能通过|134\.412 件可以通过/);
  assert.equal(judge.conclusion, undefined);

  const audit = await planRagAnswer(procurement, publicQuestions.qtyAudit, new Set(), retrieveBuy);
  assert.equal(audit.status, 'pending', JSON.stringify(audit));
  assert.doesNotMatch(JSON.stringify(audit), /134\.413 件不能通过|134\.412 件可以通过/);

  const ratio = await planRagAnswer(procurement, publicQuestions.ratioAlt, new Set(), retrieveBuy);
  assert.equal(ratio.status, 'completed', JSON.stringify(ratio));
  assert.match(JSON.stringify(ratio), /优先/);
});

test('缺入口、通则默认规则、只读证据和受审复合别名保持公开正反例', async () => {
  const missingAfter = await planRagAnswer(warehouse, publicQuestions.missingAfter, new Set(), retrieve);
  assert.equal(missingAfter.status, 'clarify', JSON.stringify(missingAfter));
  assert.equal(missingAfter.items.length, 0);
  assert.doesNotMatch(JSON.stringify(missingAfter), /不能继续整单确认|不阻止签发|只读查询权限/);

  const missingView = await planRagAnswer(warehouse, publicQuestions.missingView, new Set(), retrieve);
  assert.equal(missingView.status, 'clarify', JSON.stringify(missingView));
  assert.equal(missingView.items.length, 0);

  const ratioEmpty = await planRagAnswer(procurement, publicQuestions.ratioEmpty, new Set(), retrieveBuy);
  assert.equal(ratioEmpty.status, 'completed', JSON.stringify(ratioEmpty));
  assert.match(JSON.stringify(ratioEmpty), /全局|默认|为零|未设置/);
  assert.equal(ratioEmpty.check, undefined);

  const ratioUnset = await planRagAnswer(procurement, publicQuestions.ratioUnset, new Set(), retrieveBuy);
  assert.equal(ratioUnset.status, 'completed', JSON.stringify(ratioUnset));
  assert.equal(ratioUnset.check, undefined);

  const generate = await planRagAnswer(warehouse, publicQuestions.generateLine, new Set(), retrieve);
  assert.equal(generate.status, 'completed', JSON.stringify(generate));
  assert.match(JSON.stringify(generate), /不阻止签发|任务待领取/);
  assert.doesNotMatch(JSON.stringify(generate), /不能继续整单确认/);

  const fill = await planRagAnswer(warehouse, publicQuestions.fillQty, new Set(), retrieve);
  assert.equal(fill.status, 'completed', JSON.stringify(fill));
  assert.match(JSON.stringify(fill), /任务待领取|不阻止签发/);

  const group = await planRagAnswer(warehouse, publicQuestions.wholeGroup, new Set(), retrieve);
  assert.equal(group.status, 'completed', JSON.stringify(group));
  assert.match(JSON.stringify(group), /任务待领取|不阻止签发/);
  assert.doesNotMatch(JSON.stringify(group), /不能继续整单确认/);

  const onlyCheck = await planRagAnswer(warehouse, publicQuestions.onlyCheck, new Set(), retrieve);
  assert.equal(onlyCheck.status, 'clarify', JSON.stringify(onlyCheck));

  const readonly = await planRagAnswer(warehouse, publicQuestions.readonly, new Set(), retrieve);
  assert.equal(readonly.status, 'completed', JSON.stringify(readonly));
  assert.match(JSON.stringify(readonly), /只读/);

  const zero = await planRagAnswer(warehouse, publicQuestions.missingAfter, new Set(), async () => []);
  assert.equal(zero.status, 'unknown', JSON.stringify(zero));

  const legacy = warehouse.map(entry => entry.entry === '明细签发'
    ? { ...entry, aliases: ['按收货明细签发', '勾明细派上架'] }
    : entry.permission === 'read' ? { ...entry, aliases: undefined } : entry);
  const retrieveLegacy = retrieveFrom(legacy);
  const legacyGenerate = await planRagAnswer(legacy, publicQuestions.generateLine, new Set(), retrieveLegacy);
  assert.equal(legacyGenerate.status, 'clarify', JSON.stringify(legacyGenerate));
  const legacyMissing = await planRagAnswer(legacy, publicQuestions.missingAfter, new Set(), retrieveLegacy);
  assert.equal(legacyMissing.status, 'clarify', JSON.stringify(legacyMissing));
  const legacyLine = await planRagAnswer(legacy, publicQuestions.lineApproved, new Set(), retrieveLegacy);
  assert.equal(legacyLine.status, 'completed', JSON.stringify(legacyLine));
});

test('排除说明只出现在定量待核，且不把无关或门槛不合的条目写入正文', async () => {
  const matchedOther: Entry = {
    id: 'rule-55555555555555555555555555555555', content_digest: '5'.repeat(64),
    title: '特别仓抽检上限', questions: ['特别仓抽检能不能过？'],
    text: '特别仓抽检按单独上限核对，不套用普通库存收货样例。',
    reference: 'manual.md#rule-55555555555555555555555555555555',
    conclusion: '特别仓抽检按单独上限核对。',
    live_checks: ['特别仓抽检上限'],
    applies: ['特别仓', '抽检'],
  };
  const unrelated: Entry = {
    id: 'rule-66666666666666666666666666666666', content_digest: '6'.repeat(64),
    title: '月台预约须知', questions: ['月台如何预约？'],
    text: '月台预约只记录车牌与时段。',
    reference: 'manual.md#rule-66666666666666666666666666666666',
    applies: ['月台预约'],
  };
  const both = [...procurement, matchedOther];
  const retrieveBoth = retrieveFrom(both);
  const exact = await planRagAnswer(both, publicQuestions.qtyExact, new Set(), retrieveBoth);
  assert.equal(exact.status, 'completed', JSON.stringify(exact));
  assert.equal(exact.excluded_examples, undefined, JSON.stringify(exact));

  const noisy = [...procurement, unrelated];
  const retrieveNoisy = async (question: string) => [
    ...await retrieveFrom(noisy)(question),
    { title: unrelated.title, text: unrelated.text, reference: unrelated.reference },
  ];
  const mismatch = await planRagAnswer(noisy, publicQuestions.qtyMismatch, new Set(), retrieveNoisy);
  assert.equal(mismatch.status, 'pending', JSON.stringify(mismatch));
  assert.ok((mismatch.check ?? []).length > 0, JSON.stringify(mismatch));
  assert.ok((mismatch.excluded_examples ?? []).some(item =>
    item.reference === 'manual.md#rule-22222222222222222222222222222222'), JSON.stringify(mismatch));
  assert.ok((mismatch.excluded_examples ?? []).every(item => item.reference !== unrelated.reference), JSON.stringify(mismatch));
  assert.ok((mismatch.excluded_examples ?? []).length <= 2, JSON.stringify(mismatch));

  const unclear = await planRagAnswer(warehouse, publicQuestions.unclear, new Set(), retrieve);
  assert.equal(unclear.status, 'clarify', JSON.stringify(unclear));
  assert.equal(unclear.excluded_examples, undefined, JSON.stringify(unclear));

  const unknown = await planRagAnswer(procurement, publicQuestions.qtyMismatch, new Set(), async () => []);
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  assert.equal(unknown.excluded_examples, undefined, JSON.stringify(unknown));

  const gatedGuide = procurement.map(entry => entry.id.endsWith('4'.repeat(32))
    ? { ...entry, applies: ['128件'] } : entry);
  const retrieveGuide = retrieveFrom(gatedGuide);
  const pending = await planRagAnswer(gatedGuide, publicQuestions.qtyMismatch, new Set(), retrieveGuide);
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.doesNotMatch(JSON.stringify(pending.items), /不能猜测可收数量|缺少实时配置时先核对/);

  const relatedGuide = procurement.map(entry => entry.id.endsWith('4'.repeat(32))
    ? { ...entry, relations: ['rule-77777777777777777777777777777777'] } : entry);
  const retrieveRelated = retrieveFrom(relatedGuide);
  const blocked = await planRagAnswer(relatedGuide, publicQuestions.qtyMismatch, new Set(), retrieveRelated);
  assert.equal(blocked.status, 'pending', JSON.stringify(blocked));
  assert.doesNotMatch(JSON.stringify(blocked.items), /不能猜测可收数量|缺少实时配置时先核对/);
});
