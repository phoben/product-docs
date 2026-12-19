import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as maintenance from '../src/core/maintenance/authorization.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const run = promisify(execFile);

async function project(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ontowick ku01 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function cli(root: string, ...args: string[]) {
  const { stdout } = await run(process.execPath, [entry, ...args, '--json'], { cwd: root });
  return JSON.parse(stdout);
}

function authorization(root: string, ...args: string[]) {
  return cli(root, 'maintenance', 'authorization', ...args);
}

const scope = { scope_id: '普通仓收货', materials: ['policy/receiving.md'] };
const model = 'demo/economy';
const policy = { scopes: [scope], models: [model], actions: ['read'], budget_limit: 10 };

async function prepareGrant(root: string, input: unknown = { base_revision: 0, ...policy }) {
  const inputs = join(root, '.product-docs', 'inputs');
  await mkdir(inputs, { recursive: true });
  await writeFile(join(inputs, 'maintenance-authorization.json'), JSON.stringify(input));
}

test('未授权项目只显示待复核且无副作用', async t => {
  const root = await project(t);
  const status = await authorization(root, 'status');
  assert.equal(status.status, 'pending_review');
  assert.equal(status.reason, 'authorization_required');
  assert.deepEqual(await readdir(root), []);
});

test('暂停阻止派工和发布，恢复须确认当前修订，撤回使旧授权失效', async t => {
  const root = await project(t);
  await prepareGrant(root, { base_revision: 0, ...policy, actions: ['dispatch', 'claim', 'submit', 'publish'] });
  const granted = await authorization(root, 'grant', '--yes');
  const context = { authorization: granted.authorization, ...scope, model };
  const forbidden = () => assert.fail('非当前授权不能执行实际操作');
  const paused = await authorization(root, 'pause', '1', '--yes');
  assert.equal(paused.status, 'paused');
  for (const request of [{ ...context, action: 'dispatch', mode: 'closeout', attempt_id: 'batch-1' }, { ...context, action: 'publish' }] as const) {
    const result = await maintenance.withMaintenanceAuthorization(root, request, forbidden);
    assert.equal('reason' in result && result.reason, 'authorization_paused');
  }
  await assert.rejects(authorization(root, 'resume', '1', '--yes'), /修订已变化/);
  const resumed = await authorization(root, 'resume', '2', '--yes');
  assert.equal(resumed.status, 'active');
  const stale = await maintenance.withMaintenanceAuthorization(root, { ...context, action: 'claim' }, forbidden);
  assert.equal('reason' in stale && stale.reason, 'authorization_stale');
  const current = { ...context, authorization: resumed.authorization };
  assert.equal((await maintenance.withMaintenanceAuthorization(root, { ...current, action: 'claim' }, () => '已认领')).status, 'allowed');
  assert.equal((await authorization(root, 'revoke', '3', '--yes')).status, 'revoked');
  for (const action of ['claim', 'submit', 'publish'] as const) {
    const result = await maintenance.withMaintenanceAuthorization(root, { ...current, action }, forbidden);
    assert.equal('reason' in result && result.reason, 'authorization_revoked');
  }
  await assert.rejects(authorization(root, 'resume', '4', '--yes'), /不能恢复/);
});

test('仅显式确认后保存项目授权，默认收尾模式并可查看预算', async t => {
  const root = await project(t);
  await prepareGrant(root);
  await assert.rejects(authorization(root, 'grant'), /--yes/);
  assert.equal((await authorization(root, 'status')).status, 'pending_review');
  const granted = await authorization(root, 'grant', '--yes');
  assert.equal(granted.status, 'active');
  assert.equal(granted.authorization.revision, 1);
  assert.equal(granted.policy.mode, 'closeout');
  assert.deepEqual(granted.budget, { limit: 10, used: 0, reserved: 0, remaining: 10 });
  assert.deepEqual(await authorization(root, 'status'), granted);
});

test('两个会话复用同一授权，项目、范围、材料、模型和动作均按实际请求检查', async t => {
  const root = await project(t);
  const other = await project(t);
  await prepareGrant(root);
  const { authorization: ref } = await authorization(root, 'grant', '--yes');
  const second = await authorization(root, 'status');
  const request = { authorization: ref, ...scope, model, action: 'read' } as const;
  const perform = () => '允许读指定材料';
  assert.deepEqual(second.authorization, ref);
  assert.deepEqual(await maintenance.withMaintenanceAuthorization(root, request, perform), {
    status: 'allowed', value: '允许读指定材料',
  });
  const shouldNeverRun = () => assert.fail('被拒绝的操作不能派工或写知识');
  for (const [target, attempt, reason] of [
    [other, request, 'project_mismatch'],
    [root, { ...request, scope_id: '普通仓收货/超收' }, 'scope_not_allowed'],
    [root, { ...request, materials: ['policy/other.md'] }, 'material_not_allowed'],
    [root, { ...request, model: 'demo/premium' }, 'model_not_allowed'],
    [root, { ...request, action: 'dispatch', mode: 'closeout', attempt_id: 'batch-1' }, 'action_not_allowed'],
    [root, { ...request, action: 'submit' }, 'action_not_allowed'],
    [root, { ...request, action: 'publish' }, 'action_not_allowed'],
  ] as const) {
    const result = await maintenance.withMaintenanceAuthorization(target, attempt, shouldNeverRun);
    assert.equal(result.status, 'denied');
    assert.equal('reason' in result && result.reason, reason);
  }
  const noAuthorization = await maintenance.withMaintenanceAuthorization(other, { ...request, authorization: undefined }, shouldNeverRun);
  assert.equal(noAuthorization.status, 'pending_review');
  assert.deepEqual(await readdir(other), []);
});

test('并发派工按稳定批次原子预留，结算重放只记一次', async t => {
  const root = await project(t);
  await prepareGrant(root, { base_revision: 0, ...policy, actions: ['dispatch'] });
  const granted = await authorization(root, 'grant', '--yes');
  const request = { ...scope, model, authorization: granted.authorization, action: 'dispatch', mode: 'closeout' } as const;
  const first = { ...request, attempt_id: 'batch-1' };
  const forbidden = () => assert.fail('未预留额度不能派工');
  const withoutReservation = await maintenance.withMaintenanceAuthorization(root, first, forbidden);
  assert.equal('reason' in withoutReservation && withoutReservation.reason, 'budget_reservation_required');
  const moduleUrl = new URL('../src/core/maintenance/authorization.ts', import.meta.url).href;
  const child = `import { reserveMaintenanceBudget } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(await reserveMaintenanceBudget(process.cwd(), JSON.parse(process.argv[1]), 7)));`;
  const attempts = [first, { ...request, attempt_id: 'batch-2' }];
  const outcomes = await Promise.all(attempts.map(async attempt => {
    const result = await run(process.execPath, ['--input-type=module', '--eval', child, JSON.stringify(attempt)], { cwd: root });
    return JSON.parse(result.stdout);
  }));
  assert.deepEqual(outcomes.map(result => result.status).sort(), ['denied', 'reserved']);
  assert.equal(outcomes.find(result => result.status === 'denied').reason, 'budget_exceeded');
  const winner = attempts[outcomes.findIndex(result => result.status === 'reserved')];
  assert.equal((await maintenance.reserveMaintenanceBudget(root, winner, 7)).status, 'reserved');
  assert.deepEqual((await authorization(root, 'status')).budget, { limit: 10, used: 0, reserved: 7, remaining: 3 });
  assert.equal((await maintenance.withMaintenanceAuthorization(root, winner, () => '已登记派工')).status, 'allowed');
  const settlement = { authorization: request.authorization, attempt_id: winner.attempt_id, outcome: 'settle', used_units: 5 } as const;
  const booked = await Promise.all([
    maintenance.finalizeMaintenanceBudget(root, settlement), maintenance.finalizeMaintenanceBudget(root, settlement),
  ]);
  assert.deepEqual(booked.map(result => result.status), ['settled', 'settled']);
  const changed = await maintenance.finalizeMaintenanceBudget(root, { ...settlement, used_units: 6 });
  assert.equal('reason' in changed && changed.reason, 'budget_attempt_conflict');
  assert.deepEqual((await authorization(root, 'status')).budget, { limit: 10, used: 5, reserved: 0, remaining: 5 });
});

const authorizationModule = new URL('../src/core/maintenance/authorization.ts', import.meta.url).href;
const ledgerFile = join('.product-docs', 'maintenance', 'authorization.json');

function injectLedgerReplace(mode: 'once' | 'always') {
  return `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { rename } = fs;
    const mode = ${JSON.stringify(mode)};
    let tripped = false;
    let injected = 0;
    fs.rename = async (source, target) => {
      const dest = String(target).replaceAll('\\\\', '/');
      const src = String(source).replaceAll('\\\\', '/');
      if (dest.endsWith('/authorization.json') && src.includes('/authorization.json.') && src.endsWith('.tmp')) {
        if (mode === 'always' || !tripped) {
          tripped = true;
          injected += 1;
          throw Object.assign(new Error('ledger replace busy'), { code: 'EPERM' });
        }
      }
      return rename(source, target);
    };
    syncBuiltinESMExports();
    const maintenance = await import(${JSON.stringify(authorizationModule)});
  `;
}

async function grantedDispatch(root: string) {
  await prepareGrant(root, { base_revision: 0, ...policy, actions: ['dispatch'] });
  const granted = await authorization(root, 'grant', '--yes');
  return {
    granted,
    request: {
      ...scope, model, authorization: granted.authorization, action: 'dispatch', mode: 'closeout', attempt_id: 'batch-eperm',
    } as const,
  };
}

test('Windows 授权台账首次替换遇到瞬时 EPERM 后仍只预留一次', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await project(t);
  const { granted, request } = await grantedDispatch(root);
  const before = await readFile(join(root, ledgerFile), 'utf8');
  const script = `
    ${injectLedgerReplace('once')}
    const reserved = await maintenance.reserveMaintenanceBudget(process.cwd(), ${JSON.stringify(request)}, 7);
    const replay = await maintenance.reserveMaintenanceBudget(process.cwd(), ${JSON.stringify(request)}, 7);
    const status = await maintenance.readMaintenanceAuthorization(process.cwd());
    console.log(JSON.stringify({ reserved, replay, status, tripped, injected }));
  `;
  const ran = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.tripped, true);
  assert.equal(output.injected, 1);
  assert.equal(output.reserved.status, 'reserved');
  assert.equal(output.replay.status, 'reserved');
  assert.deepEqual(output.status.budget, { limit: 10, used: 0, reserved: 7, remaining: 3 });
  const after = JSON.parse(await readFile(join(root, ledgerFile), 'utf8'));
  assert.equal(after.ledger.length, 1);
  assert.equal(after.ledger[0].attempt_id, request.attempt_id);
  assert.equal(after.authorization.revision, granted.authorization.revision);
  assert.notEqual(await readFile(join(root, ledgerFile), 'utf8'), before);
  const leftovers = (await readdir(join(root, '.product-docs', 'maintenance'))).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('Windows 授权台账替换持续 EPERM 时保留旧状态且不视为成功', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await project(t);
  const { request } = await grantedDispatch(root);
  const before = await readFile(join(root, ledgerFile), 'utf8');
  const script = `
    ${injectLedgerReplace('always')}
    try {
      const reserved = await maintenance.reserveMaintenanceBudget(process.cwd(), ${JSON.stringify(request)}, 7);
      console.log(JSON.stringify({ status: 'returned', reserved, injected }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', code: error.code, injected }));
    }
  `;
  const ran = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.equal(output.code, 'EPERM');
  assert.equal(output.injected, 8);
  assert.equal(await readFile(join(root, ledgerFile), 'utf8'), before);
  assert.deepEqual((await authorization(root, 'status')).budget, { limit: 10, used: 0, reserved: 0, remaining: 10 });
  const leftovers = (await readdir(join(root, '.product-docs', 'maintenance'))).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('非 Windows 授权台账替换遇到 EPERM 时停止且不重试', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await project(t);
  const { request } = await grantedDispatch(root);
  const before = await readFile(join(root, ledgerFile), 'utf8');
  const script = `
    ${injectLedgerReplace('once')}
    try {
      const reserved = await maintenance.reserveMaintenanceBudget(process.cwd(), ${JSON.stringify(request)}, 7);
      console.log(JSON.stringify({ status: 'returned', reserved, injected }));
    } catch (error) {
      console.log(JSON.stringify({ status: 'stopped', code: error.code, injected }));
    }
  `;
  const ran = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const output = JSON.parse(ran.stdout);
  assert.equal(output.status, 'stopped');
  assert.equal(output.code, 'EPERM');
  assert.equal(output.injected, 1);
  assert.equal(await readFile(join(root, ledgerFile), 'utf8'), before);
  const leftovers = (await readdir(join(root, '.product-docs', 'maintenance'))).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('升级及补充额度保留已选静默模式，扩大范围需要重新确认', async t => {
  const root = await project(t);
  const inputs = join(root, '.product-docs', 'inputs');
  await mkdir(inputs, { recursive: true });
  await writeFile(join(inputs, 'init.json'), JSON.stringify({ hosts: ['codex'], hooks: false }));
  await cli(root, 'init', '--yes');
  await cli(root, 'upgrade');
  assert.equal((await authorization(root, 'status')).status, 'pending_review');
  await prepareGrant(root, { base_revision: 0, ...policy, mode: 'silent', actions: ['dispatch'] });
  const before = await authorization(root, 'grant', '--yes');
  await cli(root, 'upgrade');
  assert.deepEqual(await authorization(root, 'status'), before);

  const expanded = { base_revision: 1, ...policy, actions: ['dispatch'], budget_limit: 20,
    scopes: [scope, { scope_id: '退货', materials: ['policy/returns.md'] }] };
  await prepareGrant(root, expanded);
  await assert.rejects(authorization(root, 'grant'), /--yes/);
  assert.deepEqual(await authorization(root, 'status'), before);
  const after = await authorization(root, 'grant', '--yes');
  assert.equal(after.policy.mode, 'silent');
  assert.equal(after.policy.scopes.length, 2);
  assert.equal(after.budget.limit, 20);
  const wrongMode = await maintenance.reserveMaintenanceBudget(root, {
    authorization: after.authorization, ...scope, action: 'dispatch', mode: 'closeout', model, attempt_id: 'batch-1',
  }, 3);
  assert.equal('reason' in wrongMode && wrongMode.reason, 'mode_not_allowed');
  await assert.rejects(authorization(root, 'grant', '--yes'), /修订已变化/);
});

test('撤回后能释放原预留，旧批次不能挪作新派工，已用额度随项目保留', async t => {
  const root = await project(t);
  await prepareGrant(root, { base_revision: 0, ...policy, actions: ['dispatch'] });
  const granted = await authorization(root, 'grant', '--yes');
  const context = { authorization: granted.authorization, ...scope, action: 'dispatch', mode: 'closeout', model } as const;
  const completed = { ...context, attempt_id: 'batch-complete' };
  const cancelled = { ...context, attempt_id: 'batch-cancelled' };
  assert.equal((await maintenance.reserveMaintenanceBudget(root, completed, 4)).status, 'reserved');
  assert.equal((await maintenance.finalizeMaintenanceBudget(root, { ...completed, outcome: 'settle', used_units: 4 })).status, 'settled');
  assert.equal((await maintenance.reserveMaintenanceBudget(root, cancelled, 6)).status, 'reserved');
  await authorization(root, 'revoke', '1', '--yes');
  assert.equal((await maintenance.finalizeMaintenanceBudget(root, { ...cancelled, outcome: 'release' })).status, 'released');
  assert.equal((await maintenance.finalizeMaintenanceBudget(root, { ...cancelled, outcome: 'release' })).status, 'released');
  await prepareGrant(root, { base_revision: 2, ...policy, budget_limit: 3 });
  await assert.rejects(authorization(root, 'grant', '--yes'), /不能低于已用和已预留/);
  await prepareGrant(root, { base_revision: 2, ...policy, actions: ['dispatch'] });
  const current = await authorization(root, 'grant', '--yes');
  assert.deepEqual(current.budget, { limit: 10, used: 4, reserved: 0, remaining: 6 });
  const replay = await maintenance.reserveMaintenanceBudget(root, { ...cancelled, authorization: current.authorization }, 6);
  assert.equal('reason' in replay && replay.reason, 'budget_attempt_conflict');
});
