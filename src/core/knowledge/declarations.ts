import { digest, knowledgeInstant, object, type Diagnostic, type KnowledgeRecord } from '../../schema/knowledge.ts';

type ModelPin = { namespace: string; version: string; digest: string };
type RecordPin = { id: string; revision: number; digest: string };
type SourceVector = Record<string, string>;
type Scope = {
  id: string;
  inventory_revision: string;
  sources: SourceVector;
  completeness: 'complete' | 'partial';
  pending: string[];
};
export type ScopeProgress = Scope & {
  knowledge_through: { inventory_revision: string; sources: SourceVector; revision: number } | null;
};

const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const vector = (value: unknown): value is SourceVector =>
  object(value) && Object.keys(value).length > 0 && Object.entries(value).every(([key, version]) => text(key) && text(version));

function interval(value: unknown) {
  const instant = (date: unknown) => typeof date === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(date) ? knowledgeInstant(date) : NaN;
  return object(value) && Number.isFinite(instant(value.from)) && (value.to === null || instant(value.to) > instant(value.from));
}

function scopeShape(value: unknown): value is Scope {
  return object(value) && text(value.id) && text(value.inventory_revision) && vector(value.sources) &&
    Array.isArray(value.pending) && value.pending.every(text) &&
    (value.completeness === 'complete' && !value.pending.length || value.completeness === 'partial' && value.pending.length > 0);
}

function recordPin(value: unknown, records: Map<string, KnowledgeRecord>): RecordPin | undefined {
  if (!object(value) || !text(value.id)) return;
  const record = records.get(value.id);
  if (!record || value.revision !== record.revision) return;
  return { id: record.id, revision: record.revision, digest: digest(record) };
}

function dependency(value: unknown, records: Map<string, KnowledgeRecord>, scopes: Map<string, ScopeProgress>, models: ModelPin[]) {
  if (!object(value) || !text(value.reason) || !interval(value.valid_time)) return;
  const owner = recordPin(value.owner, records);
  if (!owner) return;
  const common = { owner, reason: value.reason, valid_time: value.valid_time };
  if (value.kind === 'direct') {
    const target = recordPin(value.target, records);
    if (target) return { kind: value.kind, ...common, target };
  }
  if (value.kind === 'model' && object(value.target) && text(value.target.definition)) {
    const { namespace, version, definition } = value.target;
    const model = models.find(pin => pin.namespace === namespace && pin.version === version);
    if (model) return { kind: value.kind, ...common, target: { ...model, definition } };
  }
  if (value.kind !== 'collection' || !text(value.scope_id) || !text(value.object_kind) || !vector(value.sources) ||
      !object(value.conditions) || !Array.isArray(value.results)) return;
  const scope = scopes.get(value.scope_id);
  const kind = value.object_kind;
  if (!scope || !Object.entries(value.sources).every(([id, version]) => Object.hasOwn(scope.sources, id) && scope.sources[id] === version)) return;
  const results = value.results.map(reference => recordPin(reference, records));
  if (results.some(record => !record || records.get(record.id)?.kind !== kind) ||
      new Set(results.map(record => record?.id)).size !== results.length) return;
  results.sort((a, b) => a!.id.localeCompare(b!.id, 'en'));
  return {
    kind: value.kind, ...common, scope_id: scope.id, sources: value.sources, object_kind: kind,
    conditions: value.conditions, results, result_digest: digest(results),
    completeness: scope.completeness,
  };
}

export function declarations(request: Record<string, unknown>, records: Map<string, KnowledgeRecord>,
  priorScopes: ScopeProgress[], models: ModelPin[], revision: number) {
  const diagnostics: Diagnostic[] = [];
  const scopes = new Map(priorScopes.map(scope => [scope.id, scope]));
  const report = (code: string, location: string, message: string) => diagnostics.push({ target: 'project', code, location, message });
  if (!Array.isArray(request.scopes) || !request.scopes.length || !Array.isArray(request.dependencies)) {
    report('INVALID_DECLARATIONS', '/', '请提供依赖声明数组及至少一项范围完整性声明');
    return { diagnostics };
  }
  const scopeIds = new Set<string>();
  for (const [index, scope] of request.scopes.entries()) {
    if (!scopeShape(scope) || scopeIds.has(scope.id)) {
      report('INVALID_SCOPE', '/scopes/' + index, '范围编号重复、缺少固定版本或完整性与待办不一致');
      continue;
    }
    scopeIds.add(scope.id);
    const { id, inventory_revision, sources, completeness, pending } = scope;
    const knowledge_through = completeness === 'complete' ? { inventory_revision, sources, revision } :
      scopes.get(id)?.knowledge_through ?? null;
    scopes.set(id, { id, inventory_revision, sources, completeness, pending, knowledge_through });
  }
  const dependencies = request.dependencies.flatMap((value, index) => {
    const parsed = dependency(value, records, scopes, models);
    if (parsed) return [parsed];
    report('INVALID_DEPENDENCY', '/dependencies/' + index, '依赖缺少范围、版本、匹配条件，或引用与本次知识不一致');
    return [];
  });
  return { diagnostics, data: { dependencies, scopes: [...scopes.values()] } };
}
