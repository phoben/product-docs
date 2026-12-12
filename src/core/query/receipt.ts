import { knowledgeInstant, object, type Claim } from '../../schema/knowledge.ts';
import type { Evidence } from '../../schema/knowledge-evidence.ts';
import { calculateReceipt, type ReceiptRule } from '../knowledge/decisions.ts';
import type { KnowledgeRecord } from '../../schema/knowledge.ts';

type Conditions = Record<string, string | { mode: 'not_applicable' }>;
export type ReceiptQuery = { ordered: string; incoming: string; received?: string; unit: string; conditions: Conditions };
export const invalidReceipt = () => ({ status: 'blocked', code: 'INVALID_RECEIPT_QUERY',
  message: '收货查询须提供订单量、本次量、单位和场景条件；已收量可在未知时省略' });

export function validReceipt(value: unknown): value is ReceiptQuery {
  if (!object(value)) return false;
  const amount = (item: unknown) => typeof item === 'string' && /^\d+(?:\.\d+)?$/.test(item);
  return amount(value.ordered) && amount(value.incoming) && (value.received === undefined || amount(value.received)) &&
    typeof value.unit === 'string' && Boolean(value.unit.trim()) && object(value.conditions) &&
    Object.values(value.conditions).every(item => typeof item === 'string' && Boolean(item.trim()) ||
      object(item) && item.mode === 'not_applicable');
}

type Basis = ReceiptRule['evidence'][number] & {
  relation: 'supports' | 'refutes'; perspective?: Evidence['perspective'];
};

export function receiptMaterialState(originals: ReadonlyMap<string, Evidence>, records: ReadonlyMap<string, KnowledgeRecord>,
  known: number, changed: ReadonlySet<string>) {
  const states = new Map<string, 'changed' | 'unavailable' | 'current'>();
  return (id: string) => {
    const existing = states.get(id);
    if (existing) return existing;
    const seen = new Set<string>(), todo = [id];
    let unavailable = false;
    for (const item of todo) {
      if (seen.has(item)) continue;
      seen.add(item);
      const original = originals.get(item);
      if (changed.has(item)) {
        states.set(id, 'changed');
        return 'changed';
      }
      if (!original || records.get(item)?.revision !== original.revision || knowledgeInstant(original.collected_at) > known) {
        unavailable = true;
        continue;
      }
      for (const parent of original.derived_from ?? []) todo.push(parent.id);
    }
    const state = unavailable ? 'unavailable' : 'current';
    states.set(id, state);
    return state;
  };
}

export function decideReceipt(claim: Claim, basis: Basis[], scenario: ReceiptQuery, at: number, known: number,
  materialState: ReturnType<typeof receiptMaterialState>) {
  const unknown = (code: string, missing?: string[]) => ({ status: 'unknown', code, missing, verification: 'unverified' });
  if (!claim.conditions || !claim.valid_time || !claim.record_time || !object(claim.value)) return unknown('RULE_CALCULATION_UNKNOWN');
  const { valid_time, record_time } = claim;
  if ('state' in valid_time) return unknown('RULE_SCOPE_UNKNOWN', ['valid_time']);
  if (knowledgeInstant(valid_time.from) > at || valid_time.to !== null && at >= knowledgeInstant(valid_time.to)) {
    return { status: 'not_applicable', code: 'RULE_OUTSIDE_VALID_TIME', verification: 'unverified' };
  }
  if (knowledgeInstant(record_time.from) > known || record_time.to !== null && known >= knowledgeInstant(record_time.to)) {
    return unknown('RULE_RECORD_TIME_UNKNOWN', ['record_time']);
  }
  const missing = [];
  for (const [name, condition] of Object.entries(claim.conditions)) {
    const selected = Object.hasOwn(scenario.conditions, name) ? scenario.conditions[name] : undefined;
    const mode = object(condition) ? condition.mode : undefined;
    if (mode === 'any') continue;
    if (mode === 'unknown' || selected === undefined) { missing.push(name); continue; }
    if (mode === 'not_applicable' ? !object(selected) : condition !== selected) {
      return { status: 'not_applicable', code: 'RULE_SCOPE_EXCLUDES_SCENARIO', verification: 'unverified' };
    }
  }
  for (const name of Object.keys(scenario.conditions)) if (!Object.hasOwn(claim.conditions, name)) missing.push(name);
  if (missing.length) return unknown('RULE_SCOPE_UNKNOWN', missing);
  const materials = basis.map(item => ({ item, state: materialState(item.id) }));
  if (materials.some(material => material.state === 'changed')) return unknown('RECONCILE_REQUIRED');
  const current = materials.filter(material => material.state === 'current').map(material => material.item);
  if (current.some(item => item.relation === 'refutes')) return { status: 'conflict', code: 'RULE_CONFLICT', verification: 'unverified' };
  const evidence = current.filter(item => item.relation === 'supports' && (item.perspective ?? claim.perspective) === claim.perspective);
  if (!evidence.length) return unknown('RULE_EVIDENCE_UNKNOWN', ['evidence']);
  const verification = claim.perspective === 'observed' ? 'recorded_observation' : 'unverified';
  // 运行观察只提供已登记依据，数量推算由需求和实现陈述各自承担。
  if (claim.perspective === 'observed') return { status: 'unknown', code: 'OBSERVATION_ONLY', verification };
  const calculation = object(claim.calculation) ? claim.calculation : {};
  const { amount, unit, base } = claim.value;
  const result = calculateReceipt({
    id: claim.id, definition: claim.model_versions[claim.predicate.split(':')[0]], amount: typeof amount === 'string' ? amount : '',
    unit: unit as ReceiptRule['unit'], basis: base as ReceiptRule['basis'],
    aggregation: calculation.aggregation as ReceiptRule['aggregation'], quantity_unit: calculation.quantity_unit as ReceiptRule['quantity_unit'],
    rounding: calculation.rounding as ReceiptRule['rounding'], comparison: calculation.comparison as ReceiptRule['comparison'],
    evidence,
  }, scenario);
  if (!result.outcome) return unknown('RULE_CALCULATION_UNKNOWN', result.missing);
  return { ...result.outcome, verification };
}
