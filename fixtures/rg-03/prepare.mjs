// 生成带相同业务编号和共同术语的隔离项目，供按项目和岗位查询回归使用。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import warehouse from './warehouse.json' with { type: 'json' };

const [entry, projectName, role, overage] = process.argv.slice(2);
if (!entry || !projectName || !role || !overage) throw new Error('请传入核心 CLI、项目名、岗位和超收上限');
const workspace = mkdtempSync(join(tmpdir(), 'RG03-'));
const project = join(workspace, 'core-project');
const sha = value => createHash('sha256').update(value).digest('hex');
const agreement = readFileSync(new URL('./agreement.md', import.meta.url));
const knowledge = structuredClone(warehouse);
knowledge.project_id = 'project_' + sha(projectName).slice(0, 8) + '-e258-4937-9bee-da9d4aaa0bb9';
knowledge.records[1].sha256 = sha(agreement);
const claims = knowledge.records.filter(record => record.kind === 'claim');
const block = text => '<!-- product-docs:begin body -->\n' + text + '\n<!-- product-docs:end body -->\n';
const clerk = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': block(`普通仓允许超收时，按订单累计数量验收，最多超收 ${overage}%，按件向下取整。`),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': block('按收货明细签发上架任务前，必须先选定可用货架位置。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': block('累计可收总量按件向下取整，不足一件的尾数不计入可收数量。'),
};
const supervisor = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': block(`超收差异须由仓库主管复核后才能确认，普通仓上限仍为最多超收 ${overage}%，按件向下取整。`),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': block('主管签发上架任务前，必须先核对可用货架位置和收货明细。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': block('主管复核时，累计可收总量按件向下取整，不足一件的尾数不计入可收数量。'),
};
const texts = role === '主管' ? supervisor : clerk;
const documents = claims.slice(0, 3).map((claim, index) => ({
  id: 'rule-' + (index + 1), draft_path: null, proposed: texts[claim.id],
}));
const binding = { scope: 'receiving', role, purpose: 'training', language: 'zh-CN', product_version: '2026.12',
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
write('.product-docs/inputs/knowledge.json', { ...knowledge, submission_id: 'receiving',
  scopes: [{ id: binding.scope, inventory_revision: 'v1', sources: { 'warehouse-agreement': '2' }, completeness: 'complete', pending: [] }],
  dependencies: [], documents,
});
run('knowledge', 'submit');
const accepted = run('knowledge', 'publish', 'receiving');
write('.product-docs/selection-grants.json', { grants: [{ ...binding, digest: accepted.digest,
  records: knowledge.records.map(({ id, revision }) => ({ id, revision })),
  items: claims.slice(0, 3).map((claim, index) => ({
    target: claim.id, questions: ['Q-0' + (index + 1)], document: 'rule-' + (index + 1),
    sha256: sha(texts[claim.id]), images: [],
  })),
}] });
write('.product-docs/inputs/select.json', { ...binding, targets: claims.slice(0, 3).map((_, index) => 'Q-0' + (index + 1)) });
console.log(JSON.stringify({
  project, workspace, revision: accepted.revision, digest: accepted.digest, project_name: projectName, role,
  claims: claims.slice(0, 3).map(claim => claim.id), texts,
}));
