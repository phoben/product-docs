import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = process.env.KR05_CLI_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
const original = readFileSync(new URL('../fixtures/kr-05/warehouse-v1.md', import.meta.url));
const revised = readFileSync(new URL('../fixtures/kr-05/warehouse-v2.md', import.meta.url));
const action = 'action_60000000-0000-4000-8000-000000000001';
const initial = '2026-01-01T00:00:00Z';
const queryDate = '2026-02-01T00:00:00Z';
const correctionDate = '2026-03-01T00:00:00Z';
const future = '2026-04-01T00:00:00Z';

function identity(kind: string, index: number) {
  return `${kind}_60000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function record(kind: string, id: string, name: string) {
  return { schema_version: '2.0', kind, id, name, revision: 1, lifecycle: 'active' };
}

function predicate(id: string, qualifiers: Record<string, string[]>) {
  return { id, subject_kind: 'action', range: 'boolean', cardinality: { min: 1, max: 1 }, qualifiers };
}

function atom(key: string, phase: string, index: number, conditions: Record<string, unknown> = { warehouse: 'A' }, overrides = {}) {
  return {
    ...record('claim', identity('claim', index), key), key, subject: action,
    predicate: 'warehouse:' + key.replace(`${phase}-`, '').replaceAll('-', '_'), value: true, conditions,
    model_versions: { core: '1.0', warehouse: '1.0' }, perspective: 'implemented',
    valid_time: { from: initial, to: null as string | null }, record_time: { from: initial, to: null },
    evidence_ids: [identity('evidence', index)], atomic_rule: { phase, severity: 'blocking' }, ...overrides,
  };
}

function evidence(claim: ReturnType<typeof atom>, path: string, bytes: Buffer, locator = claim.key) {
  assert.ok(bytes.includes(Buffer.from('`' + locator + '`')), `样例原件缺少定位 ${locator}`);
  return { ...record('evidence', claim.evidence_ids[0], locator), source_id: 'fixture-agreement', source_version: path.slice(-5, -3),
    path, locator, sha256: createHash('sha256').update(bytes).digest('hex'), supports: [claim.id],
    collected_at: claim.record_time.from, method: 'fixture' };
}

function cli(root: string, status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, 'knowledge', ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '分阶段 回放-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'warehouse-v1.md'), original);
  const inputs = join(root, '.product-docs', 'inputs');
  mkdirSync(inputs, { recursive: true });
  return { root, save: (claims: ReturnType<typeof atom>[], definitions: ReturnType<typeof predicate>[], options: {
    base?: string; extra?: Record<string, unknown>[]; domains?: Record<string, unknown>[];
    materials?: ReturnType<typeof evidence>[]; status?: number;
  } = {}) => {
    const knowledge = {
      schema_version: '2.0', project_id: identity('project', 1), base_digest: options.base ?? null,
      domains: [{ namespace: 'warehouse', version: '1.0', requires: { core: '1.0' }, predicates: definitions }, ...options.domains ?? []],
      inventory: claims.map(({ id, key }) => ({ id, key, kind: 'claim' })),
      records: [record('action', action, '收货上架'), ...claims,
        ...options.materials ?? claims.map(claim => evidence(claim, 'warehouse-v1.md', original)), ...options.extra ?? []],
    };
    writeFileSync(join(inputs, 'knowledge.json'), JSON.stringify(knowledge));
    return cli(root, options.status ?? 0, 'save');
  } };
}

test('V02 候选与回显各自回放一条可定位原件的原子规则', t => {
  const { root, save } = fixture(t);
  const saved = save([atom('candidate-origin', 'candidate', 1), atom('display-identity', 'display', 2)],
    [predicate('warehouse:origin', { warehouse: ['A'] }), predicate('warehouse:identity', { warehouse: ['A'] })]);
  for (const [phase, key] of [['candidate', 'candidate-origin'], ['display', 'display-identity']]) {
    const reply = cli(root, 0, 'replay', action, phase, '--valid-at', queryDate, '--known-at', queryDate);
    assert.equal(reply.answer, 'known');
    assert.deepEqual(reply.rules.map(({ record, digest, evidence_trace }: any) =>
      [record.key, record.value, digest, evidence_trace.roots[0].locator]), [[key, true, saved.digest, key]]);
  }
});

function replay(root: string, phase: string, conditions?: Record<string, string>, dates = [queryDate, queryDate], target = action) {
  return cli(root, 0, 'replay', target, phase, '--valid-at', dates[0], '--known-at', dates[1],
    ...conditions ? ['--conditions', JSON.stringify(conditions)] : []);
}

test('V02 四阶段逐条返回条件、结论和原件，无实体库位的坐标规则只出现在续交', t => {
  const { root, save } = fixture(t);
  const expected = {
    candidate: ['received', 'origin', 'enabled', 'managed'], display: ['identity'],
    confirm: ['origin', 'storage', 'stock', 'reservation', 'lock'],
    resume: ['warehouse', 'enabled', 'managed', 'storage', 'coordinate'],
  };
  const claims = Object.entries(expected).flatMap(([phase, keys]) => keys.map(key => [phase, key]))
    .map(([phase, key], index) => atom(`${phase}-${key}`, phase, index + 1,
      phase === 'resume' ? { warehouse: 'A', location: key === 'coordinate' ? 'controlled' : 'physical' } : { warehouse: 'A' },
      // 同一用途条件可在两个阶段分别登记。
      ['origin', 'enabled', 'managed', 'storage'].includes(key) ? { predicate: `warehouse:${phase}_${key}` } : {}));
  const saved = save(claims, claims.map(claim => predicate(claim.predicate,
    claim.atomic_rule.phase === 'resume' ? { warehouse: ['A'], location: ['controlled', 'physical'] } : { warehouse: ['A'] })));
  for (const [phase, keys] of Object.entries(expected)) {
    const result = replay(root, phase);
    assert.equal(result.answer, 'known');
    assert.deepEqual(result.rules.map(({ record, evidence_trace, digest }: any) =>
      [record.key, record.value, evidence_trace.roots[0].locator, digest]),
    keys.map(key => [`${phase}-${key}`, true, `${phase}-${key}`, saved.digest]));
  }
  assert.deepEqual(replay(root, 'resume', { warehouse: 'A', location: 'controlled' }).rules.map((row: any) => row.record.key), ['resume-coordinate']);
  assert.deepEqual(replay(root, 'resume', { warehouse: 'A', location: 'physical' }).rules.map((row: any) => row.record.key),
    ['resume-warehouse', 'resume-enabled', 'resume-managed', 'resume-storage']);
  assert.equal(replay(root, 'confirm', { warehouse: 'A', location: 'controlled' }).answer, 'unknown');
});

test('V05 同名跨域、不同仓、不同阶段和不同视角的差异分列，只标记同范围冲突', t => {
  const { root, save } = fixture(t);
  const warehouse = 'warehouse:origin';
  const external = 'returns:origin';
  const secondAction = identity('action', 2);
  const claims = [atom('confirm-origin', 'confirm', 1), atom('confirm-origin-b', 'confirm', 2, { warehouse: 'B' }, { predicate: warehouse, value: false }),
    atom('confirm-origin-returns', 'confirm', 3, { warehouse: 'A' }, {
      subject: secondAction, predicate: external, model_versions: { core: '1.0', returns: '1.0' }, value: false,
    }), atom('candidate-origin-comparison', 'candidate', 4, { warehouse: 'A' }, { predicate: warehouse, value: false }),
    atom('confirm-origin-required', 'confirm', 5, { warehouse: 'A' }, { predicate: warehouse, perspective: 'required', value: false }),
    atom('confirm-origin-any', 'confirm', 6, { warehouse: { mode: 'any' } }, { predicate: warehouse, value: false }),
  ];
  save(claims, [predicate(warehouse, { warehouse: ['A', 'B', 'any'] })], {
    domains: [{ namespace: 'returns', version: '1.0', requires: { core: '1.0' }, predicates: [predicate(external, { warehouse: ['A'] })] }],
    extra: [record('action', secondAction, '收货上架')],
  });
  const result = replay(root, 'confirm', undefined, [queryDate, queryDate], '收货上架');
  assert.equal(result.answer, 'conflict');
  assert.deepEqual(result.rules.map(({ domain, answer, record }: any) => [domain, answer, record.key]), [
    ['warehouse', 'conflict', 'confirm-origin'], ['warehouse', 'known', 'confirm-origin-b'], ['returns', 'known', 'confirm-origin-returns'],
    ['warehouse', 'known', 'confirm-origin-required'], ['warehouse', 'conflict', 'confirm-origin-any'],
  ]);
  assert.deepEqual(result.rules[0].conflicts_with, [claims[5].id]);
  assert.equal(replay(root, 'confirm', { warehouse: 'B' }).answer, 'known');
  assert.equal(replay(root, 'candidate', { warehouse: 'A' }).answer, 'known');
  assert.equal(cli(root, 0, 'replay', claims[0].id, '--valid-at', queryDate, '--known-at', queryDate).reason, 'phase_replay_required');
});

test('V05 双时点选择固定知识与原件，原件删除或被新版替换时拒绝沿用，恢复原始字节后回放一致', t => {
  const { root, save } = fixture(t);
  const old = atom('confirm-stock', 'confirm', 1);
  const definition = predicate(old.predicate, { warehouse: ['A'] });
  const first = save([old], [definition]);
  const oldBytes = readFileSync(join(root, 'docs/knowledge/revisions/0000000000000001.json'));
  const originallyKnown = replay(root, 'confirm');
  const newer = { ...old, revision: 2, value: false, valid_time: { from: queryDate, to: null },
    record_time: { from: correctionDate, to: null }, evidence_ids: [identity('evidence', 2)] };
  writeFileSync(join(root, 'warehouse-v2.md'), revised);
  const second = save([newer], [definition], { base: first.digest, materials: [
    { ...evidence(old, 'warehouse-v1.md', original), supports: [], revision: 2 }, evidence(newer, 'warehouse-v2.md', revised),
  ] });
  const before = replay(root, 'confirm', undefined, [queryDate, queryDate]);
  const after = replay(root, 'confirm', undefined, [queryDate, future]);
  assert.deepEqual(before, originallyKnown);
  assert.deepEqual([before.rules[0].record.value, before.rules[0].digest, before.rules[0].evidence_trace.roots[0].path], [true, first.digest, 'warehouse-v1.md']);
  assert.deepEqual([after.rules[0].record.value, after.rules[0].digest, after.rules[0].evidence_trace.roots[0].path], [false, second.digest, 'warehouse-v2.md']);
  assert.equal(replay(root, 'confirm', undefined, [initial, future]).answer, 'unknown');
  assert.equal(replay(root, 'confirm', undefined, [queryDate, correctionDate]).rules[0].digest, second.digest);

  const path = join(root, 'warehouse-v1.md');
  rmSync(path);
  let rejected = replay(root, 'confirm');
  assert.equal(rejected.answer, 'unknown');
  assert.equal(rejected.rules[0].diagnostics[0].code, 'EVIDENCE_UNAVAILABLE');
  writeFileSync(path, revised);
  rejected = replay(root, 'confirm');
  assert.equal(rejected.rules[0].diagnostics[0].code, 'EVIDENCE_CHANGED');
  assert.equal(replay(root, 'confirm', undefined, [queryDate, future]).answer, 'known');
  writeFileSync(path, original);
  assert.deepEqual(replay(root, 'confirm'), before);
  assert.deepEqual(readFileSync(join(root, 'docs/knowledge/revisions/0000000000000001.json')), oldBytes);
});

test('V05 按阶段保存时拒绝无原件和无效阶段，反驳依据阻止采纳对应规则', t => {
  const { root, save } = fixture(t);
  const claim = atom('confirm-reservation', 'confirm', 1);
  const definition = predicate(claim.predicate, { warehouse: ['A'] });
  const material = evidence(claim, 'warehouse-v1.md', original);
  const missing = save([claim], [definition], { materials: [], status: 1 });
  assert.equal(missing.diagnostics[0].code, 'EVIDENCE_MISSING');
  const invalid = save([{ ...claim, atomic_rule: { ...claim.atomic_rule, phase: ' ' } }], [definition], { status: 1 });
  assert.ok(invalid.diagnostics.some((issue: any) => issue.code === 'INVALID_STRUCTURE' && issue.location.endsWith('/atomic_rule/phase')));
  const counter = { ...evidence(claim, 'warehouse-v1.md', original, 'confirm-reservation-refutes'),
    id: identity('evidence', 2), supports: [], refutes: [claim.id] };
  const saved = save([{ ...claim, evidence_ids: [material.id, counter.id] }], [definition], { materials: [material, counter] });
  assert.equal(saved.revision, 1);
  const reply = replay(root, 'confirm');
  assert.equal(reply.answer, 'conflict');
  assert.deepEqual(reply.rules[0].evidence_trace.links.map(({ relation, evidence }: any) => [relation, evidence.locator]),
    [['supports', 'confirm-reservation'], ['refutes', 'confirm-reservation-refutes']]);
});
