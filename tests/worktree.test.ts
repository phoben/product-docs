import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRun, sourceIdentity } from '../src/core/runs.ts';
import { compareSnapshots } from '../src/core/impact.ts';
import { createBatch, claimBatchItem, finishBatchItem, mergeBatchProgress } from '../src/core/batches.ts';
import { applyUpdate, recordGeneratedBaselines } from '../src/core/update.ts';
import { createScope, readMaintenance, saveMaintenance } from '../src/core/state.ts';
import { validatePackage } from '../src/schema/index.ts';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function git(root: string, ...args: string[]) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
async function repositories(t: any) {
  const base = await mkdtemp(join(tmpdir(), 'pdocs-source-worktrees-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'main'), worktree = join(base, 'child');
  await mkdir(root);
  git(root, 'init', '-b', 'main');
  await mkdir(join(root, 'module'));
  await writeFile(join(root, 'app.js'), '同一个产品');
  await writeFile(join(root, 'module/app.js'), '独立业务范围');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=测试作者', '-c', 'user.email=test@example.invalid', 'commit', '-m', '准备工作树验收代码');
  git(root, 'worktree', 'add', '-b', 'child', worktree);
  return { base, root, worktree };
}

test('两个真实工作树保持同一来源身份和逻辑范围，临时任务各自隔离', async t => {
  const { root, worktree } = await repositories(t);
  const [first, second] = await Promise.all([createRun(root, '.'), createRun(worktree, '.')]);
  assert.equal(first.source.source_id, second.source.source_id);
  assert.equal(first.source.logical_source_key, second.source.logical_source_key);
  assert.ok(first.task.allowed_output.startsWith(join(await realpath(root), '.product-docs/runs')));
  assert.ok(second.task.allowed_output.startsWith(join(await realpath(worktree), '.product-docs/runs')));
  assert.notEqual(first.run_id, second.run_id);
  assert.equal(compareSnapshots(first.source, second.source).changes.length, 0);
  await writeFile(join(worktree, 'app.js'), '工作树中的业务变化');
  const changed = await createRun(worktree, '.');
  assert.equal(compareSnapshots(first.source, changed.source).changes.find(item => item.path === 'app.js')?.kind, 'modified');
  const common = await realpath(join(root, '.git'));
  const cache = JSON.parse(await readFile(join(common, '.product-docs/source-identities.json'), 'utf8'));
  assert.deepEqual(Object.keys(cache.scopes), ['.']);
  assert.equal(Object.values(cache.scopes)[0], first.source.source_id);
  assert.equal(JSON.stringify(cache).includes('run_id'), false);
});

test('同仓库子目录区分范围，独立仓库的同名文件不混用身份', async t => {
  const { base, root, worktree } = await repositories(t);
  const whole = await createRun(root, '.'), sub = await createRun(root, 'module'), peerSub = await createRun(worktree, 'module');
  assert.notEqual(whole.source.source_id, sub.source.source_id);
  assert.equal(sub.source.source_id, peerSub.source.source_id);
  const independent = join(base, 'independent'); await mkdir(independent);
  git(independent, 'init', '-b', 'main'); await writeFile(join(independent, 'app.js'), '同一个产品');
  git(independent, 'add', '.'); git(independent, '-c', 'user.name=测试作者', '-c', 'user.email=test@example.invalid', 'commit', '-m', '独立产品');
  const other = await createRun(independent, '.');
  assert.notEqual(other.source.source_id, whole.source.source_id);
  assert.throws(() => compareSnapshots(whole.source, { ...other.source, source_id: whole.source.source_id, logical_source_key: undefined }), /同一来源身份/);
});

test('既有编号优先保留，矛盾缓存不静默迁移，可移交相对键支持目录搬迁', async t => {
  const { base, root, worktree } = await repositories(t);
  const legacyId = `source_${randomUUID()}`;
  const canonical = await realpath(root);
  const localCache = join(root, '.product-docs/sources', digest(canonical) + '.json');
  await mkdir(join(root, '.product-docs/sources'), { recursive: true });
  await writeFile(localCache, JSON.stringify({ source_id: legacyId, root: canonical }));
  assert.equal(await sourceIdentity(root, root), legacyId);
  const childRoot = await realpath(worktree), conflictId = `source_${randomUUID()}`;
  const childCache = join(worktree, '.product-docs/sources', digest(childRoot) + '.json');
  await mkdir(join(worktree, '.product-docs/sources'), { recursive: true });
  await writeFile(childCache, JSON.stringify({ source_id: conflictId, root: childRoot }));
  await assert.rejects(sourceIdentity(worktree, worktree), /编号冲突|身份.*冲突/);
  assert.equal(JSON.parse(await readFile(childCache, 'utf8')).source_id, conflictId);
  const moved = join(base, 'moved'); await mkdir(moved);
  git(moved, 'init', '-b', 'main'); await writeFile(join(moved, 'app.js'), '搬迁后的同一产品');
  git(moved, 'add', '.'); git(moved, '-c', 'user.name=测试作者', '-c', 'user.email=test@example.invalid', 'commit', '-m', '移交产品');
  await mkdir(join(moved, 'docs/product/provenance'), { recursive: true });
  await cp(join(root, 'docs/product/provenance/source-identities.json'), join(moved, 'docs/product/provenance/source-identities.json'));
  assert.equal(await sourceIdentity(moved, moved), legacyId);
});

test('共同Git缓存路径是符号链接时拒绝写入外部位置', async t => {
  const { base, root } = await repositories(t);
  const outside = join(base, 'outside'); await mkdir(outside);
  await symlink(outside, join(root, '.git/.product-docs'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(sourceIdentity(root, root), /符号链接/);
  assert.deepEqual(await readdir(outside), []);
});

test('不同范围可并行认领，协调合并目录关系和进度，过期修订不能覆盖', async t => {
  const { root, worktree } = await repositories(t);
  const run = await createRun(root, '.');
  const packageRoot = join(root, 'docs/product'), peerRoot = join(worktree, 'docs/product');
  await cp('examples/minimal', packageRoot, { recursive: true });
  async function fix(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) await fix(file);
      else if (entry.name.endsWith('.json')) await writeFile(file, (await readFile(file, 'utf8')).replaceAll('source_00000000-0000-4000-8000-000000000001', run.source.source_id).replaceAll('fixture-v1', run.source.snapshot_id));
    }
  }
  await fix(packageRoot);
  const scopeA = 'feature_00000000-0000-4000-8000-000000000001', scopeB = 'feature_00000000-0000-4000-8000-000000000002';
  const feature = JSON.parse(await readFile(join(packageRoot, 'features/requests/feature.json'), 'utf8'));
  feature.id = scopeB; feature.name = '查询申请'; feature.journey_ids = []; feature.entries = ['/requests/search'];
  await mkdir(join(packageRoot, 'features/search')); await writeFile(join(packageRoot, 'features/search/feature.json'), JSON.stringify(feature));
  const catalog = JSON.parse(await readFile(join(packageRoot, 'catalog.json'), 'utf8'));
  catalog.feature_ids.push(scopeB); await writeFile(join(packageRoot, 'catalog.json'), JSON.stringify(catalog));
  const initial = await readMaintenance(join(packageRoot, 'maintenance.json')); initial.scopes.push(createScope(scopeB));
  await writeFile(join(packageRoot, 'maintenance.json'), JSON.stringify(initial));
  await recordGeneratedBaselines(packageRoot, [{ path: 'README.md', text: await readFile(join(packageRoot, 'README.md'), 'utf8') }]);
  await cp(packageRoot, peerRoot, { recursive: true });
  const options = (scope: string) => ({ items: [{ scope_id: scope, title: '范围结构整理', phase: 'analyzed' as const }],
    target: run.task.source_versions, environment_id: 'environment_00000000-0000-4000-8000-000000000001', budget: { max_items: 1, max_attempts: 1 } });
  const a = await createBatch(root, options(scopeA)), b = await createBatch(worktree, options(scopeB));
  const [claimedA, claimedB] = await Promise.all([claimBatchItem(root, a.batch_id, a.items[0].item_id), claimBatchItem(worktree, b.batch_id, b.items[0].item_id)]);
  for (const [project, pkg, batch, claimed] of [[root, packageRoot, a, claimedA], [worktree, peerRoot, b, claimedB]] as const) {
    await finishBatchItem(project, batch.batch_id, claimed.item.item_id, claimed.token, { status: 'completed', result_directory: pkg,
      evidence: [{ file: 'README.md', sha256: digest(await readFile(join(pkg, 'README.md'))) }] });
  }
  assert.equal((await mergeBatchProgress(root, a.batch_id, 0)).revision, 1);
  await assert.rejects(mergeBatchProgress(worktree, b.batch_id, 0), /其他工作树/);
  await saveMaintenance(join(peerRoot, 'maintenance.json'), await readMaintenance(join(packageRoot, 'maintenance.json')), 0);
  assert.equal((await mergeBatchProgress(worktree, b.batch_id, 1)).revision, 2);
  await saveMaintenance(join(packageRoot, 'maintenance.json'), await readMaintenance(join(peerRoot, 'maintenance.json')), 1);
  const request = async (scope: string, baseRevision: number, managerRole: boolean) => {
    const catalogPath = join(packageRoot, 'catalog.json'), relationPath = join(packageRoot, 'relations.json');
    const catalogBytes = await readFile(catalogPath), relationBytes = await readFile(relationPath);
    const nextCatalog = JSON.parse(catalogBytes.toString()), nextRelations = JSON.parse(relationBytes.toString());
    if (managerRole) nextCatalog.roles.push({ id: 'role_00000000-0000-4000-8000-000000000002', name: '主管' });
    else nextCatalog.feature_ids.reverse();
    nextRelations.items.push({ schema_version: '1.0', kind: 'relation', id: `relation_${randomUUID()}`, from: run.source.source_id, to: scope,
      type: 'supports', basis_refs: [{ file: 'README.md', block_id: 'feature_intro' }], applicable_version: run.source.snapshot_id });
    return { baseRevision, scopeId: scope, changeId: 'coordinated-' + scope, target: run.task.source_versions, files: [],
      structuredFiles: [{ path: 'catalog.json', base_sha256: digest(catalogBytes), proposed: nextCatalog }, { path: 'relations.json', base_sha256: digest(relationBytes), proposed: nextRelations }] };
  };
  const first = await request(scopeA, 2, true), stale = await request(scopeB, 2, false);
  assert.equal((await applyUpdate(packageRoot, first)).revision, 3);
  await assert.rejects(applyUpdate(packageRoot, stale), /修订号已变化/);
  assert.equal((await applyUpdate(packageRoot, await request(scopeB, 3, false))).revision, 4);
  const finalCatalog = JSON.parse(await readFile(join(packageRoot, 'catalog.json'), 'utf8'));
  assert.equal(finalCatalog.roles.length, 2); assert.deepEqual(finalCatalog.feature_ids, [scopeB, scopeA]);
  assert.equal(JSON.parse(await readFile(join(packageRoot, 'relations.json'), 'utf8')).items.length, 3);
  const final = await readMaintenance(join(packageRoot, 'maintenance.json'));
  assert.ok(final.scopes.every(scope => scope.documented_through?.[run.source.source_id] === run.source.snapshot_id && scope.verified_through === null));
  assert.equal((await validatePackage(packageRoot)).valid, true);
});
