import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { openQuery } from 'product-docs-workspace/sdk';

const [project, flag] = process.argv.slice(2);
if (!project) throw new Error('请传入已准备好的仓储样例目录');
const root = resolve(project);
const task = { taskId: 'sample-delivery', goal: '核对普通 A 仓超收上限及目标部署的实际配置' };
const questions = [
  { id: 'LIMIT', text: '普通 A 仓的超收上限是多少？', lookup: 'warehouse-A-overage', purpose: 'development' },
  { id: 'ONLINE', text: '目标部署实际执行这个上限吗？', lookup: 'warehouse-A-overage', purpose: 'runtime' },
];
const input = JSON.stringify({ questions });
const file = resolve(root, '.product-docs/inputs/task-sample-delivery.json');
try { await writeFile(file, input, { flag: 'wx' }); }
catch (error) { if (error.code !== 'EEXIST' || await readFile(file, 'utf8') !== input) throw error; }

// 样例仅授权公开夹具的三个固定对象和上面的任务输入。
const rule = 'claim_eb128569-8afa-4d77-8fea-d6f47126a08f';
const evidence = 'evidence_103aac56-8303-4128-adca-d1c19861c864';
const client = await openQuery({ root, authorization: {
  subject: '仓储样例读者', permissionVersion: 'sample-1', cursorKey: randomBytes(32),
  records: ['action_03dd3207-61ea-4af9-b21d-73f31538435d', rule, evidence].map(id => ({ id, revision: 1 })),
  taskContexts: [{ id: task.taskId, sha256: createHash('sha256').update(input).digest('hex') }],
} });
try {
  const context = await client.context(task);
  if (context.status === 'blocked') throw new Error(JSON.stringify(context));
  const limit = context.questions?.find(question => question.id === 'LIMIT');
  if (limit?.status !== 'hit') throw new Error('样例未找到固定的 A 仓规则');
  // 这份终稿实际引用了普通 A 仓的收货约定。
  const answer = '依据《普通 A 仓收货约定》，累计超收上限为订单数量的 5%。';
  const receipt = { kind: 'answer', answerEvidence: [{ question: 'LIMIT', rules: [{ rule, evidence: [evidence] }] }] };
  const delivery = await client.prepareDelivery(task, receipt);
  if (delivery.status === 'blocked') throw new Error(JSON.stringify(delivery));
  console.log([answer, delivery.required_gap, ...delivery.summary].filter(Boolean).join('\n'));
  if (flag === '--details') console.log(JSON.stringify(await client.deliveryDetails(task, receipt), null, 2));
} finally {
  await client.close();
}
