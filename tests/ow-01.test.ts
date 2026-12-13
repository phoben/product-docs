import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../fixtures/ow-01/run.mjs', import.meta.url));

function run(...args: string[]) {
  return spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });
}

test('旧资料、人工改稿与历史成品在中文路径下按固定版本复现', () => {
  const parent = mkdtempSync(join(tmpdir(), 'ow-01-'));
  const target = join(parent, '旧版 对照');
  try {
    const result = run('prepare', target);
    assert.equal(result.status, 0, result.stderr);
    const baseline = JSON.parse(readFileSync(join(target, 'baseline.json'), 'utf8'));
    assert.equal(baseline.legacy_commit, '64c494e30238b95a2bca0220a2f51464ac4c8279');
    const git = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: join(target, 'sources', '网页 样例'), encoding: 'utf8',
    });
    assert.equal(git.status, 0, git.stderr);
    assert.equal(git.stdout.trim(), 'a714e22a3e642a0f5b7cf699c0a7ead56458aaa4');
    assert.equal(baseline.sources.web.version, git.stdout.trim());
    assert.equal(existsSync(join(target, 'sources', '命令行 样例', '.git')), false);
    assert.ok(existsSync(join(target, 'sources', '仓储 脱敏样例', '收货需求.md')));
    assert.equal(existsSync(join(target, 'sources', 'expectations')), false);
    const config = JSON.parse(readFileSync(join(target, 'product-docs.config.json'), 'utf8'));
    assert.deepEqual(config.sources, [
      { path: 'sources/网页 样例' }, { path: 'sources/命令行 样例' }, { path: 'sources/仓储 脱敏样例' },
    ]);
    const generated = readFileSync(join(target, 'legacy', 'generated-web', 'README.md'), 'utf8');
    const edited = readFileSync(join(target, 'legacy', 'manual-web', 'README.md'), 'utf8');
    assert.doesNotMatch(generated, /提交前请核对申请内容。/);
    assert.match(edited, /提交前请核对申请内容。/);
    const screenshot = readFileSync(join(target, 'legacy', 'generated-web', 'media', 'asset_0679beae-96fb-435b-9916-6ee8ddf9491a.png'));
    assert.equal(createHash('sha256').update(screenshot).digest('hex'),
      '10bf99c10ccc92f35b1acabe10749bcc63f3ae2b0d7a07aebf0fbb76a3df7095');
    assert.ok(existsSync(join(target, 'legacy', 'outputs', 'employee-manual.pdf')));
    const publication = JSON.parse(readFileSync(join(target, 'legacy', 'generated-web', 'provenance', 'publications',
      'publication_19d75649-cb5d-40f4-973e-484030fd1dee.json'), 'utf8'));
    assert.equal(publication.browser.executable, 'chrome.exe');
    assert.notEqual(run('prepare', target).status, 0);
    assert.equal(readFileSync(join(target, 'legacy', 'manual-web', 'README.md'), 'utf8'), edited);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('拿到隐题材料时只看到题目条件和所给依据', () => {
  const parent = mkdtempSync(join(tmpdir(), 'ow-01-'));
  try {
    const target = join(parent, '累计缺依据 隐题');
    const result = run('question', 'CQ-02/without-basis', target);
    assert.equal(result.status, 0, result.stderr);
    const question = JSON.parse(readFileSync(join(target, 'question.json'), 'utf8'));
    assert.match(question.prompt, /60 件/);
    assert.equal(Object.hasOwn(question, 'expected'), false);
    assert.equal(existsSync(join(target, 'evidence', '收货需求.md')), false);
    assert.ok(existsSync(join(target, 'evidence', '上限摘录.md')));
    assert.equal(existsSync(join(target, 'questions.json')), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('四道正题与七个变体可逐份出题，每条预期引用均有随题原件', () => {
  const parent = mkdtempSync(join(tmpdir(), 'ow-01-'));
  const questionPath = new URL('../fixtures/ow-01/questions.json', import.meta.url);
  const questions = JSON.parse(readFileSync(questionPath, 'utf8'));
  try {
    assert.deepEqual(Object.keys(questions), ['CQ-01', 'CQ-02', 'CQ-03', 'CQ-04']);
    let count = 0;
    for (const [id, question] of Object.entries(questions) as [string, {
      expected: { citations: string[] };
      variants: Record<string, { expected: { citations: string[] } }>;
    }][]) {
      for (const [variant, item] of [['', question] as const, ...Object.entries(question.variants)]) {
        const request = variant ? `${id}/${variant}` : id;
        const target = join(parent, String(++count));
        const result = run('question', request, target);
        assert.equal(result.status, 0, `${request}：${result.stderr}`);
        for (const citation of item.expected.citations) {
          assert.ok(existsSync(join(target, 'evidence', citation.split('#')[0])), `${request} 缺少 ${citation}`);
        }
      }
    }
    assert.equal(count, 11);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('删除一条应检规则后报出业务键，恢复前后分母保持两条', () => {
  const parent = mkdtempSync(join(tmpdir(), 'ow-01-'));
  try {
    const target = join(parent, '按仓 正例');
    const result = run('sample', 'V07', target);
    assert.equal(result.status, 0, result.stderr);
    const path = join(target, 'input.json');
    const original = readFileSync(path, 'utf8');
    const complete = run('compare', 'V07', path);
    assert.equal(complete.status, 0, complete.stderr);
    assert.deepEqual(JSON.parse(complete.stdout), { case: 'V07', present: 2, expected: 2, diagnostics: [] });

    const input = JSON.parse(original);
    input.targets = input.targets.filter((target: { key: string }) => target.key !== 'warehouse-A-overage');
    writeFileSync(path, JSON.stringify(input));
    const missing = run('compare', 'V07', path);
    assert.equal(missing.status, 2, missing.stderr);
    assert.deepEqual(JSON.parse(missing.stdout), {
      case: 'V07', present: 1, expected: 2,
      diagnostics: [{ code: 'MISSING_TARGET', target: 'warehouse-A-overage' }],
    });

    writeFileSync(path, original);
    const restored = run('compare', 'V07', path);
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(JSON.parse(restored.stdout), JSON.parse(complete.stdout));

    const empty = join(parent, '整条应检规则消失');
    assert.equal(run('sample', 'V08', empty).status, 0);
    const gone = run('compare', 'V08', join(empty, 'input.json'));
    assert.equal(gone.status, 2, gone.stderr);
    assert.deepEqual(JSON.parse(gone.stdout), {
      case: 'V08', present: 0, expected: 1,
      diagnostics: [{ code: 'MISSING_TARGET', target: 'warehouse-A-overage' }],
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('八组输入可独立导出，目标存在性与语义故障分别记录', () => {
  const parent = mkdtempSync(join(tmpdir(), 'ow-01-'));
  try {
    for (const [id, present, denominator] of [
      ['V01', 1, 1], ['V02', 1, 1], ['V03', 1, 1], ['V04', 2, 2],
      ['V05', 1, 1], ['V06', 1, 1], ['V07', 2, 2], ['V08', 0, 1],
    ] as const) {
      const target = join(parent, id);
      const sample = run('sample', id, target);
      assert.equal(sample.status, 0, `${id}：${sample.stderr}`);
      const path = join(target, 'input.json');
      const input = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(Object.hasOwn(input, 'diagnostics'), false);
      const comparison = run('compare', id, path);
      assert.equal(comparison.status, id === 'V08' ? 2 : 0, `${id}：${comparison.stderr}`);
      const report = JSON.parse(comparison.stdout);
      assert.equal(report.present, present, id);
      assert.equal(report.expected, denominator, id);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
