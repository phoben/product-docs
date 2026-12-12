import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const runtime = fileURLToPath(new URL('../fixtures/ow-05/receipt.mjs', import.meta.url));
const original = warehouse.records[1];
const claim = warehouse.records[2];
const summaryId = 'evidence_355ec525-cf8c-4126-8706-aa2d29a46f12';
const slideId = 'evidence_28e927ed-7622-4251-8335-b1cb8b67cca9';
const codeId = 'evidence_f6d6d3db-9e3b-48b8-8d6d-71bf07d7bbca';
const runId = 'evidence_9ded4d77-6aca-45b1-a133-993da85b0a67';
const relatedId = 'claim_743899cb-3f4b-4968-8a35-bc7403902675';
const independentId = 'claim_a1118ce1-75e0-4de7-9e41-af88acc498c6';
const observedId = 'claim_91c35595-372a-4108-96cb-de520ba3b656';

function cli(root: string, status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, 'knowledge', ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '依据 项目-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs/inputs'), { recursive: true });
  const file = (path: string, content: string | Buffer) => {
    writeFileSync(join(root, path), content);
    return createHash('sha256').update(content).digest('hex');
  };
  const agreement = readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url));
  file('agreement.md', agreement);
  const ref = (id: string) => ({ id, revision: 1 });
  const summary = {
    ...original, id: summaryId, name: '需求摘要', path: 'summary.md', locator: '第 1 行',
    source_id: 'summary', perspective: 'required', derived_from: [ref(original.id)],
    sha256: file('summary.md', '摘要：累计入库不超过约定基数的 105%。'),
  };
  const slide = {
    ...summary, id: slideId, name: '收货课件', path: 'slide.md', source_id: 'slides',
    derived_from: [ref(summaryId)], sha256: file('slide.md', '培训页：普通 A 仓超收 5%。'),
    supports: [claim.id, relatedId],
  };
  const code = {
    ...original, id: codeId, name: '样例实现', path: 'receipt.mjs', locator: 'accepts',
    source_id: 'implementation', perspective: 'implemented', method: '静态阅读',
    sha256: file('receipt.mjs', readFileSync(runtime)),
    supports: [independentId], refutes: [claim.id],
  };
  const sample = spawnSync(process.execPath, ['--input-type=module', '-e',
    "const { accepts } = await import(process.argv[1]); console.log(JSON.stringify({ ordered: 100, received: 110, accepted: accepts(100, 110), environment: 'isolated-fixture', role: 'sample-receiver', captured_at: new Date().toISOString() }));",
    pathToFileURL(join(root, 'receipt.mjs')).href], { encoding: 'utf8' });
  assert.equal(sample.status, 0, sample.stderr);
  const receipt = JSON.parse(sample.stdout);
  assert.equal(receipt.accepted, true);
  const observation = {
    ...original, id: runId, name: '隔离样例收货回执', path: 'receipt.json', locator: '/accepted',
    source_id: 'sandbox-run', source_version: 'build-demo-1', perspective: 'observed', method: '执行隔离样例记录回执',
    collector: '隔离样例执行器', collected_at: receipt.captured_at,
    sha256: file('receipt.json', sample.stdout),
    supports: [observedId], refutes: [claim.id],
  };
  const ruleClaim = { ...claim, evidence_ids: [original.id, summaryId, slideId, codeId, runId] };
  const draft = { ...structuredClone(warehouse), base_digest: null as string | null, records: [
    warehouse.records[0], { ...original, perspective: 'required' }, summary, slide, code, observation, ruleClaim,
    { ...claim, id: relatedId, key: 'training-rule', evidence_ids: [slideId] },
    { ...claim, id: independentId, key: 'implementation-rule', perspective: 'implemented', evidence_ids: [codeId],
      value: { ...claim.value, amount: '10' } },
    { ...claim, id: observedId, key: 'accepted-once', name: '隔离样例 100 件订单的一次 110 件收货被接受',
      perspective: 'observed', predicate: 'wms:receipt_accepted', value: true, evidence_ids: [runId] },
  ] };
  const maxOverage = draft.domains[0].predicates[0];
  draft.domains[0].predicates.push({
    id: 'wms:receipt_accepted', subject_kind: 'action', range: 'boolean', cardinality: { min: 1, max: 1 },
    qualifiers: maxOverage.qualifiers,
  } as typeof maxOverage);
  draft.inventory.push(
    { kind: 'claim', id: relatedId, key: 'training-rule' },
    { kind: 'claim', id: independentId, key: 'implementation-rule' },
    { kind: 'claim', id: observedId, key: 'accepted-once' },
  );
  const request = () => writeFileSync(join(root, '.product-docs/inputs/knowledge.json'), JSON.stringify(draft));
  request();
  return { root, draft, request, agreement, summary, slide, ruleClaim };
}

test('A12 分别追溯约定、代码和运行观察，并归并需求、摘要及课件的根原件', t => {
  const { root } = project(t);
  cli(root, 0, 'save');
  const { evidence_trace: trace } = cli(root, 0, 'read', claim.id);
  assert.deepEqual(trace.roots.map((item: { id: string }) => item.id), [original.id, codeId, runId]);
  assert.deepEqual(trace.links.map((link: any) => [link.evidence.id, link.perspective, link.relation, link.roots.map((root: any) => root.id)]), [
    [original.id, 'required', 'supports', [original.id]],
    [summaryId, 'required', 'supports', [original.id]],
    [slideId, 'required', 'supports', [original.id]],
    [codeId, 'implemented', 'refutes', [codeId]],
    [runId, 'observed', 'refutes', [runId]],
  ]);
  const received = trace.links[4].evidence;
  assert.deepEqual([received.source_id, received.source_version, received.revision, received.path, received.locator, received.method, received.collector],
    ['sandbox-run', 'build-demo-1', 1, 'receipt.json', '/accepted', '执行隔离样例记录回执', '隔离样例执行器']);
  assert.equal(received.collected_at, JSON.parse(readFileSync(join(root, 'receipt.json'), 'utf8')).captured_at);
  assert.deepEqual(trace.links[2].materials.map((item: { id: string }) => item.id), [slideId, summaryId, original.id]);
});

test('派生材料缺少可核验的原件类别时，不能登记为运行观察', t => {
  const { root, draft, request, summary, slide } = project(t);
  const originalRecord = draft.records[1] as { perspective?: string };
  delete originalRecord.perspective;
  summary.perspective = 'observed';
  slide.perspective = 'observed';
  request();
  const result = cli(root, 1, 'save');
  assert.ok(result.diagnostics.some((item: { code: string; affected_claims: string[] }) =>
    item.code === 'EVIDENCE_PERSPECTIVE_MISMATCH' && item.affected_claims.includes(relatedId)));
});

test('仅执行固定版本的比例归一，单次接受 110 件仍只是一条观察', t => {
  const { root, agreement } = project(t);
  const saved = cli(root, 0, 'save');
  const run = cli(root, 0, 'read', observedId);
  assert.equal(run.record.perspective, 'observed');
  assert.equal(run.record.value, true);
  assert.equal(run.evidence_trace.roots[0].source_version, 'build-demo-1');
  const rule = 'core:normalize_ratio@1.0';
  const checked = cli(root, 0, 'derive', claim.id, rule);
  assert.equal(checked.digest, saved.digest);
  assert.equal(checked.derivation.rule, rule);
  assert.deepEqual(checked.derivation.input, {
    id: claim.id, revision: 1, perspective: 'required', value: { amount: '5', unit: 'percent', base: 'ordered_quantity' },
    conditions: claim.conditions, calculation: claim.calculation,
  });
  assert.deepEqual(checked.derivation.output, { amount: '0.05', unit: 'ratio', base: 'ordered_quantity' });
  assert.ok(checked.derivation.explanation.includes('100'));
  assert.deepEqual(checked.derivation.refs.map((item: { id: string }) => item.id), [original.id]);
  for (const unregistered of ['core:normalize_ratio@2.0', 'wms:maximum_from_acceptance@1.0']) {
    assert.equal(cli(root, 1, 'derive', observedId, unregistered).diagnostics[0].code, 'INFERENCE_RULE_UNREGISTERED');
  }
  assert.equal(cli(root, 1, 'derive', observedId, rule).diagnostics[0].code, 'INFERENCE_INPUT_INAPPLICABLE');
  rmSync(join(root, 'agreement.md'));
  assert.equal(cli(root, 1, 'derive', claim.id, rule).diagnostics[0].code, 'EVIDENCE_UNAVAILABLE');
  writeFileSync(join(root, 'agreement.md'), agreement);
  assert.equal(cli(root, 0, 'derive', claim.id, rule).digest, saved.digest);
});

test('A12、V03 原文件或编号丢失、循环与修订不匹配均定位受影响的结论，修复后沿用原版本', t => {
  const { root, draft, request, agreement, summary } = project(t);
  const saved = cli(root, 0, 'save');
  const revision = join(root, 'docs/knowledge/revisions/0000000000000001.json');
  const frozen = readFileSync(revision);
  rmSync(join(root, 'agreement.md'));
  const missing = cli(root, 1, 'read', relatedId);
  assert.equal(missing.evidence_trace.links[0].evidence.id, slideId);
  const outage = missing.diagnostics.find((item: any) => item.code === 'EVIDENCE_UNAVAILABLE');
  assert.equal(outage.target, original.id);
  assert.deepEqual(outage.affected_claims, [claim.id, relatedId]);
  assert.equal(cli(root, 0, 'read', independentId).digest, saved.digest);
  writeFileSync(join(root, 'agreement.md'), agreement);
  assert.equal(cli(root, 0, 'read', relatedId).digest, saved.digest);

  draft.base_digest = saved.digest;
  const originalRef = summary.derived_from[0];
  summary.derived_from[0] = { id: slideId, revision: 1 };
  request();
  const cycle = cli(root, 1, 'save').diagnostics.filter((item: any) => item.code === 'EVIDENCE_CYCLE');
  assert.deepEqual([...new Set(cycle.flatMap((item: any) => item.affected_claims))], [claim.id, relatedId]);
  assert.ok(cycle.every((item: any) => item.message.includes(slideId) && item.message.includes(summaryId)));
  assert.deepEqual(readFileSync(revision), frozen);
  assert.equal(cli(root, 0, 'read', relatedId).digest, saved.digest);

  summary.derived_from[0] = { ...originalRef, revision: 2 };
  request();
  assert.deepEqual(cli(root, 1, 'save').diagnostics.find((item: any) => item.code === 'EVIDENCE_REVISION_MISMATCH').affected_claims,
    [claim.id, relatedId]);
  summary.derived_from[0] = originalRef;
  draft.records.splice(1, 1);
  request();
  const dangling = cli(root, 1, 'save').diagnostics.find((item: any) => item.code === 'EVIDENCE_MISSING' && item.target === summaryId);
  assert.equal(dangling.location, '/derived_from/0');
  assert.deepEqual(dangling.affected_claims, [claim.id, relatedId]);
  assert.deepEqual(readFileSync(revision), frozen);
});
