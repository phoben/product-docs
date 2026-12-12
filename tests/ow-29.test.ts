import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import warehouse from '../fixtures/ow-03/warehouse.json' with { type: 'json' };
import inbound from '../fixtures/ow-04/inbound.json' with { type: 'json' };

const entry = process.env.OW29_ENTRY ? resolve(process.env.OW29_ENTRY) : fileURLToPath(new URL('../src/index.ts', import.meta.url));
const interval = { from: '2026-12-01T00:00:00Z', to: null };
const initialTime = '2026-12-12T11:30:00Z';
const pin = ({ id, revision }: { id: string; revision: number }) => ({ id, revision });
const feature = (key: string) => ({
  schema_version: '2.0', kind: 'feature', id: 'feature_00000000-0000-4000-8000-00000000000' + key,
  name: '收货复核 ' + key, domain: 'wms', revision: 1, lifecycle: 'active',
});

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '集合 复核-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.product-docs', 'inputs'), { recursive: true });
  writeFileSync(join(root, 'agreement.md'), readFileSync(new URL('../fixtures/ow-03/agreement.md', import.meta.url)));
  const clock = join(root, '.product-docs', 'clock.mjs');
  writeFileSync(clock, "import { mock } from 'node:test'; mock.timers.enable({ apis: ['Date'], now: new Date(process.env.OW29_TIME) });");
  let now = initialTime;
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(clock).href, entry, ...args, '--json'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, OW29_TIME: now }, timeout: 15000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const submit = (input: unknown) => {
    writeFileSync(join(root, '.product-docs', 'inputs', 'knowledge.json'), JSON.stringify(input));
    const answer = cli('knowledge', 'submit');
    assert.equal(answer.status, 'prepared', JSON.stringify(answer));
    return answer;
  };
  return { root, cli, submit, clock: (at: string) => { now = at; } };
}

test('空例外集合按变更的旧值与新值复查，交叠限定到供应商，环终止', t => {
  const { cli, submit } = project(t);
  const run = cli('run', 'create');
  const sources = run.task.source_versions;
  const [a, b, c, manual] = ['1', '2', '3', '4'].map(feature);
  const [action, evidence, claim] = warehouse.records;
  const source = { ...evidence, source_id: run.source.source_id, source_version: run.source.snapshot_id };
  const domains = structuredClone(warehouse.domains);
  domains[0].predicates[0].qualifiers.warehouse.push('B', 'C');
  domains[0].predicates[0].qualifiers.supplier.push('甲', '乙');
  const id = 'claim_00000000-0000-4000-8000-000000000009';
  const key = 'supplier-exception';
  const scopes = ['A', 'B', 'C'].map(id => ({ id, inventory_revision: '固定盘点', sources, completeness: 'complete', pending: [] }));
  const direct = (owner: typeof a, target: typeof a) => ({ kind: 'direct', owner: pin(owner), target: pin(target),
    valid_time: interval, reason: '正文和业务规则互相引用' });
  const dependencies = [...[a, b, c].map((owner, index) => ({ owner: pin(owner), kind: 'collection', scope_id: scopes[index].id,
    sources, object_kind: 'claim', conditions: { warehouse: scopes[index].id, supplier: ['甲', '乙'] }, results: [],
    valid_time: interval, reason: '各仓供应商例外' })), direct(manual, a), direct(a, manual)];
  const base = { ...warehouse, domains, scopes, dependencies, records: [action, source, claim, a, b, c, manual] };
  let digest: string | null = null;
  const save = (step: number, location?: string, lifecycle = 'active', scopeUnclear = false) => {
    const exception = { ...claim, id, key, revision: step, name: '供应商例外', lifecycle,
      conditions: { ...claim.conditions, warehouse: location, supplier: '甲' } };
    const input = { ...base, base_digest: digest, submission_id: 'step-' + step,
      dependencies: scopeUnclear ? base.dependencies.map(dep => 'scope_id' in dep && dep.scope_id === 'A'
        ? { ...dep, conditions: { ...dep.conditions, supplier: { mode: 'unknown' } } } : dep) : base.dependencies,
      records: location ? base.records.flatMap(record => record.id === source.id
        ? [{ ...source, revision: 2, supports: [claim.id, id] }, exception] : [record]) : base.records,
      inventory: location ? [...base.inventory, { kind: 'claim', id, key }] : base.inventory };
    const preview = submit(input);
    digest = cli('knowledge', 'publish', input.submission_id).digest;
    return preview.diff.impact;
  };
  save(1);
  const selected = (report: any) => report.causes.filter((cause: any) => cause.changed === id && cause.kind === 'collection');
  const added = selected(save(2, 'A'));
  assert.deepEqual(added.map((item: any) => [item.scope, item.intersection]), [['A',
    { warehouse: ['A'], supplier: ['甲'], policy: ['allow_overage'], warehouse_type: ['ordinary'] }]]);
  assert.deepEqual(added[0].affected.map((item: any) => item.path), [[id, a.id], [id, a.id, manual.id]]);
  assert.deepEqual([...new Set(selected(save(3, 'B')).map((item: any) => item.scope))].sort(), ['A', 'B']);
  assert.deepEqual([...new Set(selected(save(4, 'B', 'retired')).map((item: any) => item.scope))], ['B']);
  const unknown = selected(save(5, 'A', 'active', true));
  assert.deepEqual(unknown.map((item: any) => [item.scope, item.expanded]), [['A', true]]);
  assert.deepEqual(unknown[0].intersection.warehouse, ['A']);
});

test('只改词表和谓词也能沿各自的依赖定位旧结论', t => {
  const { cli, submit } = project(t);
  const sources = cli('run', 'create').task.source_versions;
  const [owner, unrelated] = ['1', '2'].map(feature);
  const term = { ...feature('3'), id: 'term_00000000-0000-4000-8000-000000000003', kind: 'term', name: '超收' };
  const input = { ...warehouse, scopes: [{ id: 'warehouse', inventory_revision: '固定盘点', sources, completeness: 'complete', pending: [] }] };
  const next = (id: string, base_digest: string | null, name: string, version: string, addPredicateValue: boolean) => {
    const domains = structuredClone(warehouse.domains);
    domains[0].version = version;
    if (addPredicateValue) domains[0].predicates[0].qualifiers.warehouse.push('B');
    const termRecord = { ...term, name, revision: name === term.name ? 1 : 2 };
    return { ...input, base_digest, submission_id: id, domains,
      records: [...warehouse.records.map(record => record.kind === 'claim' && version !== '1.2'
        ? { ...record, model_versions: { ...record.model_versions, wms: version }, revision: 2 } : record), termRecord, owner, unrelated],
      dependencies: [
        { owner: pin(owner), kind: 'direct', target: pin(termRecord), valid_time: interval, reason: '正文使用术语' },
        { owner: pin(owner), kind: 'model', target: { namespace: 'wms', version, definition: 'wms:max_overage' },
          valid_time: interval, reason: '正文解释收货上限谓词' },
      ] };
  };
  submit(next('baseline', null, term.name, '1.2', false));
  const first = cli('knowledge', 'publish', 'baseline');
  const rename = submit(next('term', first.digest, '超额收货', '1.2', false));
  const affectedByTerm = rename.diff.impact.causes.filter((cause: any) => cause.kind === 'term');
  assert.ok(affectedByTerm.length);
  assert.ok(affectedByTerm.every((cause: any) => cause.affected.some((item: any) => item.id === owner.id) &&
    !cause.affected.some((item: any) => item.id === unrelated.id)));
  const second = cli('knowledge', 'publish', 'term');
  const fixed = cli('run', 'create');
  const model = submit(next('model', second.digest, '超额收货', '1.3', true));
  assert.ok(model.diff.impact.causes.some((cause: any) => cause.kind === 'model' &&
    cause.changed === 'wms:max_overage' && cause.affected.some((item: any) => item.id === owner.id)));
  cli('knowledge', 'publish', 'model');
  const impact = cli('locate', owner.id, '--impact-from', fixed.run_id).impact;
  assert.equal(impact.status, 'review_required');
  assert.deepEqual(impact.files, []);
  assert.deepEqual(impact.knowledge_baseline, { digest: second.digest, revision: second.revision });
  assert.ok(impact.semantic.some((cause: any) => cause.kind === 'model' && cause.changed === 'wms:max_overage'));
});

test('无文件事件到期仍复核授权及关联流程，撤回检查集修改可恢复原状态', t => {
  const { root, cli, submit, clock } = project(t);
  const run = cli('run', 'create');
  const sources = run.task.source_versions;
  const expiry = '2026-12-12T12:00:00Z';
  const grants = inbound.records.filter(record => record.kind === 'authorization');
  const grant = grants[0];
  const workflow = inbound.records.find(record => record.kind === 'workflow')!;
  const input = { ...inbound, submission_id: 'authorizations',
    records: inbound.records.map(record => record.id === grant.id && record.kind === 'authorization'
      ? { ...record, valid_time: { ...record.valid_time, to: expiry } } : record),
    dependencies: [{ owner: pin(workflow), kind: 'collection', object_kind: 'authorization', scope_id: 'A', sources,
      conditions: { warehouse: 'A' }, results: [pin(grant)], reason: '入库授权集合', valid_time: interval }],
    scopes: [{ id: 'A', inventory_revision: '固定盘点', sources, completeness: 'complete', pending: [] }] };
  submit(input);
  const first = cli('knowledge', 'publish', 'authorizations');
  const revised = submit({ ...input, base_digest: first.digest, submission_id: 'changed-expiry',
    records: input.records.map(record => record.id === grant.id && record.kind === 'authorization'
      ? { ...record, revision: 2, valid_time: { ...record.valid_time, to: '2026-12-13T12:00:00Z' } } : record),
    dependencies: input.dependencies.map(item => ({ ...item, results: [{ ...pin(grant), revision: 2 }] })) });
  assert.ok(revised.diff.impact.causes.some((cause: any) => cause.kind === 'authorization' && cause.changed === grant.id));
  const locate = () => cli('locate', workflow.id, '--impact-from', run.run_id).impact;
  const initial = locate();
  assert.equal(initial.status, 'current');
  assert.equal(initial.next_check_at, '2026-12-12T12:00:00.000Z');
  clock(expiry);
  const atExpiry = locate();
  assert.equal(atExpiry.status, 'review_required');
  assert.deepEqual(atExpiry.files, []);
  const expired = atExpiry.semantic.find((cause: any) => cause.kind === 'authorization_expired');
  assert.equal(expired.changed, grant.id);
  assert.ok(expired.affected.some((item: any) => item.id === workflow.id && item.path[0] === grant.id));
  clock(initialTime);
  assert.equal(locate().status, 'current');
  const directory = join(root, '.product-docs', 'quality');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'check-set.json'), JSON.stringify({ version: '1.0' }));
  const checked = locate();
  assert.deepEqual(checked.files, []);
  assert.equal(checked.status, 'review_required');
  const check = checked.semantic.find((cause: any) => cause.kind === 'check_set');
  assert.equal(check.before.version, '2.0');
  assert.equal(check.after.version, '1.0');
  assert.ok(check.affected.some((item: any) => item.id === workflow.id));
  rmSync(join(directory, 'check-set.json'));
  assert.equal(locate().status, 'current');
});

test('关掉监听后全量来源对账发现未知入口，重复查询保留同一份待办', t => {
  const { root, cli, submit } = project(t);
  const run = cli('run', 'create');
  const sources = run.task.source_versions;
  const owner = feature('1');
  const [action, evidence, claim] = warehouse.records;
  submit({ ...warehouse, submission_id: 'baseline', records: [action, claim, owner,
    { ...evidence, source_id: run.source.source_id, source_version: run.source.snapshot_id }],
    dependencies: [{ owner: pin(owner), kind: 'collection', object_kind: 'claim', scope_id: 'receiving',
      sources, conditions: { warehouse: 'A' }, results: [], reason: 'A 仓收货例外', valid_time: interval }],
    scopes: [{ id: 'receiving', inventory_revision: '固定盘点', sources, completeness: 'complete', pending: [] }] });
  cli('knowledge', 'publish', 'baseline');
  const locate = () => cli('locate', owner.id, '--impact-from', run.run_id).impact;
  assert.equal(locate().status, 'current');
  writeFileSync(join(root, '新增入口.md'), '该入口尚未映射');
  writeFileSync(join(root, '外部配置.md'), '未找到授权配置的来源归属');
  const queue = join(root, '.product-docs', 'investigation', 'impact');
  mkdirSync(join(root, '.product-docs', 'investigation'), { recursive: true });
  writeFileSync(queue, '模拟写入受阻');
  assert.ok(locate().investigation_todos.every((item: any) => item.code === 'INVESTIGATION_TODO_UNSAVED'));
  rmSync(queue);
  const changes = locate();
  assert.deepEqual(changes.files.map((item: any) => item.path).sort(), ['外部配置.md', '新增入口.md']);
  assert.deepEqual(changes.investigation_todos.map((item: any) => item.path).sort(), ['外部配置.md', '新增入口.md']);
  assert.ok(changes.investigation_todos.every((item: any) => item.status === 'pending'));
  assert.deepEqual(locate().investigation_todos, changes.investigation_todos);
  assert.equal(readdirSync(queue).length, 2);
  rmSync(join(root, '新增入口.md'));
  rmSync(join(root, '外部配置.md'));
  assert.equal(locate().status, 'current');
  assert.equal(readdirSync(queue).length, 2);
});
