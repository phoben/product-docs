import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { digest } from '../src/schema/knowledge.ts';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };
import sampleKnowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import sampleBundle from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };
import schema from '../schemas/knowledge/reliability.schema.json' with { type: 'json' };

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const ruleId = warehouse.inventory[0].id;
const revisionFile = 'docs/knowledge/revisions/0000000000000001.json';
const bundleFile = 'docs/knowledge/reliability/0000000000000001.json';
const validateReceipt = new Ajv({ strictRequired: false }).addSchema(schema).compile({ $ref: schema.$id + '#/$defs/receipt' });

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '可信回执 项目-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function cli(root: string, status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, 'knowledge', ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function write(root: string, path: string, value: unknown) {
  mkdirSync(join(root, path.split('/').slice(0, -1).join('/')), { recursive: true });
  writeFileSync(join(root, path), JSON.stringify(value));
}

function manualProject(t: TestContext) {
  const root = project(t);
  cpSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url), join(root, 'agreement.md'));
  write(root, '.product-docs/inputs/knowledge.json', warehouse);
  const saved = cli(root, 0, 'save');
  return { root, saved, before: readFileSync(join(root, revisionFile)) };
}

function sampleProject(t: TestContext) {
  const root = project(t);
  cpSync(new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url), join(root, 'receipt-rule.ts'));
  write(root, '.product-docs/inputs/knowledge.json', sampleKnowledge);
  const saved = cli(root, 0, 'save');
  assert.equal(saved.digest, sampleBundle.baseline.digest);
  return { root, bundle: structuredClone(sampleBundle), before: readFileSync(join(root, revisionFile)) };
}

type SampleBundle = ReturnType<typeof sampleProject>['bundle'];
const seal = <T extends { digest?: string }>({ digest: _old, ...body }: T) => ({ ...body, digest: digest(body) });

function sealBundle(bundle: SampleBundle) {
  return seal({ ...bundle, scope_reports: bundle.scope_reports.map(seal) });
}

test('读回固定的检查项、阶段、风险、关系、范围报告和评测引用', t => {
  const { root, bundle, before } = sampleProject(t);
  write(root, bundleFile, bundle);
  const read = cli(root, 0, 'read', ruleId);
  assert.ok(validateReceipt(read.reliability), JSON.stringify(validateReceipt.errors));
  assert.equal(read.record.id, ruleId);
  assert.equal(read.reliability.digest, 'd6c0414e6fed5ef8aa7e7c8410d6cc84459a23232b21a1997956ee523d3274bf');
  assert.equal(read.reliability.baseline.digest, read.digest);
  assert.deepEqual(read.reliability.risks.map(({ id }: any) => id), ['inventory-write']);
  assert.deepEqual(read.reliability.phases.map(({ id }: any) => id), ['confirm', 'persist']);
  assert.equal(read.reliability.checks[0].phase, 'confirm');
  assert.equal(read.reliability.relations[1].to, ruleId);
  const [source, runtime] = read.reliability.questions;
  assert.equal(source.report.digest, bundle.scope_reports[0].digest);
  assert.equal(source.assessment.report.digest, bundle.evaluations[0].digest);
  assert.equal(source.assessment.status, 'unverified');
  assert.equal(source.assessment.reason, 'EVALUATION_STATUS_MISSING');
  assert.ok(source.dimensions.evidence === 'met');
  assert.equal(source.coverage.expected, null);
  assert.deepEqual(source.necessary_rules, [ruleId]);
  assert.equal(source.evidence[0].path, 'receipt-rule.ts');
  assert.equal(runtime.purpose, 'runtime');
  assert.equal(runtime.dimensions.evidence, 'unknown');
  assert.equal(runtime.assessment.reason, 'EVALUATION_SCOPE_MISMATCH');
  assert.equal(runtime.level, 'C');
  assert.equal(runtime.may_rely_on_scope, false);
  assert.equal(JSON.stringify(read.reliability).includes('公开样例裁定'), false);
  assert.deepEqual(readFileSync(join(root, revisionFile)), before);
});

test('旧版资料和手工导入保留原字节，缺独立分母时最高 C', t => {
  const legacy = project(t);
  const docs = join(legacy, 'docs/product');
  cpSync(new URL('../examples/generated-web/', import.meta.url), docs, { recursive: true });
  const oldBytes = readFileSync(join(docs, 'manifest.json'));
  const old = cli(legacy, 0, 'read');
  assert.ok(old.records.length);
  assert.deepEqual(readFileSync(join(docs, 'manifest.json')), oldBytes);

  const { root, saved, before } = manualProject(t);
  const imported = cli(root, 0, 'read', ruleId);
  assert.equal(imported.digest, saved.digest);
  assert.equal(imported.evidence[0].path, 'agreement.md');
  assert.deepEqual(readFileSync(join(root, revisionFile)), before);

  for (const result of [old, imported]) {
    assert.ok(validateReceipt(result.reliability), JSON.stringify(validateReceipt.errors));
    assert.equal(result.reliability.level, 'C');
    assert.equal(result.reliability.coverage.expected, null);
    assert.equal(result.reliability.assessment.status, 'unverified');
    assert.equal(result.reliability.may_rely_on_scope, false);
  }
  write(root, '.product-docs/inputs/knowledge.json', { ...warehouse, base_digest: saved.digest });
  assert.equal(cli(root, 0, 'save').revision, 2);
  assert.equal(cli(root, 0, 'read', ruleId).reliability.level, 'C');
  assert.deepEqual(readFileSync(join(root, revisionFile)), before);
});

test('错误端点、无依据排除、未知协议与摘要损坏都阻止读回回执', t => {
  const { root, bundle, before } = sampleProject(t);
  const cases: [string, (example: SampleBundle) => unknown][] = [
    ['INVALID_RELIABILITY_ENDPOINT', example => {
      example.relations[1].to = example.phases[0].id;
      return sealBundle(example);
    }],
    ['UNSUPPORTED_EXCLUSION', example => {
      const items = example.scope_reports[0].items as unknown[];
      items[0] = { check: 'confirm-limit', status: 'not_applicable', reason: '假设不适用', review_when: '规则变化' };
      return sealBundle(example);
    }],
    ['UNSUPPORTED_EXCLUSION', example => {
      const items = example.scope_reports[0].items as unknown[];
      items[0] = { check: 'confirm-limit', status: 'not_applicable', reason: '假设不适用', review_when: '规则变化', evidence: [] };
      return sealBundle(example);
    }],
    ['UNSUPPORTED_EXCLUSION', example => {
      example.checks[0].leads = [];
      const items = example.scope_reports[0].items as unknown[];
      items[0] = { check: 'confirm-limit', status: 'not_applicable', reason: '假设不适用', review_when: '规则变化',
        evidence: example.scope_reports[0].items[0].evidence };
      return sealBundle(example);
    }],
    ['UNKNOWN_RELIABILITY_VERSION', example => seal({ ...example, version: 99 })],
    ['UNKNOWN_RELIABILITY_VERSION', example => {
      example.evaluations[0].version = 99;
      return seal({ ...example, evaluations: example.evaluations.map(seal) });
    }],
    ['RELIABILITY_DIGEST_MISMATCH', example => {
      example.risks[0].severity = 'low';
      return example;
    }],
    ['RELIABILITY_BASELINE_MISMATCH', example => seal({ ...example, baseline: { ...example.baseline, revision: 2 } })],
  ];
  for (const [code, modify] of cases) {
    write(root, bundleFile, modify(structuredClone(bundle)));
    assert.equal(cli(root, 1, 'read', ruleId).diagnostics[0].code, code);
    assert.deepEqual(readFileSync(join(root, revisionFile)), before);
  }
  write(root, bundleFile, bundle);
  assert.equal(cli(root, 0, 'read', ruleId).reliability.digest, bundle.digest);
  assert.deepEqual(readFileSync(join(root, revisionFile)), before);
});

test('评测换域、换模型、换报告修订、过期和未知状态均无法授权采纳', t => {
  const { root, bundle } = sampleProject(t);
  const original = bundle.evaluations[0];
  const now = Date.now();
  const valid = { ...original, status: 'validated', published_at: new Date(now - 86_400_000).toISOString(),
    expires_at: new Date(now + 86_400_000).toISOString() };
  const cases = [
    ['EVALUATION_SCOPE_MISMATCH', { ...valid, scope: { ...valid.scope, domain: 'another' } }],
    ['EVALUATION_SCOPE_MISMATCH', { ...valid, scope: { ...valid.scope, domain_model: { ...valid.scope.domain_model, version: '99' } } }],
    ['EVALUATION_SCOPE_MISMATCH', { ...valid, scope: { ...valid.scope, host: { id: 'example', model: 'another', guidance: valid.policy } } }],
    ['EVALUATION_OUTSIDE_VALIDITY', { ...valid, expires_at: new Date(now - 60_000).toISOString() }],
    ['EVALUATION_UNVERIFIED', { ...valid, status: 'unknown-producer-status' }],
    ['EVALUATION_PUBLICATION_UNVERIFIED', valid],
  ] as const;
  for (const [reason, input] of cases) {
    const evaluation = seal(input);
    const { id, revision, digest } = evaluation;
    const source = seal({ ...bundle.scope_reports[0], evaluation: { id, revision, digest } });
    write(root, bundleFile, seal({ ...bundle, evaluations: [evaluation], scope_reports: [source] }));
    const question = cli(root, 0, 'read').reliability.questions[0];
    assert.equal(question.assessment.status, 'unverified');
    assert.equal(question.assessment.reason, reason);
    assert.equal(question.may_rely_on_scope, false);
  }
  write(root, bundleFile, seal({ ...bundle, evaluations: [seal({ ...valid, revision: 2 })] }));
  assert.equal(cli(root, 0, 'read').reliability.questions[0].assessment.reason, 'EVALUATION_MISSING');
  write(root, bundleFile, seal({ ...bundle, evaluations: [seal(valid)] }));
  assert.equal(cli(root, 0, 'read').reliability.questions[0].assessment.status, 'suspended');
});

test('来源漂移后停止读回，恢复原件后回执和历史修订可按原摘要重放', t => {
  const { root, bundle, before } = sampleProject(t);
  write(root, bundleFile, bundle);
  const file = join(root, 'receipt-rule.ts');
  const original = readFileSync(file);
  writeFileSync(file, '来源内容已变动');
  assert.equal(cli(root, 1, 'read', ruleId).diagnostics[0].code, 'EVIDENCE_CHANGED');
  writeFileSync(file, original);
  assert.equal(cli(root, 0, 'read', ruleId).reliability.digest, bundle.digest);
  assert.deepEqual(readFileSync(join(root, revisionFile)), before);
});
