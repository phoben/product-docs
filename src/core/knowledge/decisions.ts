import { knowledgeInstant } from '../../schema/knowledge.ts';

const dimensions = ['warehouse', 'role', 'configuration', 'supplier'] as const;
type Dimension = typeof dimensions[number];
type Mode = { mode: 'any' | 'unknown' | 'not_applicable' };
type Qualifier = string | readonly string[] | Mode;
type Interval = { from: string; to: string | null };
export type Scope = Partial<Record<Dimension, Qualifier>> & { time?: Interval };
type KnownScope = Record<Dimension, readonly string[] | Mode> & { time: Interval };

type EvidenceRef = { id: string; revision: number; source_id: string; source_version: string; locator: string };
type Sourced = { id: string; revision: number; evidence: readonly EvidenceRef[] };

export type ReceiptRule = Sourced & {
  subject: string;
  predicate: string;
  definition: string;
  perspective: 'required' | 'implemented';
  scope: Scope;
  amount: string;
  unit: 'percent' | 'ratio';
  basis?: string;
  aggregation?: 'order_cumulative' | 'per_receipt';
  quantity_unit?: string;
  rounding?: 'floor' | 'exact';
  comparison?: '<=' | '<';
};

function reference({ id, revision, evidence }: Sourced): Sourced {
  return { id, revision, evidence };
}

function qualifier(value?: Qualifier): readonly string[] | Mode {
  if (typeof value === 'string') return value ? [value] : { mode: 'unknown' };
  if (value && !('mode' in value)) return [...new Set(value)].sort();
  return value ?? { mode: 'unknown' };
}

function intersectQualifier(left?: Qualifier, right?: Qualifier) {
  const a = qualifier(left), b = qualifier(right);
  if (('mode' in a && a.mode === 'unknown') || ('mode' in b && b.mode === 'unknown')) return { mode: 'unknown' } as const;
  if (('mode' in a && a.mode === 'not_applicable') || ('mode' in b && b.mode === 'not_applicable')) {
    return 'mode' in a && 'mode' in b && a.mode === b.mode ? a : [];
  }
  if ('mode' in a) return b;
  if ('mode' in b) return a;
  return a.filter(value => b.includes(value));
}

function bounds(interval?: Interval) {
  if (!interval) return undefined;
  const from = knowledgeInstant(interval.from);
  const to = interval.to === null ? Infinity : knowledgeInstant(interval.to);
  if (from < to) return { from, to };
}

function intersectScope(left: Scope, right: Scope) {
  const missing: string[] = [];
  const values = {} as Record<Dimension, readonly string[] | Mode>;
  for (const dimension of dimensions) {
    const common = intersectQualifier(left[dimension], right[dimension]);
    if (!('mode' in common) && common.length === 0) return { status: 'disjoint' } as const;
    if ('mode' in common && common.mode === 'unknown') missing.push(dimension);
    values[dimension] = common;
  }
  const a = bounds(left.time), b = bounds(right.time);
  if (!a || !b) return { status: 'unknown', missing: [...missing, 'time'] } as const;
  const from = Math.max(a.from, b.from), to = Math.min(a.to, b.to);
  if (from >= to) return { status: 'disjoint' } as const;
  if (missing.length) return { status: 'unknown', missing } as const;
  const time = { from: new Date(from).toISOString(), to: to === Infinity ? null : new Date(to).toISOString() };
  return { status: 'overlap', intersection: { ...values, time } satisfies KnownScope } as const;
}

type Fraction = { numerator: bigint; denominator: bigint };

function decimal(value: string): Fraction | undefined {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return undefined;
  const [whole, fractional = ''] = value.split('.');
  return { numerator: BigInt(whole + fractional), denominator: 10n ** BigInt(fractional.length) };
}

function ratio(rule: Pick<ReceiptRule, 'amount' | 'unit'>) {
  const amount = decimal(rule.amount);
  if (!amount || (rule.unit !== 'percent' && rule.unit !== 'ratio')) return undefined;
  return { ...amount, denominator: rule.unit === 'percent' ? amount.denominator * 100n : amount.denominator };
}

function compareFractions(left: Fraction, right: Fraction) {
  const difference = left.numerator * right.denominator - right.numerator * left.denominator;
  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
}

const calculation = ['basis', 'aggregation', 'quantity_unit', 'rounding', 'comparison'] as const;

export function compareReceiptRules(left: ReceiptRule, right: ReceiptRule) {
  const refs = [reference(left), reference(right)];
  if (left.subject !== right.subject || left.predicate !== right.predicate) return { status: 'unrelated', refs } as const;
  const common = intersectScope(left.scope, right.scope);
  if (common.status !== 'overlap') return { ...common, refs };
  const { intersection } = common;
  const claims = [left, right].map(({ id, perspective, amount, unit }) => ({ id, perspective, amount, unit }));
  const missing: string[] = calculation.filter(field => !left[field] || left[field] !== right[field]);
  if (!left.definition || left.definition !== right.definition) missing.push('definition');
  if (!left.evidence.length || !right.evidence.length) missing.push('evidence');
  const a = ratio(left), b = ratio(right);
  if (!a || !b) missing.push('amount_or_unit');
  if (missing.length || !a || !b) return { status: 'unknown', missing, intersection, claims, refs } as const;
  if (compareFractions(a, b) === 0) return { status: 'equivalent', intersection, claims, refs } as const;
  if (left.perspective !== right.perspective) return { status: 'deviation', code: 'RULE_DEVIATION', intersection, claims, refs } as const;
  return { status: 'conflict', code: 'RULE_CONFLICT', intersection, claims, refs } as const;
}

type Scenario = Partial<Record<Dimension, string | { mode: 'not_applicable' }>> & { at: string };

function matchScope(scope: Scope, scenario: Scenario) {
  const missing: string[] = [];
  for (const dimension of dimensions) {
    const common = intersectQualifier(scope[dimension], scenario[dimension]);
    if (!('mode' in common) && common.length === 0) return { status: 'disjoint' } as const;
    if ('mode' in common && common.mode === 'unknown') missing.push(dimension);
  }
  const interval = bounds(scope.time), at = knowledgeInstant(scenario.at);
  if (!interval || !Number.isFinite(at)) missing.push('time');
  else if (at < interval.from || at >= interval.to) return { status: 'disjoint' } as const;
  return missing.length ? { status: 'unknown', missing } as const : { status: 'matched' } as const;
}

export type HitPolicy = Sourced & (
  | { kind: 'Unique' | 'Any' }
  | { kind: 'First'; order: readonly string[] }
  | { kind: 'Collect'; aggregate: 'all' | 'min' | 'max' }
);
type ReceiptQuantities = { ordered: string; received?: string; incoming: string; unit?: string };
type Receipt = Scenario & ReceiptQuantities;
type Outcome = { id: string; limit: string; counted: string; status: 'allowed' | 'rejected' };
type ReceiptDecision = {
  status: Outcome['status'] | 'unknown' | 'conflict' | 'collected';
  code?: string;
  missing?: readonly string[];
  selected?: string[];
  shadowed?: string[];
  outcomes?: Outcome[];
  refs: Sourced[];
};

function decimalText({ numerator, denominator }: Fraction) {
  const precision = denominator.toString().length - 1;
  const fraction = (numerator % denominator).toString().padStart(precision, '0').replace(/0+$/, '');
  return (numerator / denominator).toString() + (fraction ? '.' + fraction : '');
}

export function calculateReceipt(rule: Pick<ReceiptRule, 'id' | 'definition' | 'amount' | 'unit' | 'evidence' | typeof calculation[number]>,
  receipt: ReceiptQuantities) {
  const overage = ratio(rule), ordered = decimal(receipt.ordered), incoming = decimal(receipt.incoming);
  const received = decimal(rule.aggregation === 'per_receipt' ? '0' : receipt.received ?? '');
  const missing: string[] = [];
  if (!rule.evidence.length) missing.push('evidence');
  if (!rule.definition) missing.push('definition');
  if (!overage) missing.push('amount_or_unit');
  if (!ordered) missing.push('ordered');
  if (!incoming) missing.push('incoming');
  if (!received) missing.push('received');
  if (rule.basis !== 'ordered_quantity') missing.push('basis');
  if (rule.aggregation !== 'order_cumulative' && rule.aggregation !== 'per_receipt') missing.push('aggregation');
  if (!rule.quantity_unit || rule.quantity_unit !== receipt.unit) missing.push('quantity_unit');
  if (rule.rounding !== 'exact' && rule.rounding !== 'floor') missing.push('rounding');
  if (rule.comparison !== '<' && rule.comparison !== '<=') missing.push('comparison');
  if (missing.length || !overage || !ordered || !incoming || !received) return { missing };

  // 在累计总量上应用边界，精确计算后再按规则舍入上限。
  const maximum = {
    numerator: ordered.numerator * (overage.denominator + overage.numerator),
    denominator: ordered.denominator * overage.denominator,
  };
  const limit = rule.rounding === 'floor' ? { numerator: maximum.numerator / maximum.denominator, denominator: 1n } : maximum;
  const counted = {
    numerator: incoming.numerator * received.denominator + received.numerator * incoming.denominator,
    denominator: incoming.denominator * received.denominator,
  };
  const comparison = compareFractions(counted, limit);
  const status = comparison < 0 || (comparison === 0 && rule.comparison === '<=') ? 'allowed' : 'rejected';
  return { limit, outcome: { id: rule.id, limit: decimalText(limit), counted: decimalText(counted), status } satisfies Outcome };
}

export function evaluateReceipt(rules: readonly ReceiptRule[], policy: HitPolicy | undefined, receipt: Receipt): ReceiptDecision {
  const matches = rules.map(rule => ({ rule, match: matchScope(rule.scope, receipt) }));
  const candidates = matches.filter(({ match }) => match.status !== 'disjoint');
  const refs = [...(policy ? [reference(policy)] : []), ...(candidates.length ? candidates : matches).map(({ rule }) => reference(rule))];
  const unknown = (code: string, missing?: readonly string[]): ReceiptDecision => ({ status: 'unknown', code, refs, missing });
  const conflict = (): ReceiptDecision => ({ status: 'conflict', code: 'RULE_CONFLICT', refs });
  if (!candidates.length) return unknown('RULE_GAP');
  if (!policy?.evidence.length) return unknown('HIT_POLICY_MISSING');
  if (new Set(rules.map(rule => rule.id)).size !== rules.length) return unknown('DUPLICATE_RULE_ID');
  const head = candidates[0].rule;
  if (candidates.some(({ rule }) => rule.subject !== head.subject || rule.predicate !== head.predicate
    || rule.definition !== head.definition || rule.perspective !== head.perspective)) return unknown('RULE_TABLE_MISMATCH');

  let selected = candidates;
  let shadowed: string[] | undefined;
  if (policy.kind === 'First') {
    const order = new Set(policy.order);
    if (order.size !== rules.length || order.size !== policy.order.length || rules.some(rule => !order.has(rule.id))) {
      return unknown('HIT_POLICY_INVALID');
    }
    const ranked = [...candidates].sort((a, b) => policy.order.indexOf(a.rule.id) - policy.order.indexOf(b.rule.id));
    selected = ranked.slice(0, 1);
    shadowed = ranked.slice(1).filter(({ match }) => match.status === 'matched').map(({ rule }) => rule.id);
  }
  const missing = selected.flatMap(({ match }) => match.status === 'unknown' ? match.missing : []);
  if (missing.length) return unknown('RULE_SCOPE_UNKNOWN', [...new Set(missing)]);
  if (policy.kind === 'Unique' && selected.length > 1) return conflict();
  if (policy.kind === 'Any' || policy.kind === 'Collect') {
    for (const { rule } of selected.slice(1)) {
      const compared = compareReceiptRules(selected[0].rule, rule);
      if (compared.status === 'unknown') return unknown('RULE_CALCULATION_UNKNOWN', compared.missing);
      if (policy.kind === 'Any' && compared.status !== 'equivalent') return conflict();
    }
  }

  const outcomes: Outcome[] = [];
  let chosen: { limit: Fraction; outcome: Outcome } | undefined;
  for (const { rule } of selected) {
    const result = calculateReceipt(rule, receipt);
    if (!result.outcome) return unknown('RULE_CALCULATION_UNKNOWN', result.missing);
    outcomes.push(result.outcome);
    if (!chosen) chosen = result;
    else if (policy.kind === 'Collect') {
      const order = compareFractions(result.limit, chosen.limit);
      if ((policy.aggregate === 'min' && order < 0) || (policy.aggregate === 'max' && order > 0)) chosen = result;
    }
  }
  return {
    status: policy.kind === 'Collect' && policy.aggregate === 'all' ? 'collected' : chosen!.outcome.status,
    selected: outcomes.map(({ id }) => id), shadowed, outcomes, refs,
  };
}

type Action = { principal: string; action: string };
type AuthorizationRule = Sourced & Action & { scope: Scope };

export type Authorization = {
  listing_version: string;
  grants: readonly AuthorizationRule[];
  coverage?: AuthorizationRule & { listing_version: string; complete: boolean };
  default_deny?: AuthorizationRule;
};

type PermissionDecision = {
  status: 'allowed' | 'denied' | 'unknown';
  listing_version: string;
  refs: Sourced[];
  missing?: string[];
};

export function evaluatePermission(authorization: Authorization, request: Action & Scenario): PermissionDecision {
  const { listing_version, grants, coverage, default_deny } = authorization;
  const sameAction = (rule: Action) => rule.principal === request.principal && rule.action === request.action;
  const inScope = grants.filter(sameAction);
  const refs = inScope.map(reference);
  const missing: string[] = [];
  if (!request.principal || !request.action || !listing_version) {
    return { status: 'unknown', listing_version, refs, missing: ['principal_action_or_listing_version'] };
  }

  for (const grant of inScope) {
    const match = matchScope(grant.scope, request);
    if (match.status === 'unknown') missing.push(...match.missing);
    if (match.status !== 'matched') continue;
    if (grant.evidence.length) return { status: 'allowed', listing_version, refs: [reference(grant)] };
    missing.push('grant_evidence');
  }

  // 只有与授权清单同版、覆盖此场景的复核才能支持缺省拒绝。
  const provesScope = (rule: AuthorizationRule) => sameAction(rule) && rule.evidence.length > 0
    && matchScope(rule.scope, request).status === 'matched';
  if (coverage?.complete && coverage.listing_version === listing_version && provesScope(coverage)) refs.push(reference(coverage));
  else missing.push('coverage');
  if (default_deny && provesScope(default_deny)) refs.push(reference(default_deny));
  else missing.push('default_deny');
  if (missing.length) return { status: 'unknown', listing_version, refs, missing: [...new Set(missing)] };
  return { status: 'denied', listing_version, refs };
}
