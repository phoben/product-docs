import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const endpoint = 'https://gateway.example.invalid/claude';
const fakeCredential = 'synthetic-preflight-only';
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ku10-gateway-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const project = join(root, 'warehouse');
  const dist = join(root, 'node_modules/product-docs-workspace/dist');
  mkdirSync(join(project, 'policy'), { recursive: true });
  mkdirSync(dist, { recursive: true });
  const content = '合成收货说明\n';
  writeFileSync(join(project, 'policy/receiving.md'), content);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.autocrlf=false', ...args], { cwd: project, encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', '固定脱敏样例');
  const cli = `
    if (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY) process.exit(3);
    const command = process.argv.slice(2, 5).join(' ');
    if (command === 'maintenance authorization status') console.log(JSON.stringify({
      status: 'active', budget: { used: 0, reserved: 1 }, policy: { actions: ['read', 'dispatch', 'claim', 'submit'],
        models: ['deepseek-flash[1m]'], scopes: [{ scope_id: 'receiving', materials: ['policy/receiving.md'] }] }
    }));
    else if (command === 'maintenance verification status') console.log(JSON.stringify({ status: 'ready' }));
    else process.exit(2);
  `;
  writeFileSync(join(dist, 'index.js'), cli);
  const write = (name: string, value: unknown) => {
    const bytes = JSON.stringify(value);
    writeFileSync(join(root, name), bytes);
    return hash(bytes);
  };
  const archive = '离线试跑归档替身';
  const archiveSha = hash(archive);
  writeFileSync(join(root, 'candidate.tgz'), archive);
  write('previous.json', { raw_sha256: '7959a5bbb98425fa005c51282424d30c5db620bf8b62fd9ff587fa76360ac7f3',
    model: 'deepseek-flash[1m]', total: 1275 });
  const fixtureSha = write('fixture.json', { archiveSha, cli_sha256: hash(cli), before: git('rev-parse', 'HEAD').trim(),
    before_sha256: hash(content), current_sha256: hash(content), batch: 'batch', request: 'request' });
  const auditSha = write('budget-audit.json', { archive_sha256: archiveSha, verified_remaining: null, can_start_new_trial: false });
  const approve = (account: string, gateway?: { endpoint_sha256: string; authentication: string; source?: string }) => write('one-time-authorization.json', {
    authorization_id: 'ctx_0123', host: 'claude', model: 'deepseek-flash[1m]', token_cap: 180_000, main_slots: 1, child_slots: 1,
    archive_sha256: archiveSha, fixture_sha256: fixtureSha, historical_audit_sha256: auditSha, account, ...(gateway ? { gateway } : {}),
  });
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ANTHROPIC_|CLAUDE_)/i.test(key)));
  const preflight = (overrides: Record<string, string>, mode = 'preflight-once') => {
    const before = readdirSync(root);
    const result = spawnSync(process.execPath, ['scripts/validate-ku-10-claude-pair.mjs', root, join(root, 'candidate.tgz'),
      archiveSha, join(root, 'previous.json'), join(root, '不存在的Claude.exe'), mode],
    { encoding: 'utf8', env: { ...base, ...overrides }, timeout: 15000 });
    assert.deepEqual(readdirSync(root), before);
    assert.ok(!(result.stdout + result.stderr).includes(fakeCredential));
    return result;
  };
  return { approve, preflight, write, root, pin: { archiveSha, fixtureSha, auditSha } };
}

test('预先注入已获准的网关与唯一 Bearer 认证只通过离线预检', { skip: process.platform !== 'win32' }, t => {
  const pilot = setup(t);
  pilot.approve('process_gateway', { endpoint_sha256: hash(endpoint), authentication: 'bearer' });
  const result = pilot.preflight({ ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: fakeCredential });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'ready', model: 'deepseek-flash[1m]', account: 'process_gateway',
    gateway: { endpoint_sha256: hash(endpoint), authentication: 'bearer' }, model_turns: 0 });
});

test('默认既有 CLI 通过预检，切换到进程网关须有对应授权', { skip: process.platform !== 'win32' }, t => {
  const pilot = setup(t);
  pilot.approve('existing_cli');
  const ready = pilot.preflight({});
  assert.equal(ready.status, 0, ready.stderr);
  assert.deepEqual(JSON.parse(ready.stdout), { status: 'ready', model: 'deepseek-flash[1m]', account: 'existing_cli', model_turns: 0 });
  const refused = pilot.preflight({ ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: fakeCredential });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /默认 CLI 认证不允许未获准的环境覆盖/);
});

test('API Key 网关拒绝漂移端点、缺失凭据、混用和第三方覆盖', { skip: process.platform !== 'win32' }, t => {
  const pilot = setup(t);
  pilot.approve('process_gateway', { endpoint_sha256: hash(endpoint), authentication: 'api_key' });
  const valid = { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_API_KEY: fakeCredential };
  const ready = pilot.preflight(valid);
  assert.equal(ready.status, 0, ready.stderr);
  for (const [variables, reason] of [
    [{ ...valid, ANTHROPIC_BASE_URL: endpoint + '/' }, /与获准摘要不符/],
    [{ ANTHROPIC_BASE_URL: endpoint }, /唯一对应凭据/],
    [{ ...valid, ANTHROPIC_AUTH_TOKEN: fakeCredential }, /混用认证/],
    [{ ...valid, CLAUDE_CODE_USE_BEDROCK: '1' }, /未获准覆盖/],
    [{ ...valid, CLAUDE_CONFIG_DIR: 'different-profile' }, /未获准覆盖/],
    [{ ...valid, ANTHROPIC_CUSTOM_HEADERS: 'Authorization: synthetic' }, /未获准覆盖/],
    [{ ...valid, ANTHROPIC_BASE_URL: endpoint + '?key=' + fakeCredential }, /不含账号、查询或片段/],
  ] as const) {
    const refused = pilot.preflight(variables);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, reason);
  }
  const blank = pilot.preflight({ ...valid, ANTHROPIC_API_KEY: '   ' }, 'run-once');
  assert.notEqual(blank.status, 0);
  assert.match(blank.stderr, /获准认证变量为空/);
});

test('网关探测只公开摘要和变量名，未批准的探测不占名额', { skip: process.platform !== 'win32' }, t => {
  const pilot = setup(t);
  const result = pilot.preflight({ ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: fakeCredential }, 'probe-gateway');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(endpoint));
  assert.deepEqual(JSON.parse(result.stdout), { endpoint_sha256: hash(endpoint),
    credential_variables_present: ['ANTHROPIC_AUTH_TOKEN'], other_route_overrides: 0, model_turns: 0 });
});

test('原生设置绑定正规文件，零模型预检不能把登录状态当作路由许可', { skip: process.platform !== 'win32' }, t => {
  const pilot = setup(t);
  const settings = join(pilot.root, '.claude', 'settings.json');
  mkdirSync(join(pilot.root, '.claude'));
  const content = JSON.stringify({ fixture: fakeCredential });
  writeFileSync(settings, content);
  const { archiveSha, fixtureSha, auditSha } = pilot.pin;
  pilot.write('one-time-authorization.json', { authorization_id: 'ctx_0123', host: 'claude', model: 'deepseek-flash[1m]',
    token_cap: 180_000, main_slots: 1, child_slots: 1, archive_sha256: archiveSha, fixture_sha256: fixtureSha,
    historical_audit_sha256: auditSha, account: 'native_settings',
    settings: { path_sha256: hash(settings.toLowerCase()), file_sha256: hash(content) } });
  const local = { USERPROFILE: pilot.root };
  const ready = pilot.preflight(local);
  assert.equal(ready.status, 0, ready.stderr);
  const report = JSON.parse(ready.stdout);
  assert.equal(report.status, 'blocked');
  assert.equal(report.effective_route_verified, false);
  assert.equal(report.model_turns, 0);
  const refused = pilot.preflight(local, 'run-once');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /仍欠有效路由/);
  const override = pilot.preflight({ ...local, ANTHROPIC_AUTH_TOKEN: fakeCredential });
  assert.notEqual(override.status, 0);
  assert.match(override.stderr, /拒绝未获准的认证或路由环境覆盖/);
  writeFileSync(settings, '{}');
  const drift = pilot.preflight(local);
  assert.notEqual(drift.status, 0);
  assert.match(drift.stderr, /路径或文件与批准摘要不符/);
});

test('已批准的既有设置只投影 Bearer 网关，混用、模型不符及覆盖均在宿主启动前拒绝', { skip: process.platform !== 'win32' }, t => {
  const pilot = setup(t);
  const model = 'deepseek-flash[1m]';
  mkdirSync(join(pilot.root, '.claude'));
  const settings = join(pilot.root, '.claude', 'settings.json');
  const existing = { model, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'fake-hook-never-runs' }] }] },
    env: { ANTHROPIC_MODEL: model, ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: fakeCredential } };
  pilot.approve('process_gateway', { endpoint_sha256: hash(endpoint), authentication: 'bearer', source: 'existing_settings' });
  writeFileSync(settings, JSON.stringify(existing));
  const local = { USERPROFILE: pilot.root };
  const ready = pilot.preflight(local);
  assert.equal(ready.status, 0, ready.stderr);
  assert.ok(!ready.stdout.includes(endpoint));
  assert.equal(JSON.parse(ready.stdout).gateway.source, 'existing_settings');
  const override = pilot.preflight({ ...local, ANTHROPIC_BASE_URL: endpoint });
  assert.notEqual(override.status, 0);
  assert.match(override.stderr, /没有路由覆盖/);
  for (const [edited, reason] of [
    [{ ...existing, env: { ...existing.env, ANTHROPIC_API_KEY: fakeCredential } }, /唯一|单一/],
    [{ ...existing, env: { ...existing.env, ANTHROPIC_BASE_URL: endpoint + '/' } }, /获准摘要不符/],
    [{ ...existing, model: 'another-model' }, /获准完整型号不符/],
    [{ ...existing, apiKeyHelper: 'fake-helper-never-runs' }, /未获准的认证/],
  ] as const) {
    writeFileSync(settings, JSON.stringify(edited));
    const refusal = pilot.preflight(local);
    assert.notEqual(refusal.status, 0);
    assert.match(refusal.stderr, reason);
  }
});

test('改成新授权文件或变更认证路径时仍不能重放已开始的试次', { skip: process.platform !== 'win32' }, t => {
  const pilot = setup(t);
  pilot.approve('existing_cli');
  pilot.write('child-started.json', { authorization_id: 'ctx_0' });
  pilot.approve('process_gateway', { endpoint_sha256: hash(endpoint), authentication: 'bearer' });
  const refused = pilot.preflight({ ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: fakeCredential });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /单次试跑已占用名额/);
});
