import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const entry = process.env.RG01_ENTRY ?? path('../src/index.ts');

function warehouse(t: TestContext) {
  const { project } = JSON.parse(execFileSync(process.execPath,
    [path('../fixtures/ow-22/prepare.mjs'), entry, path('../fixtures/ow-22/receipt.png')], { encoding: 'utf8' }));
  t.after(() => rmSync(dirname(project), { recursive: true, force: true }));
  const read = (file: string) => JSON.parse(readFileSync(join(project, file), 'utf8'));
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), JSON.stringify(value));
  };
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: project, encoding: 'utf8', timeout: 20000 });
    assert.ok(result.stdout.trim() || result.stderr.trim(), String(result.error));
    return JSON.parse(result.stdout || result.stderr);
  };
  const grantsFile = '.product-docs/selection-grants.json';
  const inputFile = '.product-docs/inputs/select.json';
  const distributionFile = '.product-docs/rag-distribution.json';
  const original = read(grantsFile).grants[0];
  const { digest, items, records, ...binding } = original;
  const grant = { ...binding, purpose: 'rag', digest, records, items: items.map(item => ({ ...item, images: [] })) };
  const target = grant.items[0].target;
  const setup = () => {
    write(grantsFile, { grants: [original, grant] });
    write(inputFile, { ...binding, purpose: 'rag', targets: ['CQ-01'] });
    write(distributionFile, {
      version: 1, project: 'warehouse-demo', knowledge_digest: digest, endpoint: 'http://127.0.0.1:19380',
      dataset: 'demo-dataset', items: [{ target, title: '普通仓收货', questions: ['最多能多收多少货？'] }],
    });
  };
  return { project, cli, setup, read, write, grant, target, inputFile, grantsFile, distributionFile };
}

test('从正式选集导出同一份同版说明、分块和分发清单', t => {
  const { project, setup, cli } = warehouse(t);
  setup();
  const release = cli('rag', 'export');
  assert.equal(release.status, 'completed', JSON.stringify(release));
  const output = join(project, release.directory);
  const handbook = readFileSync(join(output, 'manual.md'), 'utf8');
  const chunk = JSON.parse(readFileSync(join(output, 'entries.jsonl'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'));
  assert.equal(manifest.knowledge_revision, 1);
  assert.equal(manifest.project, 'warehouse-demo');
  assert.deepEqual(chunk.questions, ['最多能多收多少货？']);
  assert.match(chunk.text, /最多超收 5%/);
  assert.match(handbook, /最多超收 5%/);
  assert.equal(manifest.items[0].id, chunk.id);
  assert.equal(chunk.reference, 'manual.md#' + chunk.id);
  assert.doesNotMatch(JSON.stringify({ manifest, chunk }) + handbook, /agreement\.md|data_base64|claim_|19380|CQ-01/);
  assert.equal(cli('rag', 'export').directory, release.directory);
});

test('培训授权、缺少目的地授权和已失效的依据均不分发', t => {
  const f = warehouse(t);
  assert.equal(f.cli('rag', 'export').code, 'RAG_SELECTION_NOT_AUTHORIZED');
  f.setup();
  const destination = f.read(f.distributionFile);
  f.write(f.distributionFile, { ...destination, knowledge_digest: '0'.repeat(64) });
  assert.equal(f.cli('rag', 'export').code, 'RAG_DISTRIBUTION_NOT_AUTHORIZED');
  f.write(f.distributionFile, destination);
  writeFileSync(join(f.project, 'agreement.md'), '旧依据已改变');
  const result = f.cli('rag', 'export');
  assert.equal(result.status, 'blocked', JSON.stringify(result));
  assert.equal(result.directory, undefined);
});
