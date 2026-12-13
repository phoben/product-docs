import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };
import inbound from '../fixtures/ow-04/inbound.json' with { type: 'json' };

const entry = process.env.OW19_ENTRY ? resolve(process.env.OW19_ENTRY)
  : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const agreement = readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url));
const ruleId = warehouse.records[2].id;
const sourceId = warehouse.records[1].id;
const implementedId = 'claim_00000000-0000-4000-8000-000000000001';
const observedId = 'claim_00000000-0000-4000-8000-000000000002';
const [, evidence, rule] = warehouse.records;

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '查询 对账-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  writeFileSync(join(root, 'agreement.md'), agreement);
  writeFileSync(join(root, '.product-docs', 'clock.mjs'), `
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-12T11:30:00Z') });
  `);
  return root;
}

function runCli(root: string, args: string[], preload = 'clock.mjs') {
  return spawnSync(process.execPath, ['--import', pathToFileURL(join(root, '.product-docs', preload)).href, entry, ...args],
    { cwd: root, encoding: 'utf8', timeout: 15000 });
}

function cli(root: string, ...args: string[]) {
  const run = runCli(root, [...args, '--json']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout);
}

function save(root: string, input: unknown = warehouse) {
  writeFileSync(join(root, '.product-docs', 'inputs', 'knowledge.json'), JSON.stringify(input));
  const result = cli(root, 'knowledge', 'save');
  assert.equal(result.status, 'completed', JSON.stringify(result));
  return result;
}

test('A03：后台关闭时索引命中也会立即定位依据变化，固定修订和双时点仍是旧知识', t => {
  const root = project(t);
  const accepted = save(root);
  cli(root, 'knowledge', 'rebuild-index');
  const firstPage = cli(root, 'locate', ruleId, '--max-tokens', '160');
  assert.ok(firstPage.next_cursor);
  writeFileSync(join(root, '.product-docs', 'inputs', 'knowledge.json'), JSON.stringify({
    ...warehouse, base_digest: accepted.digest, submission_id: 'old-agent',
    scopes: [{ id: 'receiving', inventory_revision: 'v1', sources: { [evidence.source_id!]: evidence.source_version },
      completeness: 'complete', pending: [] }], dependencies: [],
  }));
  assert.equal(cli(root, 'knowledge', 'submit').status, 'prepared');
  writeFileSync(join(root, 'agreement.md'), '待审：普通仓上限改为 8%\n');
  const publish = runCli(root, ['knowledge', 'publish', 'old-agent', '--json']);
  assert.equal(publish.status, 1);
  assert.equal(JSON.parse(publish.stdout).diagnostics[0].code, 'EVIDENCE_CHANGED');
  const continued = runCli(root, ['locate', ruleId, '--cursor', firstPage.next_cursor, '--max-tokens', '10000', '--json']);
  assert.equal(continued.status, 1);
  assert.equal(JSON.parse(continued.stdout).code, 'CURSOR_INVALID');
  const current = cli(root, 'locate', ruleId);
  assert.equal(current.index.status, 'ready');
  assert.equal(current.revision, accepted.revision);
  assert.equal(current.reconciliation.status, 'review_required');
  assert.equal(current.reconciliation.code, 'RECONCILE_REQUIRED');
  assert.deepEqual(current.reconciliation.changes.map(({ id, path, code, locator, source_version }: Record<string, unknown>) =>
    [id, path, code, locator, source_version]), [[sourceId, 'agreement.md', 'EVIDENCE_CHANGED', '普通 A 仓收货约定', '2']]);
  assert.equal(current.results[0].record.value.amount, '5');
  assert.equal(cli(root, 'locate', ruleId, '--revision', '1').reconciliation, undefined);
  const replay = (...dates: string[]) => cli(root, 'rules', ruleId, '--valid-at', dates[0], '--known-at', dates[1]);
  assert.equal(replay('2026-12-10T00:00:00Z', '2026-12-06T00:00:00Z').results[0].record.value.amount, '5');
  assert.equal(replay('2026-12-10T00:00:00Z', '2026-12-03T00:00:00Z').answer, 'unknown');
  assert.equal(replay('2027-01-01T00:00:00Z', '2026-12-06T00:00:00Z').answer, 'unknown');
  rmSync(join(root, 'agreement.md'));
  assert.equal(cli(root, 'locate', ruleId).reconciliation.changes[0].code, 'EVIDENCE_UNAVAILABLE');
  writeFileSync(join(root, 'agreement.md'), agreement);
  assert.equal(cli(root, 'locate', ruleId).reconciliation, undefined);
});

test('纯查询环境不解析浏览器或媒体包，旧查询参数、退出码和 JSON 保持可用', t => {
  const root = project(t);
  save(root);
  writeFileSync(join(root, '.product-docs', 'no-media.mjs'), `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(name, context, next) {
        if (['playwright', 'pptxgenjs', 'pdfjs-dist'].includes(name.split('/')[0])) throw new Error('纯查询环境未安装 ' + name + '，调用来自 ' + context.parentURL);
        return next(name, context);
      }
    });
  `);
  const plain = runCli(root, ['search', ruleId, '--revision', '1', '--domain', 'wms'], 'no-media.mjs');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).results[0].record.id, ruleId);
  const badTime = runCli(root, ['rules', ruleId, '--valid-at', 'invalid', '--known-at', '2026-12-12T11:30:00Z', '--json'], 'no-media.mjs');
  assert.equal(badTime.status, 1);
  assert.equal(JSON.parse(badTime.stdout).diagnostics[0].code, 'INVALID_TIME');
  for (const [args, code] of [
    [['rules', ruleId, '--receipt', '{'], 'INVALID_RECEIPT_QUERY'],
    [['flows', '审核', '--operation', '{'], 'INVALID_OPERATION_QUERY'],
    [['locate', ruleId, '--impact-from', 'invalid'], 'INVALID_IMPACT_QUERY'],
  ] as const) {
    const failed = runCli(root, [...args, '--json'], 'no-media.mjs');
    assert.equal(failed.status, 1, failed.stderr);
    assert.equal(JSON.parse(failed.stdout).code, code);
  }
});

function receipt(root: string, incoming: string, received: string,
  conditions = { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage' }, name = 'wms:max_overage') {
  return cli(root, 'rules', name, '--receipt', JSON.stringify({ conditions, ordered: '100', received, incoming, unit: 'piece' }));
}

function extraClaim(root: string, id: string, path: string, perspective: string, content: string) {
  const evidenceId = id.replace('claim_', 'evidence_');
  writeFileSync(join(root, path), content);
  return [
    { ...rule, id, key: id, perspective, evidence_ids: [evidenceId], value: { ...rule.value, amount: '10' } },
    { ...evidence, id: evidenceId, path, locator: path + '#上限', perspective, supports: [id], sha256: createHash('sha256').update(content).digest('hex') },
  ];
}

test('CQ-01：需求拒绝而实现允许时报告偏差，样例观察和未核验独立显示', t => {
  const root = project(t);
  const implemented = extraClaim(root, implementedId, '实现.mjs', 'implemented', 'export const maxOverage = 10;');
  const observed = extraClaim(root, observedId, '样例回执.json', 'observed', '{"observed_in_fixture":true}');
  const inventory = [...warehouse.inventory, ...[implementedId, observedId].map(id => ({ id, key: id, kind: 'claim' }))];
  const saved = save(root, { ...warehouse, inventory, records: [...warehouse.records, ...implemented, ...observed] });
  const lookup = receipt(root, '106', '0');
  assert.equal(lookup.comparison, 'deviation');
  assert.equal(lookup.verification, 'recorded_observation');
  const byPerspective = Object.fromEntries(lookup.results.map((hit: any) => [hit.record.perspective, hit]));
  assert.equal(byPerspective.required.decision.status, 'rejected');
  assert.equal(byPerspective.required.decision.limit, '105');
  assert.equal(byPerspective.implemented.decision.status, 'allowed');
  assert.equal(byPerspective.implemented.decision.limit, '110');
  assert.equal(byPerspective.implemented.basis[0].path, '实现.mjs');
  assert.equal(byPerspective.observed.decision.verification, 'recorded_observation');
  assert.equal(saved.revision, 1);
  const withoutObservation = project(t);
  save(withoutObservation, { ...warehouse, inventory: inventory.slice(0, -1),
    records: [...warehouse.records, ...extraClaim(withoutObservation, implementedId, '实现.mjs', 'implemented', 'export const maxOverage = 10;')] });
  assert.equal(receipt(withoutObservation, '106', '0').verification, 'unverified');
});

test('A14：受限宿主续查保留可见判断、原始依据和变化位置，读者输出不泄露实现', async t => {
  const root = project(t);
  const { queryKnowledge } = await import(new URL(entry.endsWith('.js') ? './core/query/index.js' : './core/query/index.ts',
    pathToFileURL(entry)).href);
  const implemented = extraClaim(root, implementedId, '私有实现.mjs', 'implemented', 'export const maxOverage = 10;');
  const records = [...warehouse.records, ...implemented];
  const inventory = [...warehouse.inventory, { id: implementedId, key: implementedId, kind: 'claim' }];
  save(root, { ...warehouse, inventory, records });
  const pins = (items: typeof records) => items.map(({ id, revision }) => ({ id, revision }));
  const host = {
    subject: '本地样例调用者', permissionVersion: 'sample-1', cursorKey: Buffer.alloc(32, 42),
    records: pins(records), delivery: pins(warehouse.records), now: () => new Date('2026-12-12T11:30:00Z'),
  };
  const request = { text: 'wms:max_overage', purpose: 'delivery', receipt: {
    conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage' },
    ordered: '100', received: '0', incoming: '106', unit: 'piece',
  } };
  const narrow = await queryKnowledge(root, { ...request, maxTokens: 160 }, host);
  assert.equal(narrow.truncation_reason, 'budget_too_small');
  const resume = { ...request, maxTokens: 10000, cursor: narrow.next_cursor };
  const detailed = await queryKnowledge(root, resume, host);
  assert.equal(detailed.total, 1);
  assert.equal(detailed.results[0].decision.status, 'rejected');
  assert.equal(detailed.results[0].basis[0].path, 'agreement.md');
  writeFileSync(join(root, '私有实现.mjs'), 'export const maxOverage = 9;');
  assert.deepEqual(await queryKnowledge(root, resume, host), detailed);
  writeFileSync(join(root, 'agreement.md'), '待复核');
  assert.equal((await queryKnowledge(root, resume, host)).code, 'CURSOR_INVALID');
  const current = await queryKnowledge(root, { ...request, maxTokens: 10000 }, host);
  assert.equal(current.results[0].decision.code, 'RECONCILE_REQUIRED');
  assert.equal(current.results[0].source_review[0].path, 'agreement.md');
  assert.equal(current.results[0].source_review[0].current_sha256, undefined);
  assert.doesNotMatch(JSON.stringify(current), /私有实现/);
});

test('CQ-02：累计边界、缺少计算口径、适用范围排除、未命中和同类冲突分别返回', t => {
  const root = project(t);
  const ten = { ...rule, value: { ...rule.value, amount: '10' } };
  save(root, { ...warehouse, records: [warehouse.records[0], evidence, ten] });
  for (const [incoming, expected, counted] of [['50', 'allowed', '110'], ['51', 'rejected', '111']]) {
    const decision = receipt(root, incoming, '60').results[0].decision;
    assert.deepEqual([decision.status, decision.counted, decision.limit], [expected, counted, '110']);
  }
  assert.equal(receipt(root, '50', '60', { warehouse: 'B', warehouse_type: 'ordinary', policy: 'allow_overage' }).results[0].decision.status,
    'not_applicable');
  assert.equal(receipt(root, '50', '60', undefined, '不存在的规则').match_status, 'unmatched');

  const partial = project(t);
  const model = structuredClone(warehouse.domains[0]);
  const { aggregation: _aggregation, ...declared } = model.predicates[0].calculation;
  const { aggregation: _known, ...calculation } = ten.calculation!;
  model.predicates[0].calculation = declared as typeof model.predicates[0]['calculation'];
  save(partial, { ...warehouse, domains: [model], records: [warehouse.records[0], evidence, { ...ten, calculation }] });
  const unknown = receipt(partial, '50', '60').results[0].decision;
  assert.equal(unknown.status, 'unknown');
  assert.deepEqual(unknown.missing, ['aggregation']);

  const conflict = project(t);
  save(conflict, { ...warehouse, inventory: [...warehouse.inventory, { id: implementedId, key: implementedId, kind: 'claim' }],
    records: [...warehouse.records, ...extraClaim(conflict, implementedId, '另一份约定.md', 'required', '上限 10%')] });
  const exact = receipt(conflict, '106', '0', undefined, ruleId).results[0];
  assert.equal(exact.decision.status, 'conflict');
  assert.equal(exact.conflicting_claims[0].basis[0].path, '另一份约定.md');
});

test('CQ-03：B 仓缺少完整清单时未知，补齐默认拒绝规则后才判无权，A 仓仍按有效期判断', t => {
  const start = '2026-12-12T00:00:00+08:00';
  const expiry = '2026-12-13T00:00:00+08:00';
  const workflow = inbound.records.find(record => record.kind === 'workflow')!;
  const grant = inbound.records.find(record => record.kind === 'authorization')!;
  const root = project(t);
  const records = inbound.records.filter(record => record.kind !== 'operation_event').map(record =>
    record.id === grant.id ? { ...record, valid_time: { from: start, to: expiry } } : record);
  const first = save(root, { ...inbound, records });
  const lookup = (warehouse: string, at = '2026-12-12T09:00:00+08:00') => cli(root, 'flows', workflow.id, '--operation',
    JSON.stringify({ actor: grant.subject, warehouse, case_id: '样例', state_id: workflow.start_state, action_id: grant.action_ids![0],
      at, operation_key: '本次审核', fields: { quality: 'passed' } })).results[0].operation;
  assert.equal(lookup('B').decision, 'unknown');
  assert.equal(lookup('B').reason, 'AUTHORIZATION_SCOPE_UNCONFIRMED');
  const coverage = ['A', 'B'].map(warehouse => ({ warehouse, action_id: grant.action_ids![0], default: 'deny',
    valid_time: { from: start, to: null } }));
  save(root, { ...inbound, base_digest: first.digest, records: records.map(record => record.id === workflow.id
    ? { ...record, revision: 2, authorization_coverage: coverage } : record) });
  assert.equal(lookup('B').reason, 'NO_AUTHORIZATION');
  assert.equal(lookup('B').decision, 'denied');
  assert.equal(lookup('A').decision, 'allowed');
  assert.equal(lookup('A').authorization.id, grant.id);
  assert.equal(lookup('A', expiry).decision, 'denied');
});

test('CQ-04：按原来源定位流程、验收、正文及作品，新增无旧引用的文件进入集合复核', t => {
  const root = project(t);
  const baseline = cli(root, 'run', 'create');
  const source = { ...evidence, source_id: baseline.source.source_id, source_version: baseline.source.snapshot_id };
  const [process, boundary, body, slides, pdf, unrelated] =
    ['收货提交', '累计边界验收', '超收处理正文', '收货培训课件', '收货手册 PDF', '库存盘点'].map((name, index) => ({
      schema_version: '2.0', id: 'feature_00000000-0000-4000-8000-00000000000' + index,
      kind: 'feature', name, domain: 'wms', lifecycle: 'active', revision: 1,
    }));
  const records = [warehouse.records[0], source, rule, process, boundary, body, slides, pdf, unrelated];
  const input = { ...warehouse, records };
  const first = save(root, input);
  const sources = baseline.task.source_versions;
  const interval = { from: '2026-12-01T00:00:00Z', to: null };
  const pin = ({ id, revision }: { id: string; revision: number }) => ({ id, revision });
  const direct = (owner: typeof process, target: typeof process | typeof rule) =>
    ({ owner: pin(owner), kind: 'direct', target: pin(target), valid_time: interval, reason: '收货依赖清单' });
  writeFileSync(join(root, '.product-docs', 'inputs', 'knowledge.json'), JSON.stringify({
    ...input, base_digest: first.digest, submission_id: 'dependency-map',
    scopes: [{ id: 'ordinary-receipt', inventory_revision: 'fixed-1', completeness: 'complete', pending: [], sources }],
    dependencies: [direct(process, rule), direct(boundary, process), direct(body, process), direct(slides, body), direct(pdf, body),
      { owner: pin(process), kind: 'collection', scope_id: 'ordinary-receipt', sources, object_kind: 'claim',
        conditions: { warehouse_type: 'ordinary' }, results: [pin(rule)], valid_time: interval, reason: '普通仓规则及例外' }],
  }));
  assert.equal(cli(root, 'knowledge', 'submit').status, 'prepared');
  cli(root, 'knowledge', 'publish', 'dependency-map');
  cli(root, 'knowledge', 'rebuild-index');
  const locate = () => cli(root, 'locate', 'agreement.md', '--impact-from', baseline.run_id).impact;
  assert.equal(locate().status, 'current');
  writeFileSync(join(root, 'agreement.md'), '上限变更为 8%');
  const changed = locate();
  assert.equal(changed.status, 'review_required');
  const affected = changed.files.find((file: any) => file.path === 'agreement.md').affected;
  assert.deepEqual(affected.map((item: any) => item.id).sort(), [ruleId, process.id, boundary.id, body.id, slides.id, pdf.id].sort());
  assert.equal(affected.find((item: any) => item.id === pdf.id).via, body.id);
  writeFileSync(join(root, '直送例外.md'), '新增入口：供应商直送须核对凭证');
  const exception = locate().files.find((file: any) => file.path === '直送例外.md');
  assert.equal(exception.basis, 'collection_review');
  assert.equal(exception.affected.find((item: any) => item.id === process.id).scope, 'ordinary-receipt');
  assert.ok(exception.affected.some((item: any) => item.id === slides.id));
  assert.ok(!exception.affected.some((item: any) => item.id === unrelated.id));
  writeFileSync(join(root, 'agreement.md'), agreement);
  rmSync(join(root, '直送例外.md'));
  assert.equal(locate().status, 'current');
});
