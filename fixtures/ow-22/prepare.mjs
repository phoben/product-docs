// 生成隔离的合成项目和宿主材料目录。输入为构建后的核心 CLI 和验收 PNG。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import warehouse from '../ow-03/warehouse.json' with { type: 'json' };

const [entry, image, selectedDocument] = process.argv.slice(2);
if (!entry || !image) throw new Error('请传入核心 CLI 路径和题目 PNG 路径');
const workspace = mkdtempSync(join(tmpdir(), 'OW22-'));
const project = join(workspace, 'core-project');
const reader = join(workspace, 'skill-project');
const sha = value => createHash('sha256').update(value).digest('hex');
const [action, evidence, claim] = warehouse.records;
const png = readFileSync(resolve(image));
const imagePath = 'docs/knowledge/media/receipt.png';
const binding = { scope: 'receiving', role: '仓管员', purpose: 'training', language: 'zh-CN', product_version: '2026.12',
  revision: 1, valid_at: '2026-12-12T11:00:00Z', known_at: '2026-12-12T11:00:00Z' };
const text = selectedDocument ? readFileSync(resolve(selectedDocument), 'utf8') :
  '普通 A 仓允许超收时，按订单累计数量验收，最多超收 5%，按件向下取整。超出上限时，暂缓确认并联系仓库主管。\n';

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

write('agreement.md', readFileSync(new URL('../ow-03/agreement.md', import.meta.url)));
write(imagePath, png);
write('.product-docs/inputs/knowledge.json', { ...warehouse, submission_id: 'receiving',
  scopes: [{ id: binding.scope, inventory_revision: 'v1', sources: { [evidence.source_id]: evidence.source_version }, completeness: 'complete', pending: [] }],
  dependencies: [], documents: [{ id: 'training', draft_path: null, proposed: text }],
});
run('knowledge', 'submit');
const accepted = run('knowledge', 'publish', 'receiving');
write('.product-docs/selection-grants.json', { grants: [{ ...binding, digest: accepted.digest,
  records: [action, evidence, claim].map(({ id, revision }) => ({ id, revision })),
  items: [{ target: claim.id, questions: ['CQ-01'], document: 'training', sha256: sha(text),
    images: [{ id: 'receipt', path: imagePath, label: '订单和到货信息', sha256: sha(png) }] }],
}] });
write('.product-docs/inputs/select.json', { ...binding, targets: ['CQ-01'] });
if (!selectedDocument) {
  const selected = run('select', 'export');
  cpSync(join(project, selected.reader_directory), reader, { recursive: true });
  const skill = join(reader, '.claude', 'skills', 'ow22-interactive-practice', 'SKILL.md');
  mkdirSync(dirname(skill), { recursive: true });
  cpSync(new URL('./interactive-practice/SKILL.md', import.meta.url), skill);
}
console.log(JSON.stringify({ project, reader, revision: accepted.revision, digest: accepted.digest, image_sha256: sha(png) }));
