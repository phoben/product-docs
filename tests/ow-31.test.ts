import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ontowick OW31 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'policy.ts'), 'export const limit = 5;');
  const cli = async (...args: string[]) => {
    const { stdout } = await execute(process.execPath, [entry, ...args, '--json'], { cwd: root }).catch(error => {
      if (!error.stdout) throw error;
      return error as { stdout: string };
    });
    return JSON.parse(stdout);
  };
  const edit = (path: string, content: string) => writeFile(join(root, path), content);
  const input = async (token: string, value: unknown) => {
    await mkdir(join(root, '.product-docs/inputs'), { recursive: true });
    await edit('.product-docs/inputs/review-' + token + '.json', JSON.stringify(value));
  };
  return { root, cli, edit, input };
}

test('无退出事件时补查代码，双宿主并发只有一个认领和一份有效结果', async t => {
  const { cli, edit, input } = await fixture(t);
  assert.equal((await cli('review', 'status')).status, 'current');
  await edit('policy.ts', 'export const limit = 10;');
  const pending = await cli('review', 'status');
  assert.equal(pending.status, 'pending');
  assert.deepEqual(pending.changes.map((item: { path: string }) => item.path), ['policy.ts']);
  const responses = await Promise.all([cli('review', 'claim', 'codex'), cli('review', 'claim', 'claude')]);
  const winner = responses.find(result => result.status === 'claimed' && result.token);
  assert.ok(winner);
  assert.equal(responses.filter(result => result.token).length, 1);
  const blocked = await cli('review', 'submit', winner.review_id, '11111111111111111111111111111111');
  assert.equal(blocked.code, 'REVIEW_LEASE_INVALID');
  await input(winner.token, { disposition: 'changed', reason: '上限由 5% 调整到 10%', runtime: null });
  const replay = await Promise.all(Array.from({ length: 2 }, () => cli('review', 'submit', winner.review_id, winner.token)));
  assert.deepEqual(replay[0], replay[1]);
  assert.equal(replay[0].status, 'completed');
  assert.equal(replay[0].runtime.status, 'unverified');
  assert.equal((await cli('review', 'status')).status, 'current');
});


test('另一个工作树没有本地草稿，合并主树和外部来源后拒绝旧稿并保留人工结论', async t => {
  const { root, cli, edit, input } = await fixture(t);
  const secondary = await mkdtemp(join(tmpdir(), 'ontowick external OW31 '));
  const peer = await mkdtemp(join(tmpdir(), 'ontowick peer OW31 '));
  t.after(() => rm(secondary, { recursive: true, force: true }));
  t.after(() => rm(peer, { recursive: true, force: true }));
  const git = (...args: string[]) => execute('git', ['-C', root, ...args]);
  await edit('.gitignore', '.product-docs/\n');
  await writeFile(join(secondary, 'accounting.ts'), 'export const tax = 3;');
  await edit('product-docs.config.json', JSON.stringify({ schema_version: '1.0', docs_dir: 'docs/product', sources: [{ path: '.' }, { path: secondary }] }));
  await git('init', '-b', 'main');
  await git('add', '.');
  await git('-c', 'user.name=OW31', '-c', 'user.email=ow31@example.test', 'commit', '-m', '基线');
  await git('worktree', 'add', '-b', 'feature', peer);
  const peerCli = async (...args: string[]) => JSON.parse((await execute(process.execPath, [entry, ...args, '--json'], { cwd: peer })).stdout);
  assert.equal((await cli('review', 'status')).status, 'current');
  assert.equal((await peerCli('review', 'status')).status, 'current');
  await edit('policy.ts', 'export const limit = 10;');
  const claim = await cli('review', 'claim', 'codex');
  assert.equal(claim.pin.sources.length, 2);
  assert.equal((await peerCli('review', 'status')).status, 'current');
  const reason = '人工稿：要保留普通仓和特殊仓的不同口径';
  await input(claim.token, { disposition: 'changed', reason, runtime: null });
  await execute('git', ['-C', peer, 'mv', 'policy.ts', 'receipt.ts']);
  await execute('git', ['-C', peer, '-c', 'user.name=OW31', '-c', 'user.email=ow31@example.test', 'commit', '-m', '移动入口']);
  // 模拟人工先提交主树改动，再把另一树合入，并在重连前更新第二来源。
  await git('add', 'policy.ts');
  await git('-c', 'user.name=OW31', '-c', 'user.email=ow31@example.test', 'commit', '-m', '调整业务上限');
  await git('-c', 'user.name=OW31', '-c', 'user.email=ow31@example.test', 'merge', '--no-edit', 'feature');
  await writeFile(join(secondary, 'accounting.ts'), 'export const tax = 4;');
  const old = await cli('review', 'submit', claim.review_id, claim.token);
  assert.equal(old.code, 'REVIEW_SOURCE_OR_KNOWLEDGE_CHANGED');
  assert.equal(JSON.parse(await readFile(join(root, old.draft), 'utf8')).request.reason, reason);
  const refreshed = await cli('review', 'claim', 'claude');
  assert.notEqual(refreshed.review_id, claim.review_id);
  assert.ok(refreshed.token);
  assert.equal(refreshed.pin.sources.length, 2);
  assert.ok(refreshed.changes.some((item: { path: string }) => item.path === 'receipt.ts'));
  assert.ok(refreshed.changes.some((item: { path: string }) => item.path === 'accounting.ts'));
});

test('声明需要运行核验后保留待办，重新提交也不能注销要求或使用旧来源', async t => {
  const { root, cli, edit, input } = await fixture(t);
  await cli('review', 'status');
  await edit('policy.ts', 'export const limit = 10;');
  const claim = await cli('review', 'claim', 'codex');
  const target = {
    runner: 'http', scope: 'receiving', journey: 'receipt', environment: 'test', role: 'employee', build: 'b2', configuration: 'test',
    sources: claim.source_versions, assertions: [{ step_id: 'submit', assertion_id: 'count' }],
    conclusion: { id: 'upper-limit', revision: 2 }, input: { id: 'receipt', revision: 2 },
  };
  const body = { disposition: 'changed', reason: '待核验 110 件是否收货' };
  await input(claim.token, { ...body, runtime: { target: { ...target, sources: { old: 'old' } } } });
  assert.equal((await cli('review', 'submit', claim.review_id, claim.token)).code, 'SOURCE_MISMATCH');
  await input(claim.token, { ...body, runtime: { target } });
  assert.equal((await cli('review', 'submit', claim.review_id, claim.token)).code, 'OBSERVATION_NOT_RUN');
  await input(claim.token, { ...body, runtime: null });
  assert.equal((await cli('review', 'submit', claim.review_id, claim.token)).code, 'OBSERVATION_REQUIRED');
  assert.equal((await cli('review', 'status')).status, 'pending');

  let applied = 0;
  let build = 'b1';
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/version') return response.end(JSON.stringify({ version: build, observation_context: {
      role: target.role, configuration: target.configuration, sources: target.sources,
    } }));
    applied = 110;
    response.end(JSON.stringify({ scope: 'receiving', stock: applied }));
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const text_ref = { file: 'policy.ts', block_id: 'limit' };
  await writeFile(join(root, '.product-docs/inputs/verify.json'), JSON.stringify({ target, plan: {
    id: target.journey, role: target.role, target_sources: target.sources,
    observation_for: { scope: target.scope, conclusion: target.conclusion, input: target.input },
    environment: { id: target.environment, base_url: 'http://127.0.0.1:' + address.port,
      expected_build_version: target.build, source_versions: target.sources, version_path: '/version', version_field: 'version' },
    steps: [{ id: 'submit', path: '/stock', method: 'POST', expected_status: 200, text_ref,
      checks: [{ id: 'count', type: 'json', path: ['stock'], expected: 110, text_ref }] }],
  } }));
  async function verifyAndSubmit() {
    const observation = await cli('verify', '--runner', 'http');
    await input(claim.token, { ...body, runtime: { target, observation_id: observation.observation.id } });
    return cli('review', 'submit', claim.review_id, claim.token);
  }
  assert.equal((await verifyAndSubmit()).code, 'STALE_EVIDENCE');
  assert.equal(applied, 0);
  build = 'b2';
  const accepted = await verifyAndSubmit();
  assert.equal(accepted.status, 'completed');
  assert.equal(accepted.runtime.status, 'passed');
  assert.equal(applied, 110);
});

test('只读与原生回调保留待办，过期租约可换宿主且原人工稿仍可查阅', async t => {
  const { root, cli, edit, input } = await fixture(t);
  await cli('review', 'status');
  await edit('policy.ts', 'export const limit = 10;');
  const original = await cli('watch', 'status');
  const hook = spawn(process.execPath, [entry, 'hook', '--owner', 'product-docs'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  hook.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'reconnect', cwd: root }));
  let stdout = '';
  for await (const chunk of hook.stdout) stdout += chunk;
  assert.match(JSON.parse(stdout).hookSpecificOutput.additionalContext, /review status/);
  assert.equal((await cli('watch', 'status')).sequence, original.sequence, '回调不能扫描新代码');
  assert.equal((await cli('review', 'status')).status, 'pending');
  await assert.rejects(readFile(join(root, '.product-docs/reviews/checkpoints.sqlite')), { code: 'ENOENT' });
  const old = await cli('review', 'claim', 'codex', '3');
  await input(old.token, { disposition: 'decision_required', reason: '待仓库负责人确认特殊仓口径', runtime: null });
  const saved = await cli('review', 'submit', old.review_id, old.token);
  assert.equal(saved.status, 'needs_user');
  const wait = Date.parse(old.expires_at) - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait + 20));
  const resumed = await cli('review', 'claim', 'claude');
  assert.equal(resumed.review_id, old.review_id);
  assert.notEqual(resumed.token, old.token);
  assert.equal(resumed.draft, saved.draft);
  assert.equal((await cli('review', 'submit', old.review_id, old.token)).code, 'REVIEW_LEASE_EXPIRED');
  await edit(saved.draft, '人工补记：分仓政策由仓库负责人确认');
  assert.equal((await cli('review', 'submit', old.review_id, old.token)).code, 'REVIEW_DRAFT_CONFLICT');
  assert.equal(await readFile(join(root, saved.draft), 'utf8'), '人工补记：分仓政策由仓库负责人确认');
  assert.equal((await cli('knowledge', 'read')).diagnostics[0].code, 'KNOWLEDGE_NOT_FOUND');
});
