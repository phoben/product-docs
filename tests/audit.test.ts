import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPackage } from '../src/core/audit.ts';
import { cp, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validatePackage } from '../src/schema/index.ts';

const expected = { id: 'submit', role: 'role_00000000-0000-4000-8000-000000000001', feature_id: 'feature_00000000-0000-4000-8000-000000000001', journey_ids: ['journey_00000000-0000-4000-8000-000000000001'], exception_refs: [{ file: 'README.md', block_id: 'precondition' }] };
async function sample() {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-audit-'));
  await cp('examples/generated-web', root, { recursive: true });
  return root;
}
async function edit(root: string, file: string, change: (value: any) => void) {
  const data = JSON.parse(await readFile(join(root, file), 'utf8'));
  change(data);
  await writeFile(join(root, file), JSON.stringify(data, null, 2));
}

test('独立业务清单中的未发现功能保留分母，未实测不算核验覆盖', async () => {
  const audit = await auditPackage('examples/minimal', [
    { id: 'submit', role: 'role_00000000-0000-4000-8000-000000000001', feature_id: 'feature_00000000-0000-4000-8000-000000000001', journey_ids: ['journey_00000000-0000-4000-8000-000000000001'], exception_refs: [{ file: 'README.md', block_id: 'precondition' }] },
    { id: 'approve', role: 'manager' },
  ]);
  assert.equal(audit.denominator, 2);
  assert.equal(audit.verified, 0);
  assert.equal(audit.documented, 1);
  assert.equal(audit.rows[1].documented, false);
  assert.ok(audit.rows[1].missing.includes('尚未映射到功能'));
});

test('已知员工流程的真实运行证据可计入核验覆盖', async () => {
  const audit = await auditPackage('examples/generated-web', [{ id: 'submit', role: 'role_00000000-0000-4000-8000-000000000001', feature_id: 'feature_00000000-0000-4000-8000-000000000001', journey_ids: ['journey_00000000-0000-4000-8000-000000000001'], exception_refs: [{ file: 'README.md', block_id: 'precondition' }] }]);
  assert.equal(audit.verified, 1);
  assert.equal(audit.denominator, 1);
});

test('同一流程的另一个角色不能复用原角色成功证据', async () => {
  const root = await sample();
  const manager = 'role_00000000-0000-4000-8000-000000000002';
  try {
    await edit(root, 'catalog.json', data => data.roles.push({ id: manager, name: '主管' }));
    await edit(root, 'manifest.json', data => data.environments[0].role_ids.push(manager));
    await edit(root, 'features/requests/feature.json', data => data.role_ids.push(manager));
    await edit(root, 'features/requests/journeys/submit.json', data => data.role_ids.push(manager));
    assert.equal((await validatePackage(root)).valid, true);
    const audit = await auditPackage(root, [{ ...expected, role: manager }]);
    assert.equal(audit.rows[0].documented, true);
    assert.equal(audit.verified, 0);
    assert.equal(audit.rows[0].counts.not_run, 1);
    assert.match(audit.rows[0].verification_issues[0], /角色/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('当前版本同角色有成功和失败观察时保守受阻，不能优先选成功', async () => {
  const root = await sample();
  try {
    await edit(root, 'features/requests/evidence.json', data => {
      const failure = structuredClone(data.items[0]);
      failure.id = 'evidence_00000000-0000-4000-8000-000000000002';
      failure.verification = 'failed'; failure.step_results[0].verification = 'failed'; failure.step_results[0].asset_ids = [];
      data.items.push(failure);
    });
    assert.equal((await validatePackage(root)).valid, true);
    const audit = await auditPackage(root, [expected]);
    assert.equal(audit.verified, 0);
    assert.equal(audit.rows[0].counts.blocked, 1);
    assert.match(audit.rows[0].verification_issues[0], /相互矛盾/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('不同环境结果需要指定环境，旧来源证据和损坏资料包不能计为已核验', async () => {
  const root = await sample();
  const secondEnvironment = 'environment_00000000-0000-4000-8000-000000000002';
  try {
    await edit(root, 'manifest.json', data => data.environments.push({ ...data.environments[0], id: secondEnvironment }));
    await edit(root, 'features/requests/evidence.json', data => {
      const other = structuredClone(data.items[0]); other.id = 'evidence_00000000-0000-4000-8000-000000000002';
      other.environment_id = secondEnvironment; other.step_results[0].asset_ids = []; data.items.push(other);
    });
    assert.equal((await validatePackage(root)).valid, true);
    assert.equal((await auditPackage(root, [expected])).rows[0].counts.blocked, 1);
    assert.equal((await auditPackage(root, [{ ...expected, environment_id: secondEnvironment }])).verified, 1);
    await edit(root, 'features/requests/evidence.json', data => data.items.forEach(item => { item.source_version = 'old-version'; }));
    const old = await auditPackage(root, [expected]);
    assert.equal(old.verified, 0);
    assert.equal(old.rows[0].counts.not_run, 1);
    await edit(root, 'features/requests/evidence.json', data => { data.items = [data.items[0]]; });
    const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
    await edit(root, 'features/requests/evidence.json', data => { data.items[0].source_version = manifest.sources[0].version; });
    await edit(root, 'catalog.json', data => data.feature_ids.push('feature_00000000-0000-4000-8000-000000000099'));
    const invalid = await auditPackage(root, [expected]);
    assert.equal(invalid.status, 'blocked');
    assert.equal(invalid.verified, 0);
    assert.equal(invalid.rows[0].verified, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
