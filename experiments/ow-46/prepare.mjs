import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [projectArg, entryArg = 'dist/index.js', runLog, recovery] = process.argv.slice(2);
assert.ok(projectArg, '请指定独立 ERPNext 工作树');
const project = resolve(projectArg);
const entry = resolve(entryArg);
const sourceCommit = '835041c951e2b8e33c6c8c7362a16b704d6232ec';
const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), sourceCommit);
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');

const save = (path, data) => {
  const target = join(project, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, JSON.stringify(data, null, 2));
};
const input = (name, data) => save('.product-docs/inputs/' + name + '.json', data);
const cli = (code, ...args) => {
  const execution = spawnSync(process.execPath, [entry, ...args, '--json'], {
    cwd: project, encoding: 'utf8', maxBuffer: 192 * 1024 * 1024,
  });
  assert.equal(execution.status, code, String(execution.error ?? (execution.stderr || execution.stdout)).slice(0, 2000));
  return JSON.parse(execution.stdout || execution.stderr);
};
const command = (...args) => cli(0, ...args);
const run = runLog ? JSON.parse(readFileSync(runLog, 'utf8')) : command('run', 'create');
assert.equal(resolve(run.source.root), project);
const stock = 'erpnext/stock/doctype/purchase_receipt/purchase_receipt.py';
const accounting = 'erpnext/accounts/doctype/purchase_invoice/purchase_invoice.py';
const shared = 'erpnext/controllers/status_updater.py';
const scope = 'procurement-receipt';
const items = [
  ['P1', 'buying', 'interface', stock, '"target_field": "received_qty"', '收货单按订单行回写累计收货量和订单收货进度'],
  ['P2', 'buying', 'interface', shared, 'second_source_condition', '超收比较按订单行合并已提交收货及直接过账发票，换算计量单位'],
  ['P3', 'buying', 'test', 'erpnext/stock/doctype/purchase_receipt/test_purchase_receipt.py',
    'test_po_invoice_split_over_receipts_nets_their_returns', null],
  ['S1', 'stock', 'interface', stock, 'def on_submit(self)', '提交收货单先更新和校验前置单据，再做库存过账及总账'],
  ['S2', 'stock', 'configuration', shared, 'if qty_or_amount == "qty" and not qty_allowance:', '超收比例优先用物料非零值，零或空回退库存设置，超额开票用独立金额配置'],
  ['S3', 'stock', 'permission', shared, 'role_allowed_to_over_deliver_receive', '超收使用库存授权角色，超限超过 0.01 个百分点时无角色报错，有角色警告'],
  ['F1', 'accounts', 'interface', accounting, 'def update_status_updater_args(self)', '直接更新库存的采购发票也将累计收货写回订单并使用共享超收校验'],
  ['F2', 'accounts', 'configuration', shared, 'role_allowed_to_over_bill', '金额超限使用财务授权角色，内部供应商金额例外不等于数量放行'],
  ['F3', 'accounts', 'interface', accounting, 'self.update_stock_ledger()', '更新库存的采购发票写库存明细，提交仍进入总账处理'],
];
const id = (kind, n) => kind + '_00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const source = (path, locator) => ({ source_id: run.source.source_id, path, locator });
const clues = items.map(([key, , view, path, locator, title]) => ({
  ...source(path, locator), id: key, view, note: title ?? '订单取消和退货口径待完整核对',
  disposition: 'included', reason: '冻结范围中的公开源码线索',
}));
const targets = items.map(([key], index) => ({
  id: id('claim', index + 1), key, kind: 'claim', clue_id: key,
}));
input('inventory', {
  scope, base_digest: null, run_id: run.run_id, unavailable_sources: [],
  views: ['menu', 'permission', 'interface', 'configuration', 'background', 'test', 'requirement', 'runtime'].map(view => ({
    view, status: ['menu', 'background', 'requirement', 'runtime'].includes(view) ? 'unreachable' : 'inspected',
    reason: '本轮限公开源码、配置及现有测试资料，待实际环境复核',
  })),
  clues,
});
const continuing = recovery === 'resume';
const candidates = continuing ? command('inventory', 'read', 'candidates', scope) : command('inventory', 'save', 'candidates');
input('inventory', { scope, base_digest: null, candidates_revision: candidates.revision, targets });
const expected = continuing ? command('inventory', 'read', 'expected', scope) : command('inventory', 'save', 'expected');

input('investigation', { run_id: run.run_id, inventory_scope: scope, max_items: 1, lease_seconds: 120,
  scopes: [{ id: 'buying', title: '采购' }, { id: 'stock', title: '库存' }, { id: 'accounts', title: '财务' }],
});
const findings = items.filter(([, area]) => area === 'buying').map(([key, , , path, locator, title]) => ({
  kind: 'rule', title: title ?? '订单取消和退货口径', detail: title ?? '待完整核对', state: title ? 'supported' : 'unknown',
  sources: title ? [source(path, locator)] : [],
}));
const plan = continuing ? null : command('knowledge', 'create');
let rejected;
let submitted;
if (!continuing) {
  const first = command('knowledge', 'claim', 'ow46-first-process');
  assert.equal(first.scope.id, 'buying');
  // 固定来源必须拒绝无法回查的结论。
  save(first.result_input, { findings: [{ ...findings[0], sources: [source(stock, 'OW46 无效定位')] }] });
  rejected = cli(1, 'knowledge', 'submit', 'buying', first.token);
  assert.match(rejected.message, /固定来源/);
  save(first.result_input, { findings });
  submitted = command('knowledge', 'submit', 'buying', first.token);
}
const before = command('knowledge', 'investigation', 'buying');
assert.deepEqual(before.candidate.findings, findings);
command('knowledge', 'resume');
const interrupted = command('knowledge', 'claim', 'ow46-first-process');
assert.equal(interrupted.scope.id, 'stock');
// 每个 CLI 调用使用独立进程。停下原领取者，保留已提交候选，显式暂停后接续。
command('knowledge', 'pause');
const resumed = command('knowledge', 'resume');
assert.deepEqual(resumed.full, { completed: 1, total: 3 });
const recovered = command('knowledge', 'claim', 'ow46-resumed-process');
assert.equal(recovered.scope.id, 'stock');
assert.notEqual(recovered.token, interrupted.token);
const retained = command('knowledge', 'investigation', 'buying');
assert.equal(retained.candidate.digest, submitted?.candidate_digest ?? before.candidate.digest);

const valid = { from: '2026-01-01T00:00:00Z', to: null };
const base = (kind, n, name) => ({ schema_version: '2.0', kind, id: id(kind, n),
  name, revision: 1, lifecycle: 'active',
});
const records = items.flatMap(([key, , , path, locator, title], n) => {
  if (!title) return [];
  const action = base('action', n + 1, key + ' 公开源码行为');
  const claim = { ...base('claim', n + 1, title), key, subject: action.id, predicate: 'procure:source_observed',
    model_versions: { core: '1.0', procure: '1.0' }, value: true, conditions: {},
    perspective: 'implemented', valid_time: valid, record_time: valid, evidence_ids: [id('evidence', n + 1)],
  };
  const evidence = {
    ...base('evidence', n + 1, key + ' 公开源码'), ...source(path, locator),
    source_version: run.source.snapshot_id, collected_at: valid.from, method: '源码检查',
    sha256: createHash('sha256').update(readFileSync(join(project, path))).digest('hex'), supports: [claim.id],
  };
  return [action, evidence, claim];
});
const data = {
  schema_version: '2.0', project_id: id('project', 46), base_digest: null,
  domains: [{ namespace: 'procure', version: '1.0', requires: { core: '1.0' },
    predicates: [{ id: 'procure:source_observed', subject_kind: 'action', range: 'boolean',
      cardinality: { min: 1, max: 1 }, qualifiers: {} }] }],
  inventory: targets.filter(target => target.key !== 'P3').map(({ clue_id, ...target }) => target),
  records,
};
input('knowledge', data);
const published = command('knowledge', 'save');
const search = command('search', '超收');
assert.equal(published.revision, 1);
assert.equal(search.total, 4);
console.log(JSON.stringify({
  sourceCommit, sourceSnapshot: run.source.snapshot_id, run: run.run_id,
  candidates: candidates.digest, expected: expected.digest, plan: plan?.full,
  invalidReference: rejected?.message, submitted: retained.candidate.digest,
  resumed: resumed.full, recoveredScope: recovered.scope.id, recoveredAttempts: recovered.scope.attempts,
  published, search,
}, null, 2));
