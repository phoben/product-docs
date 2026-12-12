import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalProjectPath } from '../paths.ts';
import { documentationDirectory } from '../config.ts';
import { validatePackage } from '../../schema/index.ts';
import { coreModel, digest, object, parseWorkflowTrace, validateKnowledge, type Diagnostic, type Domain, type ProjectData } from '../../schema/knowledge.ts';
import { isWorkflowKind, workflowSchema } from '../../schema/workflow.ts';
import { traceOperation } from './trace.ts';

const revisions = 'docs/knowledge/revisions';
const versionFile = (revision: number) => String(revision).padStart(16, '0') + '.json';
const core = { ...coreModel, digest: digest(coreModel) };
const workflow = { namespace: 'workflow', version: '1.0', digest: digest(workflowSchema) };

function blocked(code: string, target: string, location: string, message: string) {
  return rejected([{ code, target, location, message }]);
}

function rejected(diagnostics: Diagnostic[]) {
  return { status: 'blocked', diagnostics };
}

async function listRevisions(root: string) {
  try {
    const dir = await canonicalProjectPath(root, revisions);
    return (await readdir(dir)).filter(name => /^\d{16}\.json$/.test(name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function pins(data: ProjectData) {
  return {
    core,
    ...(data.records.some(record => object(record) && isWorkflowKind(record.kind)) ? { workflow } : {}),
    domains: (data.domains as Domain[]).map(model => ({ namespace: model.namespace, version: model.version, digest: digest(model) })),
  };
}

async function readRevision(root: string, file: string) {
  const location = revisions + '/' + file;
  let raw: unknown;
  try { raw = JSON.parse(await readFile(await canonicalProjectPath(root, location), 'utf8')); }
  catch { return { failure: blocked('INVALID_REVISION', file, location, '无法读取当前知识修订') }; }
  if (!object(raw) || raw.schema_version !== '2.0') return { failure: blocked('UNKNOWN_VERSION', file, location, '知识格式版本不受支持') };
  const { digest: saved, ...body } = raw;
  if (typeof saved !== 'string' || digest(body) !== saved || body.revision !== Number(file.slice(0, -5))) {
    return { failure: blocked('DIGEST_MISMATCH', file, location, '知识修订与固定摘要或编号不一致') };
  }
  return { raw, digest: saved, location };
}

async function readLegacy(root: string, identity?: string) {
  const directory = await documentationDirectory(root);
  const path = await canonicalProjectPath(root, join(directory, 'manifest.json'));
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return blocked('KNOWLEDGE_NOT_FOUND', 'project', 'manifest.json', '项目尚无知识修订或旧版资料');
    if (error instanceof SyntaxError) return blocked('INVALID_REVISION', 'project', 'manifest.json', '旧版资料清单不是有效 JSON');
    throw error;
  }
  if (!object(manifest) || manifest.schema_version !== '1.0') {
    return blocked('UNKNOWN_VERSION', 'project', 'manifest.json', '资料格式版本不受支持');
  }
  const validation = await validatePackage(directory);
  if (!validation.valid) return { status: 'blocked', schema_version: '1.0', diagnostics: validation.diagnostics };
  const summary = { status: 'completed', schema_version: '1.0', manifest };
  if (!identity) return { ...summary, records: [...validation.entities.values()].map(entry => entry.value) };
  const record = validation.entities.get(identity)?.value;
  return record ? { ...summary, record } : blocked('OBJECT_NOT_FOUND', identity, '/records', '在旧版资料中未找到该编号');
}

export async function readKnowledge(root: string, identity?: string, options?: { trace: unknown }) {
  const file = (await listRevisions(root)).at(-1);
  if (!file) {
    if (options) return blocked('WORKFLOW_NOT_FOUND', identity ?? 'project', '/records', '项目尚无已采纳的流程资料');
    return readLegacy(root, identity);
  }
  const revision = await readRevision(root, file);
  if (revision.failure) return revision.failure;
  const data = revision.raw;
  const validation = await validateKnowledge(root, data);
  const trace = identity ? validation.evidenceTraces.get(identity) : undefined;
  const diagnostics = trace && identity
    ? validation.diagnostics.filter(item => !item.affected_claims || item.affected_claims.includes(identity))
    : validation.diagnostics;
  if (diagnostics.length) {
    return trace ? { ...rejected(diagnostics), revision: data.revision, digest: revision.digest, evidence_trace: trace } : rejected(diagnostics);
  }
  if (!object(data.models) || digest(data.models) !== digest(pins(data as unknown as ProjectData))) {
    return blocked('MODEL_PIN_MISMATCH', file, revision.location, '通用或领域定义与该修订的版本摘要不符');
  }
  const summary = { status: 'completed', schema_version: data.schema_version, project_id: data.project_id, revision: data.revision, digest: revision.digest, models: data.models };
  if (options) {
    const workflow = validation.workflow.workflow(identity ?? '');
    if (!workflow || workflow.lifecycle !== 'active') {
      return blocked('WORKFLOW_NOT_FOUND', identity ?? 'project', '/records', '未找到可追踪的有效流程');
    }
    const parsed = parseWorkflowTrace(options.trace, workflow.id);
    if (parsed.diagnostics) return rejected(parsed.diagnostics);
    return { ...summary, trace: traceOperation(validation.workflow, workflow, parsed.request) };
  }
  if (!identity) return { ...summary, inventory: data.inventory, records: data.records };
  const record = validation.records.get(identity);
  if (!record) return blocked('OBJECT_NOT_FOUND', identity, '/records', '在当前知识修订中未找到该编号');
  const claim = validation.claims.get(identity);
  return {
    ...summary, record, normalized: validation.normalized.get(identity),
    evidence: claim?.evidence_ids.map(id => validation.evidence.get(id)),
    operation: validation.workflow.history(identity),
    workflow: validation.workflow.graph(identity),
    evidence_trace: trace,
  };
}

export async function saveKnowledge(root: string, candidate: unknown) {
  if (!object(candidate) || candidate.schema_version !== '2.0') return blocked('UNKNOWN_VERSION', 'project', '/schema_version', '请提供 2.0 知识候选');
  const files = await listRevisions(root);
  const latest = files.at(-1);
  const previous = latest ? await readRevision(root, latest) : undefined;
  if (previous?.failure) return previous.failure;
  if (candidate.base_digest !== (previous?.digest ?? null)) return blocked('BASE_CHANGED', 'project', '/base_digest', '候选基于其他修订，请读取当前摘要后重新核对');
  const validation = await validateKnowledge(root, candidate);
  if (validation.diagnostics.length) return rejected(validation.diagnostics);
  const { schema_version, project_id, domains, inventory, records } = candidate as unknown as ProjectData;
  const project = { schema_version, project_id, domains, inventory, records };
  if (previous && previous.raw.project_id !== project_id) {
    return blocked('IDENTITY_CHANGED', project_id, '/project_id', '项目编号不能在后续修订中更改');
  }
  if (previous) {
    const prior = previous.raw as unknown as ProjectData;
    const keys = new Map(inventory.map(item => [item.key, item.id]));
    const next = new Map(inventory.map(item => [item.id, item.key]));
    for (const item of prior.inventory) {
      if (keys.get(item.key) !== item.id || next.get(item.id) !== item.key) {
        return blocked('IDENTITY_CHANGED', item.key, '/inventory', '保留已登记的规则编号和业务键，停用时更新生命周期');
      }
    }
    for (const record of prior.records) {
      if (!object(record) || typeof record.id !== 'string' || typeof record.revision !== 'number') continue;
      const updated = validation.records.get(record.id);
      if (!updated || updated.revision < record.revision || (updated.revision === record.revision && digest(updated) !== digest(record))) {
        return blocked('RECORD_REVISION_CONFLICT', record.id, '/records', '应保留已有对象，内容变化时需提高其修订编号');
      }
    }
  }
  const models = pins(project);
  const requested = new Map(models.domains.map(model => [model.namespace + '@' + model.version, model]));
  for (const file of files) {
    const history = file === latest ? previous! : await readRevision(root, file);
    if (history.failure) return history.failure;
    for (const model of (history.raw.models as typeof models).domains) {
      const current = requested.get(model.namespace + '@' + model.version);
      if (current && model.digest !== current.digest) {
        return blocked('MODEL_REDEFINED', model.namespace, '/domains', '此领域版本已有固定定义，变更定义须升版');
      }
    }
  }
  const revision = latest ? Number(latest.slice(0, -5)) + 1 : 1;
  if (!Number.isSafeInteger(revision)) return blocked('INVALID_REVISION', 'project', '/revision', '修订编号超出支持范围');
  const body = { ...project, revision, previous_digest: previous?.digest ?? null, models };
  const sha256 = digest(body);
  const file = await canonicalProjectPath(root, revisions + '/' + versionFile(revision));
  await mkdir(await canonicalProjectPath(root, revisions), { recursive: true });
  const temporary = await canonicalProjectPath(root, revisions + '/' + randomUUID() + '.tmp');
  const output = await open(temporary, 'wx');
  try {
    try {
      await output.writeFile(JSON.stringify({ ...body, digest: sha256 }, null, 2) + '\n');
      await output.sync();
    } finally { await output.close(); }
    // 一次性发布已写完的文件，目标已存在时拒绝同一修订的第二位写者。
    await link(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return blocked('BASE_CHANGED', 'project', '/base_digest', '其他写者已提交此修订，请读回核对');
    throw error;
  } finally {
    // 清理失败时临时文件仍不参与读回，也不改变已经发布的结果。
    await unlink(temporary).catch(() => undefined);
  }
  return { status: 'completed', schema_version, project_id, revision, digest: sha256, models: body.models };
}
