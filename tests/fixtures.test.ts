import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
// 样例是可直接运行的 JavaScript，测试从公开 HTTP 边界观察业务行为。
const { createApplication } = await import('../fixtures/node-web/server.mjs');

test('网页样例从员工提交经过主管审批更新统计，并跨重启保留数据', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pdocs-fixture-'));
  const state = join(directory, 'state.json');
  await writeFile(state, JSON.stringify({ nextId: 1, requests: [] }));
  const server = createApplication(state);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const call = (path: string, role = 'employee', body?: object) => fetch(base + path, {
    method: body ? 'POST' : 'GET', headers: { 'x-role': role, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  try {
    assert.match(await (await call('/')).text(), /提交申请/);
    assert.equal((await call('/api/requests', 'employee', { title: '' })).status, 400);
    assert.equal((await call('/api/requests', 'guest', { title: '采购' })).status, 403);
    const created = await call('/api/requests', 'employee', { title: '采购办公用品' });
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { id: 1, title: '采购办公用品', status: 'pending' });
    assert.equal((await call('/api/requests/1/approve', 'employee', {})).status, 403);
    assert.equal((await call('/api/requests/1/approve', 'manager', {})).status, 200);
    assert.equal((await call('/api/requests/1/approve', 'manager', {})).status, 409);
    assert.deepEqual(await (await call('/api/report', 'manager')).json(), { approved: 1 });
    assert.equal(JSON.parse(await readFile(state, 'utf8')).requests[0].status, 'approved');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  const restarted = createApplication(state);
  await new Promise<void>(resolve => restarted.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${restarted.address().port}/api/requests`);
    assert.equal((await response.json())[0].status, 'approved');
  } finally {
    await new Promise<void>(resolve => restarted.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('网页变更独立呈现改名、后台条件和共享权限的业务影响', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pdocs-variant-'));
  const state = join(directory, 'state.json');
  await writeFile(state, JSON.stringify({ nextId: 1, requests: [] }));
  try {
    for (const variant of ['rename', 'condition-change', 'permission-change']) {
      const server = createApplication(state, variant);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const page = await (await fetch(base)).text();
        assert.match(page, variant === 'rename' ? /发送申请/ : /提交申请/);
        const response = await fetch(base + '/api/requests', { method: 'POST', headers: { 'content-type': 'application/json', 'x-role': 'employee' }, body: JSON.stringify({ title: '采购' }) });
        assert.equal(response.status, variant === 'rename' ? 201 : variant === 'condition-change' ? 400 : 403);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Python 普通目录样例可重置、提交、审批，并明确拒绝无权和重复操作', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pdocs-python-'));
  const target = join(directory, '应用 空格目录');
  const exported = spawnSync(process.execPath, ['fixtures/export.mjs', 'python-cli', target], { encoding: 'utf8' });
  assert.equal(exported.status, 0, exported.stderr);
  const run = (...args: string[]) => spawnSync('python', ['app.py', ...args], { cwd: target, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', FIXTURE_VARIANT: 'base' } });
  try {
    await assert.rejects(access(join(target, '.git')));
    await assert.rejects(access(join(target, 'expectations')));
    assert.equal(run('reset').status, 0);
    assert.equal(run('submit', '--title', '').status, 1);
    const created = run('submit', '--title', '采购办公用品');
    assert.equal(created.status, 0, created.stderr);
    assert.equal(JSON.parse(created.stdout).status, 'pending');
    assert.equal(run('approve', '--id', '1').status, 1);
    assert.equal(run('approve', '--id', '1', '--role', 'manager').status, 0);
    assert.equal(run('approve', '--id', '1', '--role', 'manager').status, 1);
    assert.deepEqual(JSON.parse(run('report', '--role', 'manager').stdout), { approved: 1 });
    assert.equal(run('list', '--role', 'guest').status, 1);
    assert.equal(run('reset').status, 0);
    assert.deepEqual(JSON.parse(run('list').stdout), []);
    const changed = (variant: string, ...args: string[]) => spawnSync('python', ['app.py', ...args], {
      cwd: target, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', FIXTURE_VARIANT: variant },
    });
    assert.equal(changed('condition-change', 'submit', '--title', '采购').status, 1);
    assert.equal(changed('condition-change', 'submit', '--title', '采购办公用品').status, 0);
    assert.equal(changed('permission-change', 'list').status, 1);
    assert.equal(changed('permission-change', 'list', '--role', 'manager').status, 0);
    const repeatedExport = spawnSync(process.execPath, ['fixtures/export.mjs', 'python-cli', target], { encoding: 'utf8' });
    assert.notEqual(repeatedExport.status, 0);
    assert.equal(JSON.parse(run('list').stdout).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
