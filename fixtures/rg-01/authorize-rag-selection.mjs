// 用当前正式范围修订和已发布的独立评测，登记 RAG 受控选集授权。
// 不写入评测授权，不复用其他基线的报告。输入见 .product-docs/inputs/rag-selection.json。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const entry = resolve(process.argv[2] ?? '');
assert.ok(process.argv[2], '请传入核心 CLI 路径');
const root = process.cwd();
for (const name of Object.keys(process.env)) {
  if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|IMPLICIT_WORK_TREE|PREFIX|QUARANTINE_PATH|CONFIG(?:_.*)?)$/i.test(name)) {
    delete process.env[name];
  }
}
const inputFile = '.product-docs/inputs/rag-selection.json';
const hash = value => createHash('sha256').update(value).digest('hex');

function read(path) {
  return JSON.parse(readFileSync(join(root, path), 'utf8'));
}

function write(path, value) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

function cli(...args) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout || result.stderr);
}

const request = read(inputFile);
const current = cli('knowledge', 'read');
assert.equal(current.status, 'completed', JSON.stringify(current));
assert.ok(current.coverage_reports?.some(report => report.scope === request.scope), '当前修订没有该范围的正式审核报告');
assert.ok(current.scopes?.some(scope => scope.id === request.scope), '当前修订缺少该范围声明');
assert.ok(Array.isArray(current.documents) && current.documents.length, '当前修订没有已采纳读者正文');
const bundleFile = 'docs/knowledge/reliability/' + String(current.revision).padStart(16, '0') + '.json';
assert.ok(existsSync(join(root, bundleFile)), '缺少当前修订的可靠性资料包');
const bundle = read(bundleFile);
assert.equal(bundle.baseline?.digest, current.digest, '可靠性资料包与当前知识修订不一致');
const trust = process.env.ONTOWICK_EVALUATION_TRUST;
assert.ok(trust && isAbsolute(trust) && existsSync(trust), '须配置项目外的当前独立评测授权');
const authority = JSON.parse(readFileSync(trust, 'utf8'));
assert.equal(authority.version, 1);
assert.ok(authority.entries?.some(entry => entry.baseline?.digest === current.digest && entry.baseline?.revision === current.revision),
  '当前评测授权未绑定这一知识修订');

const documents = new Map(current.documents.map(item => [item.id, item]));
for (const item of request.items) {
  const document = documents.get(item.document);
  assert.ok(document, '授权正文尚未随当前修订发布：' + item.document);
  assert.equal(item.sha256, hash(document.markdown), '授权正文摘要与已采纳 Markdown 不一致');
  assert.equal(item.decision?.bundleDigest, bundle.digest, '交付决定须引用当前可靠性资料包');
}

const binding = {
  scope: request.scope, role: request.role, purpose: request.purpose, language: request.language,
  product_version: request.product_version, revision: current.revision, valid_at: request.valid_at, known_at: request.known_at,
};
write('.product-docs/inputs/select.json', { ...binding, targets: request.targets });
write('.product-docs/selection-grants-v2.json', {
  version: 2, grants: [{ ...binding, digest: current.digest, records: request.records, items: request.items }],
});
if (request.distribution) {
  write('.product-docs/rag-distribution.json', {
    version: 1, knowledge_digest: current.digest, ...request.distribution,
  });
}
console.log(JSON.stringify({ status: 'authorized', revision: current.revision, digest: current.digest, scope: request.scope }));
