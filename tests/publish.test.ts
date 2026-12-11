import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRun, readRun, sourceIdentity, submitRun, persistentSourceIdentity } from '../src/core/runs.ts';
import { publishRun, recoverPublish } from '../src/core/publish.ts';
import { createImpact } from '../src/core/impact.ts';
import { readGenerationBaseline } from '../src/core/update.ts';
import { validatePackage } from '../src/schema/index.ts';
import { readMaintenance } from '../src/core/state.ts';

async function prepared(docsDirectory = 'docs/product', omitMaintenance = false) {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-publish-'));
  if (docsDirectory !== 'docs/product') await writeFile(join(root, 'product-docs.config.json'), JSON.stringify({ schema_version: '1.0', docs_dir: docsDirectory }));
  await mkdir(join(root, 'source'));
  await writeFile(join(root, 'source/app.js'), '固定业务来源');
  const run = await createRun(root, 'source');
  await cp('examples/minimal', run.task.allowed_output, { recursive: true });
  async function fix(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) await fix(file);
      else if (entry.name.endsWith('.json')) await writeFile(file, (await readFile(file, 'utf8'))
        .replaceAll('source_00000000-0000-4000-8000-000000000001', run.source.source_id).replaceAll('fixture-v1', run.source.snapshot_id));
    }
  }
  await fix(run.task.allowed_output);
  if (omitMaintenance) await rm(join(run.task.allowed_output, 'maintenance.json'));
  await writeFile(join(run.task.allowed_output, '.env'), '不应归档的凭据');
  await writeFile(join(run.task.allowed_output, 'provenance/chat.txt'), '不应归档的聊天');
  await writeFile(join(run.task.allowed_output, 'supplement.md'), '# 未引用的人工补充说明');
  const submitted = await submitRun(root, run.run_id, run.task.allowed_output);
  assert.equal(submitted.status, 'completed');
  return { root, run: submitted };
}

test('首次发布保留历史、正文基线及持久来源，不复制候选聊天或凭据', async () => {
  const { root, run } = await prepared();
  try {
    await writeFile(join(root, 'docs/product/provenance/prior.json'), '{"旧待办":"保留"}');
    const result = await publishRun(root, run.run_id);
    assert.equal(result.status, 'completed');
    assert.equal((await validatePackage(result.output)).valid, true);
    const text = await readFile(join(result.output, 'README.md'), 'utf8');
    assert.equal(await readGenerationBaseline(result.output, 'README.md'), text);
    assert.equal(await readFile(join(result.output, 'maintenance.json'), 'utf8'), await readFile(join(run.durable_result!, 'maintenance.json'), 'utf8'));
    assert.equal(await readFile(join(result.output, 'provenance/prior.json'), 'utf8'), '{"旧待办":"保留"}');
    await assert.rejects(readFile(join(run.durable_result!, '.env')));
    await assert.rejects(readFile(join(result.output, '.env')));
    await assert.rejects(readFile(join(result.output, 'provenance/chat.txt')));
    assert.equal(await readFile(join(result.output, 'supplement.md'), 'utf8'), '# 未引用的人工补充说明');
    assert.equal((await recoverPublish(root, run.run_id)).status, 'committed');
    await assert.rejects(publishRun(root, run.run_id), /已有现行资料/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('最小候选缺少维护记录时首次发布建立可接续范围，不推断业务核验进度', async () => {
  const { root, run } = await prepared('docs/product', true);
  try {
    const result = await publishRun(root, run.run_id);
    const state = await readMaintenance(join(result.output, 'maintenance.json'));
    const checked = await validatePackage(result.output);
    assert.equal(checked.valid, true);
    assert.deepEqual(state.scopes.map(scope => scope.scope_id).sort(), [...checked.entities.values()]
      .filter(entity => entity.kind === 'feature' || entity.kind === 'journey').map(entity => entity.id).sort());
    assert.ok(state.scopes.length > 0);
    assert.ok(state.scopes.every(scope => scope.analyzed_through === null && scope.documented_through === null
      && scope.verified_through === null && scope.pending_changes.length === 0));
    await assert.rejects(readFile(join(run.durable_result!, 'maintenance.json')));
    assert.equal((await recoverPublish(root, run.run_id)).status, 'committed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('未被JSON引用的人工FAQ、功能说明和培训正文在提交后均保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-publish-faq-'));
  try {
    await mkdir(join(root, 'source'));
    await writeFile(join(root, 'source/app.js'), '业务来源');
    const run = await createRun(root, 'source');
    await cp('examples/minimal', run.task.allowed_output, { recursive: true });
    async function fix(directory: string) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = join(directory, entry.name);
        if (entry.isDirectory()) await fix(file);
        else if (entry.name.endsWith('.json')) await writeFile(file, (await readFile(file, 'utf8'))
          .replaceAll('source_00000000-0000-4000-8000-000000000001', run.source.source_id).replaceAll('fixture-v1', run.source.snapshot_id));
      }
    }
    await fix(run.task.allowed_output);
    const manual = {
      'features/requests/guides/faq.md': '# 常见问题\n审批失败时先检查申请状态。\n',
      'features/requests/README.md': '# 人工补充的功能说明\n',
      'training/employee.md': '# 员工培训讲稿\n',
      '说明.MD': '# 尚未建立引用的人工说明\n',
    };
    for (const [file, text] of Object.entries(manual)) {
      await mkdir(join(run.task.allowed_output, file, '..'), { recursive: true });
      await writeFile(join(run.task.allowed_output, file), text);
    }
    const submitted = await submitRun(root, run.run_id, run.task.allowed_output);
    assert.equal(submitted.status, 'completed');
    for (const [file, text] of Object.entries(manual)) assert.equal(await readFile(join(submitted.durable_result!, file), 'utf8'), text);
    await rm(join(root, '.product-docs/runs'), { recursive: true });
    const published = await publishRun(root, run.run_id);
    for (const [file, text] of Object.entries(manual)) assert.equal(await readFile(join(published.output, file), 'utf8'), text);
    assert.equal((await readRun(root, run.run_id)).source.source_id, run.source.source_id);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('自定义资料位置可以在清理临时任务后首次发布', async () => {
  const { root, run } = await prepared('manual/custom');
  try {
    await rm(join(root, '.product-docs/runs'), { recursive: true });
    const result = await publishRun(root, run.run_id);
    assert.equal(result.output, await realpath(join(root, 'manual/custom')));
    assert.equal((await validatePackage(result.output)).valid, true);
    assert.equal((await readRun(root, run.run_id)).source.source_id, run.source.source_id);
    await assert.rejects(readFile(join(root, 'docs/product/manifest.json')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('清理临时任务及本机身份缓存后仍能恢复任务、比较来源并复用身份', async () => {
  const { root, run } = await prepared();
  try {
    await rm(join(root, '.product-docs/runs'), { recursive: true });
    const restored = await readRun(root, run.run_id);
    assert.equal(restored.sources[0].files[0].content, '固定业务来源');
    await publishRun(root, run.run_id);
    await rm(join(root, '.product-docs'), { recursive: true });
    assert.equal((await readRun(root, run.run_id)).task.source_versions[run.source.source_id], run.source.snapshot_id);
    assert.equal((await createImpact(root, { fromRun: run.run_id })).status, 'completed');
    assert.equal(await sourceIdentity(root, join(root, 'source')), run.source.source_id);
    const next = await createRun(root, 'source');
    assert.equal(next.source.source_id, run.source.source_id);
    const remote = await persistentSourceIdentity(root, 'remote:https://example.invalid/repo.git');
    await rm(join(root, '.product-docs'), { recursive: true });
    assert.equal(await persistentSourceIdentity(root, 'remote:https://example.invalid/repo.git'), remote);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('人工现行内容和已变化的候选不会被首次发布覆盖', async () => {
  const { root, run } = await prepared();
  try {
    const file = join(root, 'docs/product/README.md');
    await writeFile(file, '人工现行说明');
    await assert.rejects(publishRun(root, run.run_id), /已有现行资料或人工内容/);
    assert.equal(await readFile(file, 'utf8'), '人工现行说明');
    await rm(file);
    await writeFile(join(run.durable_result!, 'README.md'), '# 归档后被改写\n');
    await assert.rejects(publishRun(root, run.run_id), /候选发生变化/);
    await assert.rejects(readFile(file));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('目录切换中断后恢复旧历史，未知人工变更保留现场', async () => {
  const { root, run } = await prepared();
  try {
    const result = await publishRun(root, run.run_id);
    const journalPath = join(root, '.product-docs/publish-transactions', run.run_id, 'journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    journal.status = 'prepared';
    await writeFile(journalPath, JSON.stringify(journal));
    await rename(result.output, journal.stage);
    assert.equal((await recoverPublish(root, run.run_id)).status, 'rolled_back');
    await assert.rejects(readFile(join(result.output, 'manifest.json')));
    assert.equal((await readRun(root, run.run_id)).source.source_id, run.source.source_id);
    await assert.rejects(publishRun(root, run.run_id), /已有发布事务/);
  } finally { await rm(root, { recursive: true, force: true }); }
  const next = await prepared();
  try {
    const result = await publishRun(next.root, next.run.run_id);
    const journalPath = join(next.root, '.product-docs/publish-transactions', next.run.run_id, 'journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    journal.status = 'prepared';
    await writeFile(journalPath, JSON.stringify(journal));
    await writeFile(join(result.output, 'README.md'), '发布后人工修改');
    await assert.rejects(recoverPublish(next.root, next.run.run_id), /目标已有其他修改/);
    assert.equal(await readFile(join(result.output, 'README.md'), 'utf8'), '发布后人工修改');
    assert.ok((await readdir(result.backup)).includes('provenance'));
  } finally { await rm(next.root, { recursive: true, force: true }); }
});

test('发布路径经过符号链接时不向外部目录写入', async () => {
  const { root, run } = await prepared();
  const outside = await mkdtemp(join(tmpdir(), 'pdocs-publish-outside-'));
  try {
    await rename(join(root, 'docs'), join(root, 'original-docs'));
    await symlink(outside, join(root, 'docs'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(publishRun(root, run.run_id), /符号链接/);
    assert.deepEqual(await readdir(outside), []);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});
