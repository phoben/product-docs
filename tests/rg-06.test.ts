import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const root = path('..');
const catalog = JSON.parse(readFileSync(path('../fixtures/rg-06/catalog.json'), 'utf8'));
const freeze = JSON.parse(readFileSync(path('../fixtures/rg-06/freeze.json'), 'utf8'));
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const holdoutFile = process.env.RG06_HOLDOUT_FILE;

function run(script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [path('../scripts/rg-06/' + script), ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, ...env },
  });
}

async function lib() {
  return import(pathToFileURL(path('../scripts/rg-06/lib.mjs')).href);
}

test('冻结文件只保留编号和摘要，公开脚本不依赖仓库内留出题明文', () => {
  const text = readFileSync(path('../fixtures/rg-06/freeze.json'), 'utf8');
  assert.equal(freeze.holdout_count, 13);
  assert.equal(freeze.baseline, 'd62d37c87ff7162af45c4c1c09fae831b78aba7c');
  assert.equal(freeze.digest, '7d2055f1f3bdadd8b5e54be120dc5ed447d90f173fce732721daf1ab6a8fcfc7');
  assert.equal(freeze.frozen_at, 'unknown');
  assert.equal(freeze.questions.length, 13);
  const scenes = new Set(freeze.questions.map((item: { scene: string }) => item.scene));
  for (const scene of ['整单确认', '明细签发', '入口不明', '数量前置', '相近内容', '无关问题', '跨岗位']) {
    assert.equal(scenes.has(scene), true, scene);
  }
  const publicIds = new Set(catalog.public_regression.map((item: { id: string }) => item.id));
  assert.equal(freeze.questions.some((item: { id: string }) => publicIds.has(item.id)), false);
  const frozen = run('freeze.mjs', [join(mkdtempSync(join(tmpdir(), 'rg06-freeze-')), 'freeze.json')], {
    RG06_HOLDOUT_FILE: '',
  });
  assert.equal(frozen.status, 0, frozen.stderr + frozen.stdout);
  assert.match(frozen.stdout, /"recomputed":false/);
  assert.equal(text.includes('自然问法'), false);
});

test('项目外留出题可重算摘要，仓库内路径被拒绝', async () => {
  const helpers = await lib();
  if (holdoutFile) {
    const dir = mkdtempSync(join(tmpdir(), 'rg06-recompute-'));
    const output = join(dir, 'freeze.json');
    const frozen = run('freeze.mjs', [output], { RG06_HOLDOUT_FILE: holdoutFile });
    assert.equal(frozen.status, 0, frozen.stderr + frozen.stdout);
    const record = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(record.digest, freeze.digest);
    assert.equal(record.frozen_at, 'unknown');
    const holdout = JSON.parse(readFileSync(holdoutFile, 'utf8')).holdout;
    for (const item of holdout) {
      assert.equal(readFileSync(output, 'utf8').includes(item.question), false, item.id);
      assert.equal(record.questions.find((row: { id: string }) => row.id === item.id).question_sha256, sha(item.question));
    }
  }
  assert.throws(() => helpers.loadHoldout(path('../fixtures/rg-06/catalog.json')));
  const inside = join(root, 'fixtures/rg-06/freeze.json');
  assert.throws(() => helpers.loadHoldout(inside));
});

test('隔离检查确认公开材料不含留出题明文，检索脚本不读评分文件', () => {
  assert.equal(Array.isArray(catalog.holdout), false);
  assert.equal(catalog.holdout_index.length, 13);
  const isolated = run('isolate.mjs', [], holdoutFile ? { RG06_HOLDOUT_FILE: holdoutFile } : { RG06_HOLDOUT_FILE: '' });
  assert.equal(isolated.status, 0, isolated.stderr + isolated.stdout);
  const retrieve = readFileSync(path('../scripts/rg-06/retrieve.mjs'), 'utf8');
  assert.doesNotMatch(retrieve, /review-packet|draft-expected|sealed-expected|scoring\.json|scoring_file/);
  const packet = readFileSync(path('../fixtures/rg-06/review-packet.md'), 'utf8');
  const catalogText = readFileSync(path('../fixtures/rg-06/catalog.json'), 'utf8');
  for (const item of freeze.questions) {
    assert.match(packet, new RegExp(item.id));
    assert.match(packet, new RegExp(item.question_sha256));
    assert.equal(catalog.holdout_index.find((row: { id: string }) => row.id === item.id).question_sha256, item.question_sha256);
  }
  assert.doesNotMatch(packet, /自然问法/);
  assert.equal(catalog.holdout_index.some((item: { question?: string }) => item.question), false);
  assert.equal(catalogText.includes('"holdout":'), false);
});

test('未封存或封存字段不足时留出检索保持关闭', async () => {
  const denied = run('retrieve.mjs', [path('../dist/index.js'), path('../fixtures/rg-06/catalog.json'), tmpdir(), 'holdout'], {
    RG06_REVIEW_SEAL: '',
  });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr + denied.stdout, /独立评审封存|ENOENT|缺少/);
  const helpers = await lib();
  const dir = mkdtempSync(join(tmpdir(), 'rg06-seal-'));
  const incomplete = join(dir, 'seal.json');
  writeFileSync(incomplete, JSON.stringify({ version: 1, status: 'sealed', freeze_digest: freeze.digest }));
  assert.throws(() => helpers.validateSeal(JSON.parse(readFileSync(incomplete, 'utf8')), freeze, 'a'.repeat(64)));
  const seal = {
    version: 1,
    status: 'sealed',
    baseline: freeze.baseline,
    freeze_digest: freeze.digest,
    question_digests: freeze.questions.map((item: { question_sha256: string }) => item.question_sha256),
    reviewer: 'independent-reviewer',
    sealed_at: '2026-12-20T12:00:00+08:00',
    scoring_digest: 'b'.repeat(64),
    index_digest: 'c'.repeat(64),
  };
  assert.equal(helpers.validateSeal(seal, freeze, 'c'.repeat(64)), true);
  assert.throws(() => helpers.validateSeal({ ...seal, scoring_digest: 'nope' }, freeze, 'c'.repeat(64)));
  const blocked = run('retrieve.mjs', [path('../dist/index.js'), path('../fixtures/rg-06/catalog.json'), dir, 'holdout'], {
    RG06_REVIEW_SEAL: incomplete,
    RG06_HOLDOUT_FILE: holdoutFile ?? '',
  });
  assert.notEqual(blocked.status, 0);
});

test('合成负例区分明确拒绝、意外返回和证据不足', async () => {
  const helpers = await lib();
  assert.deepEqual(helpers.classifyAccess({ denied: true, http: 200, code: 403 }), {
    status: 'denied', kind: 'permission', http: 200, code: 403,
  });
  assert.deepEqual(helpers.classifyAccess({ ok: true, chunks: [{ content: 'x' }] }), { status: 'leaked', items: 1 });
  assert.deepEqual(helpers.classifyAccess({ ok: true, chunks: [] }), { status: 'empty', items: 0 });
  assert.deepEqual(helpers.classifyAccess({ network: true }), { status: 'error', kind: 'network' });
  assert.equal(helpers.classifyAccess({ ok: false, http: 500, code: 100 }).status, 'error');
  const retrieve = readFileSync(path('../scripts/rg-06/retrieve.mjs'), 'utf8');
  assert.match(retrieve, /RAG_QUERY_UNAUTHORIZED/);
  assert.match(retrieve, /kind: error.startup \? 'startup'/);
});

test('A 组引用只取手册自身锚点，B 组按页去重到最多五条', async () => {
  const helpers = await lib();
  const manual = [
    '# 手册',
    '',
    '<a id="rule-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"></a>',
    '',
    '## 整单确认须重核目标位',
    '正文甲',
    '',
    '<a id="rule-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"></a>',
    '',
    '## 明细签发不等于实物落位',
    '正文乙',
    '',
    '## 无锚点段落',
    '仍可打开手册页',
    '',
  ].join('\n');
  const hits = helpers.handbookHits([
    { content: '<a id="rule-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"></a>' },
    { content: '## 整单确认须重核目标位\n正文甲\n<a id="rule-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"></a>' },
    { content: '## 无锚点段落\n仍可打开手册页' },
  ], manual);
  assert.equal(hits[0].citation, 'manual.md#rule-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(hits[1].citation, 'manual.md#rule-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(hits[1].rule, '整单确认须重核目标位');
  assert.equal(hits[2].citation, 'manual.md');
  const retrieve = readFileSync(path('../scripts/rg-06/retrieve.mjs'), 'utf8');
  assert.match(retrieve, /handbookHits/);
  assert.doesNotMatch(retrieve, /approvedRules|entries\.jsonl/);
  const merged = helpers.mergeReaderPages([
    [{ reference: 'manual.md#a', title: '一' }, { reference: 'manual.md#b', title: '二' }],
    [{ reference: 'manual.md#b', title: '二' }, { reference: 'manual.md#c', title: '三' }],
    [{ reference: 'manual.md#d', title: '四' }, { reference: 'manual.md#e', title: '五' }, { reference: 'manual.md#f', title: '六' }],
  ]);
  assert.equal(merged.length, 5);
  assert.deepEqual(merged.map((item: { reference: string }) => item.reference), [
    'manual.md#a', 'manual.md#b', 'manual.md#c', 'manual.md#d', 'manual.md#e',
  ]);
  assert.match(retrieve, /next_cursor/);
  assert.match(retrieve, /excluded_examples/);
  assert.match(retrieve, /latency_kind: 'request'/);
  assert.match(retrieve, /latency_kind: 'session'/);
});

test('公开回归题保持 #136 原文，回答模型用量保持未测', () => {
  const rg05 = readFileSync(path('../tests/rg-05.test.ts'), 'utf8');
  for (const item of catalog.public_regression) {
    if (item.id <= 'rg05-p09') assert.equal(rg05.includes(item.question), true, item.id);
  }
  const retrieve = readFileSync(path('../scripts/rg-06/retrieve.mjs'), 'utf8');
  const libText = readFileSync(path('../scripts/rg-06/lib.mjs'), 'utf8');
  assert.match(retrieve, /untested/);
  assert.match(libText, /cache_read: 'untested'/);
  assert.match(libText, /page_size: 5/);
  const build = readFileSync(path('../scripts/rg-06/build-ab.mjs'), 'utf8');
  assert.match(build, /manual\.md/);
});
