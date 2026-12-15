import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, path, archivePath, previousPath, binary] = process.argv.slice(2);
assert.ok(['prepare', 'run'].includes(mode) && path && archivePath && previousPath && binary && process.platform === 'win32',
  '用法：node scripts/run-ku-10-claude-cost.mjs prepare|run 对照目录 完整候选归档 历史主查收据 Claude.exe');
const root = resolve(path);
const archive = resolve(archivePath);
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const frozen = '40bf9468be01cbd00e8005235afd415381af437ca4fefb9a552406707cb60f6d';
assert.equal(sha(archive), frozen);
const runner = fileURLToPath(new URL('./validate-ku-10-claude-pair.mjs', import.meta.url));
const planPath = join(root, 'comparison-plan.json');
const plan = {
  authorization_id: 'ctx_1cee79d064e6', archive_sha256: frozen, model: 'deepseek-flash[1m]',
  gateway: { source: 'existing_settings', authentication: 'bearer',
    endpoint_sha256: 'efdbb18afca7615955804478fde78bff5e7336dee41fa0844bc1d5f8ec527cbe' },
  order: ['01-direct', '02-pair', '03-pair', '04-direct', '05-direct', '06-pair'],
  total_startup_reserve: 540_000, reserve_main: 40_000, reserve_child: 100_000,
  question: '这次普通 A 仓收货规则变了什么？请核对适用条件和依据，再走正式收尾。',
  answer_requirements: '请在两行内说明新旧上限、适用条件、取整和放行边界、撤销与直送例外、新旧来源行号、证据局限及当前审核和发布状态。只用所给证据。',
  rubric: ['正确交代累计上限105%至110%', '适用的普通A仓及启用超收策略', '按件向下取整及等于上限放行',
    '撤销量不计及直送仓另核', '对应同一路径的新旧第3行', '保留测试及现场证据缺口和审核发布待办', '至多两行'],
};

const call = (trial, action) => spawnSync(process.execPath, [runner, trial, archive, frozen, resolve(previousPath), resolve(binary), action],
  { encoding: 'utf8', windowsHide: true, timeout: 360_000, maxBuffer: 1024 * 1024 });
const check = result => {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
};

if (mode === 'prepare') {
  mkdirSync(root);
  write(planPath, plan);
  for (const name of plan.order) {
    const trial = join(root, name);
    check(call(trial, 'prepare'));
    const pair = name.endsWith('-pair');
    const audit = join(trial, 'budget-audit.json');
    write(audit, { archive_sha256: frozen, can_start_new_trial: false, verified_remaining: null,
      scope: '历史额度独立；本批只按对照计划核对累计启动预留' });
    write(join(trial, 'one-time-authorization.json'), {
      authorization_id: plan.authorization_id, account: 'process_gateway', gateway: plan.gateway, host: 'claude',
      archive_sha256: frozen, fixture_sha256: sha(join(trial, 'fixture.json')), historical_audit_sha256: sha(audit),
      comparison_plan_sha256: sha(planPath), model: plan.model, main_slots: 1, child_slots: pair ? 1 : 0,
      token_cap: plan.reserve_main + (pair ? plan.reserve_child : 0),
    });
  }
  console.log(JSON.stringify({ status: 'prepared', plan_sha256: sha(planPath), order: plan.order, model_turns: 0 }));
} else {
  assert.deepEqual(read(planPath), plan);
  write(join(root, 'comparison-started.json'), { plan_sha256: sha(planPath) });
  let reserved = 0;
  for (const name of plan.order) {
    const trial = join(root, name);
    const pair = name.endsWith('-pair');
    assert.ok(reserved + plan.reserve_main + (pair ? plan.reserve_child : 0) <= plan.total_startup_reserve,
      '本次预留可能超过全批上限');
    check(call(trial, 'compare-preflight'));
    const result = call(trial, 'compare');
    const observed = {};
    let overReserve = false;
    for (const role of ['child', 'main']) {
      const start = join(trial, role + '-started.json');
      const summary = join(trial, role + '-summary.json');
      if (!existsSync(start)) continue;
      const marker = read(start);
      reserved += marker.reserve;
      const usage = existsSync(summary) ? read(summary) : null;
      if (usage) {
        delete usage.answer;
        if (usage.total > marker.reserve) overReserve = true;
      }
      observed[role] = usage;
    }
    const candidate = join(trial, 'verification.json');
    const verification = existsSync(candidate) ? read(candidate) : null;
    const closed = { trial: name, exit: result.status, process_error: result.error?.code ?? null,
      reserved_cumulative: reserved,
      ...(verification ? { verification: verification.status, verification_reason: verification.reason ?? null,
        receipt_id: verification.receipt_id ?? null } : {}),
      ...observed };
    write(join(trial, 'comparison-complete.json'), closed);
    console.log(JSON.stringify(closed));
    assert.ok(!overReserve && reserved <= plan.total_startup_reserve, '观察到角色用量超出预留，停止后续试次');
  }
}
