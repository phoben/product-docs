import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { digest } from '../src/schema/knowledge.ts';
import knowledge from '../examples/knowledge-reliability/knowledge.json' with { type: 'json' };
import reliability from '../examples/knowledge-reliability/reliability.json' with { type: 'json' };

const exec = promisify(execFile);
const entry = resolve(process.env.KR14_ENTRY ?? 'src/index.ts');
const question = { id: 'q1', purpose: 'development', text: '确认入库时是否检查预占' };

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'KR-14 复核 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '--quiet');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', '样例基线');
  const write = (path: string, value: unknown) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  let now = Date.parse('2026-12-13T12:00:00Z');
  function advanceClock(milliseconds: number) { now += milliseconds; }
  const cli = async (...args: string[]) => {
    const clock = 'data:text/javascript,' + encodeURIComponent(`Date.now = () => ${now};`);
    const { stdout, stderr } = await exec(process.execPath, ['--import', clock, entry, ...args, '--json'], { cwd: root, timeout: 45000 })
      .catch(error => { if (error.code !== 1 || !(error.stdout || error.stderr)) throw error; return error; });
    return JSON.parse(stdout || stderr);
  };
  const open = async (id: string, questions: object[], options = {}) => {
    write('.product-docs/inputs/task-' + id + '.json', { questions, ...options });
    const result = await cli('context', '核对样例收货规则', '--task-id', id);
    assert.equal(result.task_id, id, JSON.stringify(result));
    return result;
  };
  const review = (id: string, ...args: string[]) => cli('review', ...args, '--task-id', id);
  return { root, git, write, cli, open, review, advanceClock };
}

test('V08 同一基线和缺口只认领一次，过期后只由新令牌接续，已查项复用收据', async t => {
  const { write, open, review, git, advanceClock } = project(t);
  write('rule.ts', '样例预占规则');
  git('add', 'rule.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', '固定样例规则');
  await open('original', [question, { ...question, id: 'q2', text: '撤销后是否返还预占' }]);
  await open('other', [{ ...question, id: 'same' }]);
  const before = await review('original', 'status');
  assert.equal(before.status, 'pending', JSON.stringify(before));
  const [first, second] = before.gaps;
  assert.equal((await review('other', 'status')).gaps[0].id, first.id);
  const responses = await Promise.all([
    review('original', 'claim', 'codex', first.id, '3'),
    review('other', 'claim', 'claude', first.id, '3'),
  ]);
  const winner = responses.find(item => item.token);
  assert.equal(responses.filter(item => item.token).length, 1);
  assert.equal(responses.find(item => !item.token).holder, winner.holder);
  assert.equal(winner.expires_at, '2026-12-13T12:00:03.000Z');
  advanceClock(3000);
  const successor = await review('original', 'claim', winner.holder === 'codex' ? 'claude' : 'codex', first.id);
  const input = { disposition: 'checked', reason: '按样例原件核对了提交校验' };
  write(winner.input, input);
  write(successor.input, input);
  assert.equal((await review('original', 'submit', first.id, winner.token)).code, 'REVIEW_LEASE_EXPIRED');
  const receipt = await review('original', 'submit', first.id, successor.token);
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(await review('other', 'submit', first.id, successor.token), receipt);
  assert.deepEqual((await review('original', 'status')).gaps.map((item: { id: string; status: string }) => [item.id, item.status]),
    [[first.id, 'completed'], [second.id, 'pending']]);
  write('rule.ts', '离线修改了预占规则');
  assert.equal((await review('original', 'submit', first.id, successor.token)).code, 'REVIEW_BASELINE_CHANGED');
  write('rule.ts', '样例预占规则');
  assert.deepEqual(await review('other', 'submit', first.id, successor.token), receipt);
  git('checkout', '-qb', 'changed');
  assert.equal((await review('original', 'submit', first.id, successor.token)).code, 'REVIEW_BASELINE_CHANGED');
});

test('V10 只读结果不提交知识，有原任务授权的候选待独立审核后才可转交', async t => {
  const { root, write, open, review } = project(t);
  await open('read', [question]);
  const [readGap] = (await review('read', 'status')).gaps;
  const consultation = await review('read', 'claim', 'codex', readGap.id);
  const candidate = { disposition: 'candidate', reason: '样例中提交入口重新核对预占' };
  write(consultation.input, candidate);
  assert.equal((await review('read', 'submit', readGap.id, consultation.token)).code, 'REVIEW_SUBMISSION_NOT_AUTHORIZED');
  assert.equal(existsSync(join(root, 'docs/knowledge')), false);

  await open('authorized', [question], { mode: 'change', supplement_authorization: '样例任务负责人允许提出知识修订' });
  const [gap] = (await review('authorized', 'status')).gaps;
  assert.notEqual(gap.id, readGap.id);
  const claim = await review('authorized', 'claim', 'codex', gap.id);
  write(claim.input, candidate);
  const receipt = await review('authorized', 'submit', gap.id, claim.token);
  assert.equal(receipt.status, 'awaiting_review');
  assert.deepEqual(await review('authorized', 'submit', gap.id, claim.token), receipt);
  assert.equal((await review('authorized', 'accept', gap.id, receipt.digest, 'codex', '--yes')).code, 'REVIEW_INDEPENDENT_REVIEW_REQUIRED');
  assert.equal((await review('authorized', 'accept', gap.id, receipt.digest, 'claude')).code, 'REVIEW_APPROVAL_REQUIRED');
  write('.product-docs/inputs/task-authorized.json', { questions: [question], mode: 'change' });
  assert.equal((await review('authorized', 'accept', gap.id, receipt.digest, 'claude', '--yes')).code, 'REVIEW_TASK_INPUT_CHANGED');
  write('.product-docs/inputs/task-authorized.json', { questions: [question], mode: 'change',
    supplement_authorization: '样例任务负责人允许提出知识修订' });
  const approved = await review('authorized', 'accept', gap.id, receipt.digest, 'claude', '--yes');
  assert.equal(approved.status, 'accepted');
  assert.deepEqual(await review('authorized', 'accept', gap.id, receipt.digest, 'claude', '--yes'), approved);
  assert.equal(existsSync(join(root, 'docs/knowledge')), false);
  assert.equal((await review('authorized', 'status')).status, 'completed');
});

test('V10 已暂停项保留断点，业务决定只等待关联项且以明确答复恢复', async t => {
  const { write, open, review } = project(t);
  await open('decisions', [question, { ...question, id: 'q2', text: '撤销后是否返还预占' }]);
  const [dispute, independent] = (await review('decisions', 'status')).gaps;
  const first = await review('decisions', 'claim', 'codex', dispute.id);
  write(first.input, { disposition: 'decision_required', decision: 'routine', reason: '选择实现方法' });
  assert.equal((await review('decisions', 'submit', dispute.id, first.token)).code, 'REVIEW_RESULT_INVALID');
  write(first.input, { disposition: 'decision_required', decision: 'business_conflict', reason: '两份仓库约定互相矛盾' });
  const hold = await review('decisions', 'submit', dispute.id, first.token);
  assert.equal(hold.status, 'awaiting_decision');
  assert.equal((await review('decisions', 'claim', 'claude', dispute.id)).status, 'awaiting_decision');

  const peer = await review('decisions', 'claim', 'claude', independent.id);
  write(peer.input, { disposition: 'deferred', reason: '已核对撤销入口，接下来查日志' });
  assert.equal((await review('decisions', 'submit', independent.id, peer.token)).status, 'deferred');
  const resumed = await review('decisions', 'claim', 'codex', independent.id);
  assert.equal(resumed.previous.reason, '已核对撤销入口，接下来查日志');
  assert.notEqual(resumed.token, peer.token);

  write('.product-docs/inputs/review-decision-' + dispute.id + '.json', { answer: '负责人确认以当前普通仓约定为准' });
  assert.equal((await review('decisions', 'resolve', dispute.id, hold.digest)).code, 'REVIEW_APPROVAL_REQUIRED');
  const resolution = await review('decisions', 'resolve', dispute.id, hold.digest, '--yes');
  assert.equal(resolution.status, 'resolved');
  assert.deepEqual(await review('decisions', 'resolve', dispute.id, hold.digest, '--yes'), resolution);
  write('.product-docs/inputs/review-decision-' + dispute.id + '.json', { answer: '另一条未经确认的说法' });
  assert.equal((await review('decisions', 'resolve', dispute.id, hold.digest, '--yes')).code, 'REVIEW_DECISION_ALREADY_RECORDED');
  const continuation = await review('decisions', 'claim', 'claude', dispute.id);
  assert.equal(continuation.review.answer, '负责人确认以当前普通仓约定为准');
  assert.equal(continuation.previous.digest, hold.digest);
  const reclaimed = (await review('decisions', 'status')).gaps[0];
  assert.equal(reclaimed.review.answer, '负责人确认以当前普通仓约定为准');
  assert.equal(Object.hasOwn(reclaimed, 'token'), false);
});

test('V10 双宿主升级提示跨会话读回断点，保留已经接管的指引', async t => {
  const { root, write, cli } = project(t);
  write('.product-docs/inputs/init.json', { hosts: ['codex', 'claude'] });
  assert.deepEqual((await cli('init', '--yes')).registered_platforms, ['codex', 'claude']);
  const codex = join(root, 'AGENTS.md');
  const claude = join(root, 'CLAUDE.md');
  for (const path of [codex, claude]) assert.match(readFileSync(path, 'utf8'), /review status --task-id <任务编号>.*只认领未查项/);
  const custom = readFileSync(claude, 'utf8').replace('只认领未查项', '仓库负责人接管此处');
  writeFileSync(claude, custom);
  const upgrade = await cli('upgrade');
  assert.equal(upgrade.status, 'blocked');
  assert.match(upgrade.message, /受管规则已被修改/);
  assert.equal(readFileSync(claude, 'utf8'), custom);
  assert.match(readFileSync(codex, 'utf8'), /review status --task-id <任务编号>/);
});

test('V08 同一个独立检查项可由不同提问措辞复用', async t => {
  const { root, cli, open, review, write } = project(t);
  const source = new URL('../examples/knowledge-reliability/receipt-rule.ts', import.meta.url);
  writeFileSync(join(root, 'receipt-rule.ts'), readFileSync(source));
  write('.product-docs/inputs/knowledge.json', knowledge);
  const saved = await cli('knowledge', 'save');
  assert.equal(saved.digest, reliability.baseline.digest);
  const { digest: _reportDigest, ...base } = reliability;
  const body = { ...base,
    relations: base.relations.filter(item => item.type !== 'checks_rule'),
    scope_reports: base.scope_reports.map(({ digest: _scopeDigest, ...report }) => {
      const input = { ...report, inventory: { ...report.inventory, independence: 'independent',
        candidates: report.inventory.questions, expected: report.inventory.questions },
      items: report.items.map(item => ({ check: item.check, status: 'uninvestigated', reason: '样例缺少规则路径' })) };
      return { ...input, digest: digest(input) };
    }) };
  write('docs/knowledge/reliability/0000000000000001.json', { ...body, digest: digest(body) });
  const checks = { report: body.scope_reports[0].id, action: body.checks[0].action, phase: 'confirm',
    conditions: { warehouse: 'A', warehouse_type: 'ordinary', policy: 'allow_overage', supplier: '样例供应商' } };
  await open('plain', [{ ...question, text: '普通 A 仓超收上限', checks }]);
  await open('reworded', [{ ...question, text: '超额签收入库的数量阈值', checks }]);
  const plain = await review('plain', 'status');
  const reworded = await review('reworded', 'status');
  const left = plain.gaps.find((item: { check?: string }) => item.check === 'confirm-limit');
  const right = reworded.gaps.find((item: { check?: string }) => item.check === 'confirm-limit');
  assert.ok(left && right, JSON.stringify({ plain, reworded }));
  assert.equal(left.id, right.id);
});
