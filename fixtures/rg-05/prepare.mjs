// 生成 RG-05 合成仓储或采购项目，供口语查询与澄清回归使用。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import warehouse from './warehouse.json' with { type: 'json' };

const [entry, kind, projectName] = process.argv.slice(2);
if (!entry || !kind || !projectName) throw new Error('请传入核心 CLI、场景和项目名');
if (kind !== 'warehouse' && kind !== 'erpnext') throw new Error('场景只能是 warehouse 或 erpnext');

const workspace = mkdtempSync(join(tmpdir(), 'RG05-'));
const project = join(workspace, 'core-project');
const sha = value => createHash('sha256').update(value).digest('hex');
const agreement = readFileSync(new URL('./agreement.md', import.meta.url));
const knowledge = structuredClone(warehouse);
knowledge.project_id = 'project_' + sha(projectName).slice(0, 8) + '-e258-4937-9bee-da9d4aaa0bb9';
knowledge.records[1].sha256 = sha(agreement);
const claims = knowledge.records.filter(record => record.kind === 'claim');
const block = text => '<!-- product-docs:begin body -->\n' + text + '\n<!-- product-docs:end body -->\n';

const warehouseTexts = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': block('整单选定库位后确认时，必须重新校验目标库位。目标位已被占用或存在预占时，不能继续整单确认，也不能据此派上架。目标位被占时不能继续整单确认，也不能据此派上架。目标位已被占用或存在预占时不能继续整单确认。重新选定可用库位后再整单确认。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': block('按收货明细签发上架任务时，若本仓来源数量仍充足且提交人有签发权限，其他普通库位被占本身不阻止签发。签发成功后任务待领取，实物尚未落位。来源数量充足且有签发权限时，其他普通库位被占不阻止签发。本仓来源数量仍充足。提交人有签发权限。签发后任务待领取，等待作业员领取后再现场落位。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': block('能够打开收货单查看进度，只说明具有只读查询权限。只读候选权限不能当作提交整单确认或按明细签发的写入权限。只读查询权限不能当作提交写入权限。向权限管理员核对签发或整单确认所需的写入权限。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0004': block('整单确认前必须核对目标库位没有预占。预占未解除时不能完成整单确认。必须核对目标库位没有预占。先解除或避开预占，再整单确认。内部扣留说明不得向读者展开。'),
};
const erpnextTexts = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': block('固定公开样例中，物料超收比例为非零时优先于全局超收比例。物料 5% 时按 5% 计算，不改用全局 10%。物料超收比例为非零时优先于全局超收比例。先核对该物料当前超收比例是否非零。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': block('固定公开样例使用普通库存角色，数量按三位小数收货。订购 128 件且物料超收 5%、全局 10% 时，累计收货 134.412 件可以通过，134.413 件不能通过。判断时保留原问中的数字、单位、否定词和操作顺序。普通库存角色按三位小数收货时，订购 128 件且物料超收 5% 时，134.413 件不能通过。按物料比例和数量精度核对该笔收货数量。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': block('只有物料超收比例为零或未设置时，才改用全局超收比例。例外不能覆盖非零物料比例。先确认物料比例是否为零或未设置。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0004': block('未提供实时物料超收比例、全局超收比例或数量精度时，不能猜测实值。须核对这些配置后再判断能否收货。未提供实时配置时不能猜测可收数量。须核对物料超收比例、全局超收比例或数量精度。先核对物料超收比例、全局超收比例和数量精度。'),
};
const texts = kind === 'warehouse' ? warehouseTexts : erpnextTexts;
const documents = claims.map((claim, index) => ({
  id: 'rule-' + (index + 1), draft_path: null, proposed: texts[claim.id],
}));
const binding = { scope: kind === 'warehouse' ? 'receiving' : 'buying', role: kind === 'warehouse' ? '仓管员' : '采购员',
  purpose: 'training', language: 'zh-CN', product_version: '2026.12',
  revision: 1, valid_at: '2026-12-12T11:00:00Z', known_at: '2026-12-12T11:00:00Z' };

function write(file, value) {
  const path = join(project, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2));
}

function run(...args) {
  const result = spawnSync(process.execPath, [resolve(entry), ...args, '--json'], { cwd: project, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

write('agreement.md', agreement);
write('.product-docs/inputs/knowledge.json', { ...knowledge, submission_id: kind,
  scopes: [{ id: binding.scope, inventory_revision: 'v1', sources: { 'warehouse-agreement': '2' }, completeness: 'complete', pending: [] }],
  dependencies: [], documents,
});
run('knowledge', 'submit');
const accepted = run('knowledge', 'publish', kind);
write('.product-docs/selection-grants.json', { grants: [{ ...binding, digest: accepted.digest,
  records: knowledge.records.map(({ id, revision }) => ({ id, revision })),
  items: claims.map((claim, index) => ({
    target: claim.id, questions: ['Q-0' + (index + 1)], document: 'rule-' + (index + 1),
    sha256: sha(texts[claim.id]), images: [],
  })),
}] });
write('.product-docs/inputs/select.json', { ...binding, targets: claims.map((_, index) => 'Q-0' + (index + 1)) });
console.log(JSON.stringify({
  project, workspace, revision: accepted.revision, digest: accepted.digest, project_name: projectName,
  role: binding.role, scope: binding.scope, claims: claims.map(claim => claim.id), texts,
}));
