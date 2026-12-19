import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Ajv } from 'ajv';
import { validateEvidence, type Evidence, type EvidencePerspective, type EvidenceTrace } from './knowledge-evidence.ts';
import { isWorkflowKind, WorkflowModel, workflowKinds, workflowSchema, type TraceRequest } from './workflow.ts';

// 此版本是已保存知识的解释契约，变更定义时保留原版本。
export const coreModel = {
  namespace: 'core', version: '1.0', kinds: ['action', 'claim', 'evidence'],
  ranges: { boolean: ['true', 'false'], ratio: ['percent', 'ratio'] },
  qualifier_modes: ['any', 'unknown', 'not_applicable'],
} as const;

type RecordData = Record<string, unknown>;
export type KnowledgeRecord = RecordData & { id: string; kind: string; name: string; revision: number; lifecycle: string };
export type NavigationRecord = KnowledgeRecord & {
  kind: 'feature' | 'term'; domain: string; aliases?: { name: string; confirmed: boolean }[];
  related_ids?: string[]; references?: { relation: 'uses' | 'documents' | 'requires'; target: string }[];
};
export type Claim = KnowledgeRecord & {
  key: string; subject: string; predicate: string; model_versions: Record<string, string>;
  value: unknown; conditions: RecordData; perspective: EvidencePerspective; valid_time: Interval | { state: 'unknown' }; record_time: Interval; evidence_ids: string[];
  conclusion?: string;
  atomic_rule?: { phase: string; severity: 'blocking' | 'warning' | 'informational' };
};
type Interval = { from: string; to: string | null };
type Ratio = { amount: string; base: string; unit: string };
type Dimensions = Record<string, string[]>;
type Predicate = {
  id: string; subject_kind: string; range: 'ratio' | 'boolean'; units?: string[]; bases?: string[];
  calculation?: Dimensions; qualifiers: Dimensions;
};
export type Domain = { namespace: string; version: string; requires: Record<string, string>; predicates: Predicate[] };
export type ProjectData = {
  schema_version: '2.0'; project_id: string; domains: unknown[];
  inventory: { id: string; key: string; kind: 'claim' }[]; records: unknown[];
};
export type Diagnostic = { code: string; target: string; location: string; message: string; affected_claims?: string[] };

const schema = JSON.parse(await readFile(new URL('../../schemas/knowledge/project.schema.json', import.meta.url), 'utf8'));
const instantPattern = new RegExp(schema.$defs.instant.pattern);
const ajv = new Ajv({ allErrors: true });
const projectSchemaId = 'urn:ontowick:knowledge:project', workflowSchemaId = 'urn:ontowick:knowledge:workflow';
ajv.addSchema(schema, projectSchemaId);
ajv.addSchema(workflowSchema, workflowSchemaId);
const validators = new Map<string, ReturnType<typeof ajv.compile>>();
for (const name of ['project', 'domain', 'record', 'claim', 'evidence', 'ratio', 'navigation']) {
  validators.set(name, ajv.compile({ $ref: projectSchemaId + '#/$defs/' + name }));
}
for (const name of [...workflowKinds, 'trace']) {
  validators.set(name, ajv.compile({ $ref: workflowSchemaId + '#/$defs/' + name }));
}

export function object(value: unknown): value is RecordData {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function digest(value: unknown): string {
  const canonical = (item: unknown): string => {
    if (Array.isArray(item)) return '[' + item.map(canonical).join(',') + ']';
    if (object(item)) return '{' + Object.keys(item).sort().map(key => JSON.stringify(key) + ':' + canonical(item[key])).join(',') + '}';
    return JSON.stringify(item);
  };
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function knowledgeInstant(value: string) {
  if (!instantPattern.test(value)) return NaN;
  const date = value.slice(0, 10);
  const midnight = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(+midnight) || midnight.toISOString().slice(0, 10) !== date || value.slice(11, 13) === '24') return NaN;
  return Date.parse(value);
}

export function parseWorkflowTrace(value: unknown, target: string) {
  const validate = validators.get('trace')!;
  if (!validate(value)) {
    return { diagnostics: (validate.errors ?? []).map(error => ({
      code: 'INVALID_TRACE_INPUT', target, location: error.instancePath || '/',
      message: '追踪输入格式不合法：' + (error.params.missingProperty ?? error.params.additionalProperty ?? error.keyword),
    })) };
  }
  const request = value as TraceRequest;
  if (!Number.isFinite(knowledgeInstant(request.at))) {
    return { diagnostics: [{ code: 'INVALID_TIME', target, location: '/at', message: '追踪时刻不合法' }] };
  }
  return { request };
}

function validInterval(interval: Interval) {
  const from = knowledgeInstant(interval.from);
  return Number.isFinite(from) && (interval.to === null || knowledgeInstant(interval.to) > from);
}

export function normalizeKnowledgeRatio(value: Ratio) {
  const [integer, decimal = ''] = value.amount.split('.');
  const digits = integer + decimal;
  const offset = decimal.length + (value.unit === 'percent' ? 2 : 0);
  const padded = digits.padStart(offset + 1, '0');
  const whole = padded.slice(0, padded.length - offset).replace(/^0+(?=\d)/, '');
  const remainder = padded.slice(padded.length - offset).replace(/0+$/, '');
  return { amount: remainder ? whole + '.' + remainder : whole, unit: 'ratio', base: value.base };
}

export async function validateKnowledge(root: string, raw: unknown, options: { verifyEvidenceFiles?: boolean } = {}) {
  const diagnostics: Diagnostic[] = [];
  const report = (code: string, target: string, location: string, message: string) => diagnostics.push({ code, target, location, message });
  const shape = (name: string, value: unknown, target: string, location: string) => {
    const validate = validators.get(name)!;
    if (validate(value)) return true;
    for (const error of validate.errors ?? []) {
      const missing = error.keyword === 'required' ? String(error.params.missingProperty) : '';
      const code = missing === 'kind' ? 'MISSING_TYPE' : missing === 'base' ? 'MISSING_BASIS' : 'INVALID_STRUCTURE';
      const field = error.instancePath + (missing ? '/' + missing : '');
      report(code, target, location + field, missing ? '缺少必填项 ' + missing : '字段不符合 ' + name + ' 的格式约定');
    }
    return false;
  };
  const records = new Map<string, KnowledgeRecord>(), claims = new Map<string, Claim>(), evidence = new Map<string, Evidence>();
  const evidenceTraces = new Map<string, EvidenceTrace>();
  const normalized = new Map<string, ReturnType<typeof normalizeKnowledgeRatio>>();
  const domains = new Map<string, Domain>();
  const predicates = new Map<string, { domain: Domain; definition: Predicate }>();
  const workflow = new WorkflowModel();
  const result = { diagnostics, records, claims, evidence, evidenceTraces, normalized, workflow };
  if (!shape('project', raw, 'project', '')) return result;
  const data = raw as ProjectData;

  for (const [index, value] of data.domains.entries()) {
    const location = '/domains/' + index;
    const target = object(value) && typeof value.namespace === 'string' ? value.namespace : location;
    if (!shape('domain', value, target, location)) continue;
    const domain = value as Domain;
    if (domain.namespace === coreModel.namespace || domains.has(domain.namespace)) {
      report('EXTENSION_CONFLICT', target, location, '领域命名空间已登记');
      continue;
    }
    domains.set(domain.namespace, domain);
    for (const [position, definition] of domain.predicates.entries()) {
      if (!definition.id.startsWith(domain.namespace + ':') || predicates.has(definition.id)) {
        report('EXTENSION_CONFLICT', definition.id, location + '/predicates/' + position, '谓词重复登记或不属于本领域');
        continue;
      }
      predicates.set(definition.id, { domain, definition });
    }
  }

  const visiting = new Set<string>(), visited = new Set<string>();
  const checkDomain = (domain: Domain) => {
    if (visiting.has(domain.namespace)) {
      report('EXTENSION_CONFLICT', domain.namespace, '/domains', '领域扩展依赖存在循环');
      return;
    }
    if (visited.has(domain.namespace)) return;
    visiting.add(domain.namespace);
    if (domain.requires.core !== coreModel.version) report('MODEL_VERSION_MISMATCH', domain.namespace, '/requires/core', '领域必须固定兼容的通用模型版本');
    for (const [namespace, version] of Object.entries(domain.requires)) {
      if (namespace === coreModel.namespace) continue;
      const required = domains.get(namespace);
      if (required?.version !== version) report('MODEL_VERSION_MISMATCH', domain.namespace, '/requires/' + namespace, '所需领域模型版本缺失');
      else checkDomain(required);
    }
    visiting.delete(domain.namespace);
    visited.add(domain.namespace);
  };
  for (const domain of domains.values()) checkDomain(domain);

  const expected = new Map<string, ProjectData['inventory'][number]>();
  const keys = new Set<string>();
  for (const item of data.inventory) {
    if (expected.has(item.id) || keys.has(item.key)) report('DUPLICATE_ID', item.key, '/inventory', '应检清单编号重复');
    expected.set(item.id, item);
    keys.add(item.key);
  }
  const seen = new Set<string>();
  const navigation = new Map<NavigationRecord, string>();
  for (const [index, value] of data.records.entries()) {
    const location = '/records/' + index;
    const identity = object(value) && typeof value.id === 'string' ? value.id : undefined;
    const target = expected.get(identity ?? '')?.key ?? identity ?? location;
    if (identity && seen.has(identity)) report('DUPLICATE_ID', target, location, '知识对象编号重复');
    if (identity) seen.add(identity);
    if (!shape('record', value, target, location)) continue;
    const record = value as KnowledgeRecord;
    if (!record.id.startsWith(record.kind + '_')) report('INVALID_ID', target, location + '/id', '编号前缀须与对象类型一致');
    if (records.has(record.id)) continue;
    records.set(record.id, record);
    if (record.kind === 'claim' && shape('claim', record, target, location)) claims.set(record.id, record as Claim);
    if (record.kind === 'evidence' && shape('evidence', record, target, location)) evidence.set(record.id, record as Evidence);
    if ((record.kind === 'feature' || record.kind === 'term') && shape('navigation', record, target, location)) {
      navigation.set(record as NavigationRecord, location);
    }
    if (isWorkflowKind(record.kind) && shape(record.kind, record, target, location)) workflow.add(record, location);
  }
  for (const [record, location] of navigation) {
    if (!domains.has(record.domain)) report('UNKNOWN_DOMAIN', record.id, location + '/domain', '功能或术语须归属已登记的领域');
    for (const [index, id] of (record.related_ids ?? []).entries()) {
      if (!records.has(id)) report('INVALID_ENDPOINT', record.id, location + '/related_ids/' + index, '相关对象不存在：' + id);
    }
    for (const [index, { target, relation }] of (record.references ?? []).entries()) {
      if (!records.has(target)) report('INVALID_ENDPOINT', record.id, location + '/references/' + index, '引用对象不存在：' + target);
      else if (relation === 'requires' && claims.get(target)?.predicate.split(':')[0] !== record.domain) {
        report('INVALID_ENDPOINT', record.id, location + '/references/' + index, '必要查询引用须指向同领域规则');
      }
    }
  }
  workflow.validate(records, knowledgeInstant, report);

  for (const item of expected.values()) {
    if (!seen.has(item.id)) report('MISSING_TARGET', item.key, '/inventory', '未找到应检对象');
    else if (records.has(item.id) && records.get(item.id)?.kind !== item.kind) report('INVALID_TYPE', item.key, '/inventory', '对象类型与应检清单不符');
    else if (claims.has(item.id) && claims.get(item.id)?.key !== item.key) report('INVENTORY_MISMATCH', item.key, '/inventory', '规则业务键与应检清单不符');
  }

  const checkDimensions = (value: unknown, registered: Dimensions, target: string, location: string) => {
    if (!object(value)) {
      report('INVALID_QUALIFIER', target, location, '缺少已登记的限定项或计算口径');
      return;
    }
    for (const key of new Set([...Object.keys(registered), ...Object.keys(value)])) {
      const item = value[key];
      const allowed = Object.hasOwn(registered, key) ? registered[key] : [];
      if (object(item) && Object.keys(item).length === 1 && item.mode === 'unknown' && allowed.length) {
        report('UNKNOWN_QUALIFIER', target, location + '/' + key, '限定项尚未确认');
      } else if (typeof item === 'string' && allowed.includes(item) && !coreModel.qualifier_modes.some(mode => mode === item)) {
        continue;
      } else if (object(item) && Object.keys(item).length === 1 && (item.mode === 'any' || item.mode === 'not_applicable') && allowed.includes(item.mode)) {
        continue;
      } else {
        report('INVALID_QUALIFIER', target, location + '/' + key, '限定项缺失或取值未登记');
      }
    }
  };

  for (const claim of claims.values()) {
    const target = expected.get(claim.id)?.key ?? claim.id;
    if (!expected.has(claim.id)) report('UNLISTED_TARGET', target, '/inventory', '规则不在独立应检清单中');
    if ('from' in claim.valid_time && !validInterval(claim.valid_time)) report('INVALID_INTERVAL', target, '/valid_time', '业务有效时间不合法');
    if (!validInterval(claim.record_time)) report('INVALID_INTERVAL', target, '/record_time', '知识记录时间不合法');
    const registration = predicates.get(claim.predicate);
    if (!registration) {
      report('UNKNOWN_PREDICATE', target, '/predicate', '谓词未登记：' + claim.predicate);
      continue;
    }
    const { domain, definition } = registration;
    const modelVersions = { ...domain.requires, [domain.namespace]: domain.version };
    if (Object.entries(modelVersions).some(([namespace, version]) => claim.model_versions[namespace] !== version)
      || Object.entries(claim.model_versions).some(([namespace, version]) =>
        (namespace === 'core' ? coreModel.version : domains.get(namespace)?.version) !== version)) {
      report('MODEL_VERSION_MISMATCH', target, '/model_versions', '规则指定的模型版本与固定定义不符');
    }
    if (records.get(claim.subject)?.kind !== definition.subject_kind) report('INVALID_SUBJECT', target, '/subject', '主体不存在或类型不符');
    if (claim.atomic_rule && (definition.range !== 'boolean' || records.get(claim.subject)?.kind !== 'action')) {
      report('INVALID_ATOMIC_RULE', target, '/atomic_rule', '阶段规则须关联动作，且每条只登记一个布尔结论');
    }
    checkDimensions(claim.conditions, definition.qualifiers, target, '/conditions');
    if (definition.range === 'boolean') {
      if (typeof claim.value !== 'boolean') report('INVALID_VALUE', target, '/value', '谓词需要布尔值');
      continue;
    }
    checkDimensions(claim.calculation, definition.calculation!, target, '/calculation');
    if (!shape('ratio', claim.value, target, '/value')) continue;
    const value = claim.value as Ratio;
    if (!definition.units!.includes(value.unit)) report('INVALID_UNIT', target, '/value/unit', '比例单位未登记');
    else if (!definition.bases!.includes(value.base)) report('INVALID_BASIS', target, '/value/base', '计算基数未登记');
    else normalized.set(claim.id, normalizeKnowledgeRatio(value));
  }

  const traced = await validateEvidence(root, evidence, claims, knowledgeInstant, options.verifyEvidenceFiles ?? true);
  diagnostics.push(...traced.diagnostics);
  result.evidenceTraces = traced.traces;
  return result;
}
