import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { openQuery } from 'product-docs-workspace/sdk';

const root = process.argv[2];
if (!root) throw new Error('请传入已准备好的仓储样例目录');

// 这是固定样例的授权清单。实际应用由宿主按已验证的身份和当前权限取得对象修订。
const records = [
  { id: 'action_03dd3207-61ea-4af9-b21d-73f31538435d', revision: 1 },
  { id: 'evidence_103aac56-8303-4128-adca-d1c19861c864', revision: 1 },
  { id: 'claim_eb128569-8afa-4d77-8fea-d6f47126a08f', revision: 1 },
];
const client = await openQuery({
  root: resolve(root),
  authorization: { subject: '仓储样例读者', permissionVersion: 'sample-1', records, cursorKey: randomBytes(32) },
});
try {
  const result = await client.query({
    text: 'wms:max_overage',
    time: { valid_at: '2026-12-10T00:00:00Z', known_at: '2026-12-06T00:00:00Z' },
    receipt: {
      conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage' },
      ordered: '100', received: '0', incoming: '106', unit: 'piece',
    },
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'blocked') process.exitCode = 1;
} finally {
  await client.close();
}
