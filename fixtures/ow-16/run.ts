import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkKnowledgeQuality, currentQualityVersion } from '../../src/core/knowledge/quality.ts';
import { digest } from '../../src/schema/knowledge.ts';
import { evaluateReceipt, type ReceiptRule } from '../../src/core/knowledge/decisions.ts';
import warehouse from '../ow-03/warehouse.json' with { type: 'json' };
import inputs from '../ow-01/validation-inputs.json' with { type: 'json' };
import expected from '../ow-01/validation-expected.json' with { type: 'json' };

type Sample = keyof typeof expected;
type Stage = Parameters<typeof checkKnowledgeQuality>[2];
type Target = (typeof inputs)[Sample]['targets'][number];
const [action, evidence, claim] = warehouse.records;
const id = (kind: string, key: string) => {
  const hex = digest(key);
  return kind + '_' + hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16)
    + '-8' + hex.slice(17, 20) + '-' + hex.slice(20, 32);
};
const claimId = (key: string) => id('claim', key);
const evidenceId = (key: string) => id('evidence', key);
const date = (day: string) => day + 'T00:00:00Z';

function claimRecord(target: Target) {
  return { ...claim, id: claimId(target.key), key: target.key,
    kind: 'type' in target ? 'claim' : undefined,
    value: { amount: String(target.percent), unit: 'percent', base: 'basis' in target ? 'ordered_quantity' : undefined },
    conditions: { ...claim.conditions, warehouse: target.warehouse },
    valid_time: { from: date(target.valid_from), to: date(target.valid_until_exclusive) },
    evidence_ids: [evidenceId(target.evidence)],
  };
}

async function runSample(sample: Sample, version: string, stage: Stage) {
  const input = inputs[sample];
  const oracle = expected[sample];
  const book = oracle.required_targets;
  const sources = { 'warehouse-agreement': input.source_version };
  const root = await mkdtemp(join(tmpdir(), 'OW-16 检查 '));
  try {
    const materials = await Promise.all(input.evidence.map(async item => {
      const path = item.id + '.md';
      await writeFile(join(root, path), item.excerpt);
      return { ...evidence, id: evidenceId(item.id), source_id: 'warehouse-agreement', source_version: item.source_version,
        path, locator: item.locator, sha256: createHash('sha256').update(item.excerpt).digest('hex'),
        supports: input.targets.filter(target => target.evidence === item.id).map(target => claimId(target.key)) };
    }));
    const domains = structuredClone(warehouse.domains);
    domains[0].predicates[0].qualifiers.warehouse = ['A 仓', 'B 仓'];
    const knowledge = JSON.parse(JSON.stringify({
      schema_version: warehouse.schema_version, project_id: warehouse.project_id, domains,
      inventory: book.map(key => ({ id: claimId(key), key, kind: 'claim' })),
      records: [action, ...materials, ...input.targets.map(claimRecord)],
    }));
    const result = await checkKnowledgeQuality(root, knowledge, stage, { version, sources });
    const queries = 'queries' in oracle ? oracle.queries.map(({ warehouse, date: day }) => {
      const rules: ReceiptRule[] = input.targets.map(target => ({
        id: target.key, revision: 1, subject: action.id, predicate: 'wms:max_overage', definition: '1.2', perspective: 'required',
        scope: { warehouse: target.warehouse, supplier: { mode: 'not_applicable' }, configuration: { mode: 'not_applicable' },
          role: { mode: 'not_applicable' }, time: claimRecord(target).valid_time },
        amount: String(target.percent), unit: 'percent', basis: claimRecord(target).value.base,
        aggregation: 'order_cumulative', quantity_unit: 'piece', rounding: 'floor', comparison: '<=',
        evidence: materials.filter(item => item.id === evidenceId(target.evidence)),
      }));
      const decision = evaluateReceipt(rules, { kind: 'Unique', id: 'warehouse-limit', revision: 1, evidence: materials },
        { warehouse, at: date(day), supplier: { mode: 'not_applicable' }, configuration: { mode: 'not_applicable' },
          role: { mode: 'not_applicable' }, ordered: '100', received: '0', incoming: '100', unit: 'piece' });
      const limit = decision.outcomes?.[0]?.limit;
      return { warehouse, date: day, matches: decision.selected ?? [], percent: limit === undefined ? null : Number(limit) - 100 };
    }) : [];
    const diagnostics = 'diagnostics' in result ? result.diagnostics.map(item => {
      if (item.code === 'RULE_CONFLICT') {
        const related = item.related as { claims: { id: string }[]; intersection: { warehouse: string[]; time: { from: string; to: string } } };
        return { ...item, targets: related.claims.map(claim => claim.id), intersection: { warehouse: related.intersection.warehouse[0],
          perspective: input.targets[0].perspective, valid_from: related.intersection.time.from.slice(0, 10),
          valid_until_exclusive: related.intersection.time.to.slice(0, 10) } };
      }
      return item;
    }) : [];
    const expectedStatus = sample === 'V06' ? 'blocked' : !oracle.diagnostics.length || sample === 'V04' && stage === 'development' ? 'passed' : 'failed';
    const matches = 'check_set' in result && result.status === expectedStatus && diagnostics.length === oracle.diagnostics.length &&
      oracle.diagnostics.every(wanted => diagnostics.some(actual => {
        if (actual.code !== wanted.code) return false;
        if ('targets' in wanted) return 'targets' in actual && digest(actual.targets) === digest(wanted.targets) &&
          digest(actual.intersection) === digest(wanted.intersection);
        if (actual.object !== wanted.target) return false;
        if (wanted.code === 'STALE_EVIDENCE' && 'required_version' in wanted) {
          return actual.expected === wanted.required_version && actual.actual === wanted.evidence_version &&
            (actual.related as { id: string }).id === evidenceId(wanted.evidence);
        }
        return !('evidence' in wanted) || actual.actual.includes(evidenceId(wanted.evidence));
      })) && digest(queries) === digest('queries' in oracle ? oracle.queries : []);
    return {
      case: sample, matches, input: { sample_digest: digest(input), expected_digest: digest(oracle) },
      targets: { found: book.filter(key => input.targets.some(target => target.key === key)).length, total: book.length },
      expected: { ...oracle, status: expectedStatus }, actual: { ...result, diagnostics, queries },
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runAll(version: string, stage: Stage) {
  const cases = Object.keys(inputs) as Sample[];
  const results = await Promise.all(cases.map(id => runSample(id, version, stage)));
  const controls = results.filter(item => !item.expected.diagnostics.length);
  const defects = results.filter(item => item.expected.diagnostics.length);
  return { version, stage, cases: { matched: results.filter(item => item.matches).length, total: cases.length },
    controls: { passed: controls.filter(item => item.matches).length, total: controls.length },
    defects: { matched: defects.filter(item => item.matches).length, total: defects.length }, results };
}

const [sample, version = currentQualityVersion, argument, ...extra] = process.argv.slice(2);
const stage = argument ?? 'delivery';
if (sample === 'compare' && argument && !extra.length) {
  const [before, after] = await Promise.all([runAll(version, 'delivery'), runAll(argument, 'delivery')]);
  const changes = before.results.flatMap((item, index) => {
    const next = after.results[index];
    const summary = (result: typeof item) => ({ status: result.actual.status,
      code: 'code' in result.actual ? result.actual.code : null, diagnostics: result.actual.diagnostics, queries: result.actual.queries });
    const prior = summary(item), current = summary(next);
    if (digest(prior) === digest(current)) return [];
    const ids = new Set([...prior.diagnostics, ...current.diagnostics].map(diagnostic => diagnostic.check_id));
    const checks = [...ids].filter(id => digest(prior.diagnostics.filter(item => item.check_id === id)) !==
      digest(current.diagnostics.filter(item => item.check_id === id)));
    return [{ case: item.case, checks, before: prior, after: current }];
  });
  console.log(JSON.stringify({ before, after, changes }, null, 2));
  if (before.cases.matched !== before.cases.total || after.cases.matched !== after.cases.total) process.exitCode = 1;
} else if ((sample !== 'all' && !Object.hasOwn(inputs, sample)) ||
    (stage !== 'development' && stage !== 'candidate' && stage !== 'delivery') || extra.length) {
  console.error('用法：node fixtures/ow-16/run.ts <V01–V08|all> [检查集版本] [development|candidate|delivery]，或 compare <旧版本> <新版本>');
  process.exitCode = 1;
} else if (sample === 'all') {
  const result = await runAll(version, stage);
  console.log(JSON.stringify(result, null, 2));
  if (result.cases.matched !== result.cases.total) process.exitCode = 1;
} else {
  const result = await runSample(sample as Sample, version, stage);
  console.log(JSON.stringify(result, null, 2));
  if (!result.matches) process.exitCode = 1;
}
