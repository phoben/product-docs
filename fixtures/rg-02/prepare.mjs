// 生成含四条合成仓储规则的隔离项目，供增量发布回归使用。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import warehouse from './warehouse.json' with { type: 'json' };

const [entry] = process.argv.slice(2);
if (!entry) throw new Error('请传入核心 CLI 路径');
const workspace = mkdtempSync(join(tmpdir(), 'RG02-'));
const project = join(workspace, 'core-project');
const sha = value => createHash('sha256').update(value).digest('hex');
const agreement = readFileSync(new URL('./agreement.md', import.meta.url));
warehouse.records[1].sha256 = sha(agreement);
const claims = warehouse.records.filter(record => record.kind === 'claim');
const block = text => '<!-- product-docs:begin body -->\n' + text + '\n<!-- product-docs:end body -->\n';
const texts = {
  'claim_eb128569-8afa-4d77-8fea-d6f47126a08f': block('普通 A 仓允许超收时，按订单累计数量验收，最多超收 5%，按件向下取整。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002': block('按收货明细签发上架任务前，必须先选定可用货架位置。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0003': block('累计可收总量按件向下取整，不足一件的尾数不计入可收数量。'),
  'claim_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0004': block('超出上限时暂缓确认，并联系仓库主管复核到货差异。'),
};
const documents = claims.map((claim, index) => ({
  id: 'rule-' + (index + 1), draft_path: null, proposed: texts[claim.id],
}));
const binding = { scope: 'receiving', role: '仓管员', purpose: 'training', language: 'zh-CN', product_version: '2026.12',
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
write('.product-docs/inputs/knowledge.json', { ...warehouse, submission_id: 'receiving',
  scopes: [{ id: binding.scope, inventory_revision: 'v1', sources: { 'warehouse-agreement': '2' }, completeness: 'complete', pending: [] }],
  dependencies: [], documents,
});
run('knowledge', 'submit');
const accepted = run('knowledge', 'publish', 'receiving');
write('.product-docs/selection-grants.json', { grants: [{ ...binding, digest: accepted.digest,
  records: warehouse.records.map(({ id, revision }) => ({ id, revision })),
  items: claims.map((claim, index) => ({
    target: claim.id, questions: ['Q-0' + (index + 1)], document: 'rule-' + (index + 1),
    sha256: sha(texts[claim.id]), images: [],
  })),
}] });
write('.product-docs/inputs/select.json', { ...binding, targets: claims.map((_, index) => 'Q-0' + (index + 1)) });
console.log(JSON.stringify({
  project, revision: accepted.revision, digest: accepted.digest,
  claims: claims.map(claim => claim.id), texts, documents: documents.map(item => item.id),
}));
