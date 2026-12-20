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
    entry: '明细签发', aliases: ['按收货明细签发', '勾明细派上架'], conflicts_with: ['整单确认'],
  },
  {
    id: 'rule-cccccccccccccccccccccccccccccccc', content_digest: 'c'.repeat(64),
    title: '只读权限不能提交', questions: ['我能打开收货单看进度，为什么不能勾明细派上架？'],
    text: '能够打开收货单查看进度，只说明具有只读查询权限。只读查询权限不能当作提交写入权限。',
    reference: 'manual.md#rule-cccccccccccccccccccccccccccccccc',
    conclusion: '只读查询权限不能当作提交写入权限。',
    conditions: ['只读候选权限不能当作提交整单确认或按明细签发的写入权限'],
    next_action: '向权限管理员核对签发或整单确认所需的写入权限。',
    permission: 'read',
  },
];

const retrieve = async (question: string) => warehouse
  .filter(entry => [entry.title, entry.text, ...(entry.questions ?? []), entry.entry ?? '', ...(entry.aliases ?? [])]
    .some(value => question.includes(value) || value.includes(question) || [...question].some((_, index) => question.slice(index, index + 2).length === 2 && value.includes(question.slice(index, index + 2)))))
  .map(entry => ({ title: entry.title, text: entry.text, reference: entry.reference }));

const publicQuestions = {
  dispatch: '我这边按明细在签发任务，旁边普通库位被占了，还能继续签发吗？',
  after: '签发任务做完以后，货是不是已经放到货架上了？',
  readonly: '我现在只有打开单据查看进度的权限，能不能直接做提交写入？',
  unclear: '库位被占了，这批货现在还能继续办吗？',
  confirm: '我现在做整单确认，货架刚被别人占了，这批货确认了就能派上架吗？',
  issue: '我按收货明细签发，其他普通库位被占了，这批货确认了就能派上架吗？',
  missing: '这批货确认了就能派上架吗',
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
