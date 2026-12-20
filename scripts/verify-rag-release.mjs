// 使用已授权的本机发行回执实际验证只读 MCP 和同版手册引用。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const [receipt, question, expectedText] = process.argv.slice(2);
if (!receipt || !question || !expectedText) throw new Error('请传入发布回执、留出的用户问题和预期正文片段');
const sequence = [
  { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'ontowick-rag-verification', version: '1.0.0' } } },
  { method: 'notifications/initialized' },
  { id: 2, method: 'tools/list', params: {} },
  { id: 3, method: 'tools/call', params: { name: 'ontowick_rag_search', arguments: { question } } },
  { id: 4, method: 'tools/call', params: { name: 'ontowick_rag_search', arguments: { question, dataset_ids: ['other'] } } },
];
const input = sequence.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n';
const entry = process.env.RG01_ENTRY ?? resolve('dist/index.js');
const receiptPath = resolve(receipt);
const directory = dirname(receiptPath);
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
const indexed = JSON.parse(readFileSync(receiptPath, 'utf8'));
const policyFile = process.env.ONTOWICK_QUERY_POLICY_FILE ?? join(mkdtempSync(join(tmpdir(), 'rag-policy-')), 'policy.json');
if (!process.env.ONTOWICK_QUERY_POLICY_FILE) {
  writeFileSync(policyFile, JSON.stringify({
    subject: 'rag-reader', permissionVersion: '1', project: manifest.project, scope: manifest.scope, role: manifest.role,
    language: manifest.language, product_version: manifest.product_version, knowledge_revision: indexed.knowledge_revision,
    releases: [{ seal: indexed.seal, manifest_digest: indexed.manifest_digest, dataset: indexed.dataset, document: indexed.document }],
  }));
}
const result = spawnSync(process.execPath, [entry, 'mcp', '--rag-release', receiptPath], {
  input, encoding: 'utf8', timeout: 25000,
  env: { ...process.env, ONTOWICK_QUERY_POLICY_FILE: policyFile, ONTOWICK_MCP_POLICY: undefined },
});
assert.equal(result.status, 0, result.stderr);
const messages = new Map(result.stdout.trim().split('\n').map(row => JSON.parse(row)).map(message => [message.id, message]));
assert.deepEqual(messages.get(2).result.tools.map(tool => tool.name).sort(), ['ontowick_rag_reference', 'ontowick_rag_search']);
assert.ok(messages.get(4).error, '查询参数不应接受其他库');
const data = messages.get(3)?.result?.structuredContent;
assert.equal(data?.status, 'completed', '通过 MCP 未查回已发布内容');
const item = data.items.find(item => item.text.includes(expectedText));
assert.ok(item, '未回读预期正文');
assert.match(item.reference, /^manual\.md#rule-[a-f0-9]{32}$/);
const anchor = item.reference.split('#')[1];
const manual = readFileSync(resolve(dirname(receipt), 'manual.md'), 'utf8');
assert.ok(manual.includes('<a id="' + anchor + '"></a>') && manual.includes(expectedText), '无法打开同一修订的引用');
console.log(JSON.stringify({ status: 'completed', knowledge_revision: data.knowledge_revision, rank: data.items.indexOf(item) + 1,
  reference: item.reference, tool: 'ontowick_rag_search' }));
