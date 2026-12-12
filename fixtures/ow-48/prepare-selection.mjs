import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [entryArg, rootArg] = process.argv.slice(2);
assert.ok(entryArg && rootArg, '请提供构建后的 CLI 和一份尚未修改的桌面验收项目。');
const root = resolve(rootArg);
const entry = resolve(entryArg);
const hash = value => createHash('sha256').update(value).digest('hex');
const input = '.product-docs/inputs/';
const scope = 'usage-ledger';
const target = 'action_3c6cb761-984c-4693-b143-9fc5f592c34d';
const document = 'onboarding-export';
const material = '# 新同事的账本导出练习\n\n在桌面隔离样本中，账本打开时显示「近 7 天」，可切到「今天」。\n'
  + '导出前核对所选项目或分组及日期。样本项目近 7 天合计 110，分组独立导出合计 219，同一分组切到今天后为 110。\n'
  + '这些数字仅供练习。原生保存路径、对外发送和接收未验证。\n';

function cli(exit, ...args) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, exit, result.stdout + result.stderr);
  return JSON.parse(result.stdout || result.stderr);
}

function write(path, value) {
  const out = join(root, path);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.isBuffer(value) ? value : JSON.stringify(value));
}

const current = cli(0, 'knowledge', 'read');
const prior = JSON.parse(readFileSync(join(root, input, 'knowledge.json'), 'utf8'));
const submission = {
  ...prior,
  base_digest: current.digest,
  submission_id: 'ow48-approved-export-material',
  documents: [{ id: document, draft_path: null, proposed: material }],
};
write(input + 'knowledge.json', submission);
assert.equal(cli(0, 'knowledge', 'submit').status, 'prepared');
const fixed = cli(0, 'knowledge', 'publish', submission.submission_id);
const imagePath = 'docs/knowledge/media/日期范围.png';
const image = readFileSync(new URL('../../docs/validation/OW-45-windows/today.png', import.meta.url));
write(imagePath, image);
const binding = {
  scope, role: '新同事', purpose: 'training', language: 'zh-CN', product_version: '1.0.15',
  revision: fixed.revision, valid_at: '2026-12-12T16:00:00Z', known_at: '2026-12-12T16:00:00Z',
};
write('.product-docs/selection-grants.json', {
  grants: [{ ...binding, digest: fixed.digest, records: [{ id: target, revision: 1 }],
    items: [{ target, document, sha256: hash(material),
      images: [{ id: 'today-range', label: '账本日期范围', path: imagePath, sha256: hash(image) }] }] }],
});
write(input + 'select.json', { ...binding, role: '外部读者', targets: [target] });
assert.equal(cli(1, 'select').code, 'SELECTION_NOT_AUTHORIZED');
write(input + 'select.json', { ...binding, targets: [target] });
assert.equal(cli(0, 'select').status, 'completed');
console.log(JSON.stringify({ revision: fixed.revision, digest: fixed.digest, image_sha256: hash(image) }));
