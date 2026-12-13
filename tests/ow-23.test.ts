import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const execute = promisify(execFile);
const entry = resolve(process.env.OW23_ENTRY ?? 'src/index.ts');

async function project(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'ow23 项目 '));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const inputs = join(cwd, '.product-docs/inputs/artifacts');
  await mkdir(inputs, { recursive: true });
  const cli = async (...args: string[]) => JSON.parse((await execute(process.execPath, [entry, ...args, '--json'], { cwd })).stdout);
  const file = (path: string, contents: string) => writeFile(join(cwd, path), contents);
  const request = (batch: string, items: unknown[]) => writeFile(join(inputs, batch + '.json'), JSON.stringify({ items }));
  return { cwd, cli, file, request };
}

const formal = (key: string, path = key + '.txt') => ({ key, path, title: key, stage: 'formal' });

test('正式作品一次询问，部分同意、拒绝和沉默各有结果，后补登记由用户发起', async t => {
  const { cwd, cli, file, request } = await project(t);
  for (const key of ['handbook', 'slides', 'video']) await file(key + '.txt', '原稿 ' + key);
  await request('delivery', [formal('handbook'), formal('slides'), formal('video'), { ...formal('preview'), stage: 'preview' }]);
  const first = await cli('artifact', 'plan', 'delivery');
  assert.deepEqual(first.question.items, ['handbook', 'slides', 'video']);
  assert.match(first.question.message, /查找文件.*没有业务引用.*不会触发规则变更提醒.*原文件仍由你管理/);
  assert.equal((await cli('artifact', 'plan', 'delivery')).question, null);
  assert.deepEqual((await cli('artifact', 'list')).artifacts, []);
  await cli('artifact', 'decide', 'delivery', 'approve', 'handbook');
  await cli('artifact', 'decide', 'delivery', 'reject', 'slides');
  await request('next', [formal('slides')]);
  const next = await cli('artifact', 'plan', 'next');
  assert.equal(next.question, null);
  assert.equal(next.items[0].status, 'refused');
  assert.deepEqual((await cli('artifact', 'list')).artifacts.map((item: { title: string }) => item.title), ['handbook']);
  await request('backfill', [{ ...formal('slides'), register: true }]);
  assert.equal((await cli('artifact', 'plan', 'backfill')).items[0].status, 'registered');
  assert.equal(await readFile(join(cwd, 'slides.txt'), 'utf8'), '原稿 slides');
});

test('工作区禁止硬链接时，Windows 可安全并发登记，其他系统保留原件并停止', async t => {
  const { cwd, file, request } = await project(t);
  await file('slides.txt', '讲师原稿');
  await request('restricted', [formal('slides', 'slides.txt')]);
  const preload = join(cwd, 'restricted.mjs');
  await writeFile(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    fs.promises.link = async () => { throw Object.assign(new Error('工作区禁止硬链接'), { code: 'EPERM' }); };
    syncBuiltinESMExports();
  `);
  const call = async (...args: string[]) => JSON.parse((await execute(process.execPath,
    ['--import', pathToFileURL(preload).href, entry, 'artifact', ...args, '--json'], { cwd })).stdout);
  if (process.platform !== 'win32') {
    await assert.rejects(call('plan', 'restricted'), /工作区禁止硬链接/);
    assert.deepEqual((await call('list')).artifacts, []);
    assert.deepEqual(await readdir(join(cwd, '.product-docs/artifacts')), []);
    assert.equal(await readFile(join(cwd, 'slides.txt'), 'utf8'), '讲师原稿');
    return;
  }
  const plans = await Promise.all([call('plan', 'restricted'), call('plan', 'restricted')]);
  assert.equal(plans.filter(plan => plan.question !== null).length, 1);
  const approved = await Promise.all([call('decide', 'restricted', 'approve', 'slides'),
    call('decide', 'restricted', 'approve', 'slides')]);
  assert.equal(approved[0].items[0].receipt.id, approved[1].items[0].receipt.id);
  assert.equal((await call('list')).artifacts.length, 1);
  assert.equal(await readFile(join(cwd, 'slides.txt'), 'utf8'), '讲师原稿');
});

test('登记提交前进程中断，重试可恢复写入且保留原作品', { timeout: 15000 }, async t => {
  const { cwd, cli, file, request } = await project(t);
  await file('slides.txt', '讲师原稿');
  await request('crash', [{ ...formal('slides'), register: true }]);
  const preload = join(cwd, 'pause.mjs');
  await writeFile(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const link = fs.promises.link;
    fs.promises.link = async (source, target) => {
      if (target.endsWith('000000000001.json')) {
        process.stdout.write('即将提交');
        await new Promise(resolve => setTimeout(resolve, 60000));
      }
      return link(source, target);
    };
    syncBuiltinESMExports();
  `);
  const processUnderTest = spawn(process.execPath, [
    '--import', pathToFileURL(preload).href, entry, 'artifact', 'plan', 'crash', '--json',
  ], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { processUnderTest.kill(); });
  const exit = once(processUnderTest, 'exit');
  const [signal] = await Promise.race([
    once(processUnderTest.stdout, 'data'),
    exit.then(() => { throw new Error('登记进程在约定的中断点前已经退出'); }),
  ]);
  assert.equal(String(signal), '即将提交');
  processUnderTest.kill();
  await exit;
  assert.deepEqual((await cli('artifact', 'list')).artifacts, []);
  assert.equal(await readFile(join(cwd, 'slides.txt'), 'utf8'), '讲师原稿');
  const retry = await cli('artifact', 'plan', 'crash');
  assert.equal(retry.items[0].status, 'registered');
  assert.deepEqual((await cli('artifact', 'list')).artifacts, [retry.items[0].receipt]);
  assert.ok(!(await readdir(join(cwd, '.product-docs/artifacts'))).some(name => name.endsWith('.write-lock')));
});

test('登记事务路径经目录链接指向项目外时拒绝写入', async t => {
  const { cwd, cli, file, request } = await project(t);
  const outside = await mkdtemp(join(tmpdir(), 'ow23 登记目录外部 '));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(cwd, '.product-docs/artifacts'), 'junction');
  await file('slides.txt', '讲师原稿');
  await request('outside-store', [{ ...formal('slides'), register: true }]);
  await assert.rejects(cli('artifact', 'plan', 'outside-store'), /项目路径不能经过符号链接/);
  assert.deepEqual(await readdir(outside), []);
  assert.equal(await readFile(join(cwd, 'slides.txt'), 'utf8'), '讲师原稿');
});

test('自动和仅按指令偏好只处理正式作品，拒绝优先于自动，单次同意不改变偏好', async t => {
  const { cli, file, request } = await project(t);
  for (const key of ['handbook', 'slides', 'video']) await file(key + '.txt', '不同原稿 ' + key);
  await request('refusal', [formal('handbook')]);
  await cli('artifact', 'plan', 'refusal');
  await cli('artifact', 'decide', 'refusal', 'reject', 'handbook');
  await file('product-docs.config.json', '{"schema_version":"1.0","artifact_registration":"auto"}');
  await request('auto', [formal('handbook'), formal('slides'), { ...formal('preview'), stage: 'preview' }]);
  const auto = await cli('artifact', 'plan', 'auto');
  assert.equal(auto.question, null);
  assert.deepEqual(auto.items.map((item: { status: string }) => item.status), ['refused', 'registered', 'preview']);
  assert.equal(auto.items[1].receipt.authorization, 'project_auto');
  await file('product-docs.config.json', '{"schema_version":"1.0","artifact_registration":"manual"}');
  await request('manual', [formal('video'), { ...formal('handbook'), register: true }]);
  const manual = await cli('artifact', 'plan', 'manual');
  assert.equal(manual.question, null);
  assert.deepEqual(manual.items.map((item: { status: string }) => item.status), ['manual', 'registered']);
  await request('still-manual', [formal('video')]);
  assert.equal((await cli('artifact', 'plan', 'still-manual')).items[0].status, 'manual');
});

test('双会话审批去重，询问后改动需重核，移动和改版追加历史，重试读回原收据', async t => {
  const { cwd, cli, file, request } = await project(t);
  await file('slides.txt', '第一版');
  await request('interrupted', [formal('slides')]);
  await mkdir(join(cwd, '.product-docs/artifacts'));
  await file('.product-docs/artifacts/000000000001.json.interrupted.tmp', '{"event":');
  const first = await Promise.all([cli('artifact', 'plan', 'interrupted'), cli('artifact', 'plan', 'interrupted')]);
  assert.equal(first.filter(plan => plan.question !== null).length, 1);
  await file('slides.txt', '第二版');
  assert.equal((await cli('artifact', 'decide', 'interrupted', 'approve', 'slides')).items[0].status, 'stale');
  assert.deepEqual((await cli('artifact', 'list')).artifacts, []);
  for (const id of ['left', 'right']) {
    await request(id, [formal('slides')]);
    await cli('artifact', 'plan', id);
  }
  const [left, right] = await Promise.all(['left', 'right'].map(id => cli('artifact', 'decide', id, 'approve', 'slides')));
  const receipt = left.items[0].receipt;
  assert.equal(receipt.id, right.items[0].receipt.id);
  assert.deepEqual((await cli('artifact', 'list')).artifacts, [receipt]);
  await rename(join(cwd, 'slides.txt'), join(cwd, 'moved.txt'));
  await request('move', [formal('slides', 'moved.txt')]);
  assert.equal((await cli('artifact', 'plan', 'move')).items[0].receipt.id, receipt.id);
  await rename(join(cwd, 'moved.txt'), join(cwd, 'final.txt'));
  await file('final.txt', '第三版');
  await request('edit-and-move', [{ ...formal('slides', 'final.txt'), artifact_id: receipt.id }]);
  const revised = (await cli('artifact', 'plan', 'edit-and-move')).items[0].receipt;
  assert.equal(revised.id, receipt.id);
  assert.equal(revised.revision, 3);
  const history = (await cli('artifact', 'history', receipt.id)).revisions;
  assert.deepEqual(history.map((revision: { path: string }) => revision.path), ['slides.txt', 'moved.txt', 'final.txt']);
  assert.equal(history[0].sha256, history[1].sha256);
  assert.notEqual(history[1].sha256, history[2].sha256);
  assert.equal((await cli('artifact', 'decide', 'left', 'approve', 'slides')).items[0].receipt.revision, 1);
  assert.equal(await readFile(join(cwd, 'final.txt'), 'utf8'), '第三版');
});

test('规则改版分别提醒复核整份作品和第 6 页，登记不改变文件、质量或业务核验', async t => {
  const { cwd, cli, file, request } = await project(t);
  const source = await readFile('fixtures/ow-03/agreement.md', 'utf8');
  const knowledge = JSON.parse(await readFile('fixtures/ow-03/warehouse.json', 'utf8'));
  await file('agreement.md', source);
  await file('.product-docs/inputs/knowledge.json', JSON.stringify(knowledge));
  const first = await cli('knowledge', 'save');
  const rule = 'claim_eb128569-8afa-4d77-8fea-d6f47126a08f';
  await file('guide.txt', '普通 A 仓收货指南');
  await file('course.txt', '第 6 页：普通 A 仓超收上限 5%');
  await file('unmapped.txt', '待确认用途');
  await request('links', [
    { ...formal('guide'), register: true, references: [{ id: rule }] },
    { ...formal('course'), register: true, references: [{ id: rule, page: 6 }] },
    { ...formal('unmapped'), register: true },
  ]);
  const linked = await cli('artifact', 'plan', 'links');
  for (const { receipt } of linked.items) {
    assert.equal(receipt.authorization, 'explicit');
    assert.equal(receipt.quality, 'unknown');
    assert.equal(receipt.verification, 'unknown');
  }
  assert.deepEqual((await cli('impact', '--artifacts')).reminders, []);
  await file('pending.txt', '同样引用 5%');
  await request('pending', [{ ...formal('pending'), references: [{ id: rule, page: 6 }] }]);
  await cli('artifact', 'plan', 'pending');
  knowledge.base_digest = first.digest;
  knowledge.records[2].revision = 2;
  knowledge.records[2].value.amount = '6';
  await file('.product-docs/inputs/knowledge.json', JSON.stringify(knowledge));
  assert.equal((await cli('knowledge', 'save')).revision, 2);
  assert.equal((await cli('artifact', 'decide', 'pending', 'approve', 'pending')).items[0].status, 'stale');
  const impact = await cli('impact', '--artifacts');
  assert.equal(impact.reminders.length, 2);
  assert.equal(impact.reminders.find((item: { path: string }) => item.path === 'guide.txt').causes[0].page, undefined);
  assert.equal(impact.reminders.find((item: { path: string }) => item.path === 'course.txt').causes[0].page, 6);
  await request('more-scope', [{ ...formal('unmapped'), references: [{ id: rule, knowledge_revision: 1 }] }]);
  const proposed = await cli('artifact', 'plan', 'more-scope');
  assert.deepEqual(proposed.question.items, ['unmapped']);
  assert.match(proposed.question.message, /关联的规则变化时会提醒复核/);
  assert.equal((await cli('artifact', 'list')).artifacts.find((item: { title: string }) => item.title === 'unmapped').revision, 1);
  const approved = await cli('artifact', 'decide', 'more-scope', 'approve', 'unmapped');
  assert.equal(approved.items[0].receipt.revision, 2);
  assert.equal(approved.items[0].receipt.references[0].revision, 1);
  assert.equal(await readFile(join(cwd, 'course.txt'), 'utf8'), '第 6 页：普通 A 仓超收上限 5%');
});

test('路径越界和未知知识引用停止登记，已知作品的独立副本可单独授权', async t => {
  const { cli, file, request } = await project(t);
  await request('outside', [{ ...formal('outside', '../outside.txt'), register: true }]);
  await assert.rejects(cli('artifact', 'plan', 'outside'), /目标路径须位于项目内/);
  await file('a.txt', '相同字节');
  await file('b.txt', '相同字节');
  await request('unknown-ref', [{ ...formal('a'), register: true, references: [{ id: 'unconfirmed' }] }]);
  await assert.rejects(cli('artifact', 'plan', 'unknown-ref'), /无法读取已采纳知识/);
  assert.deepEqual((await cli('artifact', 'list')).artifacts, []);
  await request('independent', [
    { ...formal('a'), register: true },
    { ...formal('b'), register: true, independent: true },
  ]);
  await cli('artifact', 'plan', 'independent');
  const { artifacts } = await cli('artifact', 'list');
  assert.equal(artifacts.length, 2);
  assert.notEqual(artifacts[0].id, artifacts[1].id);
  assert.equal(artifacts[0].sha256, artifacts[1].sha256);
});
