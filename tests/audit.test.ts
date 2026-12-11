import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPackage } from '../src/core/audit.ts';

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
