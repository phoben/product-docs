import { readFile, readdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import type { Diagnostic, EntityRecord, MarkdownBlock, PackageValidation } from './types.js';

export type { PackageValidation, Diagnostic, EntityRecord, MarkdownBlock } from './types.js';
type Value = Record<string, any>;

/** 只读取明确指定的资料根目录，不从当前工作目录推断引用。 */
export async function validatePackage(root: string, options: { includedPaths?: ReadonlySet<string> } = {}): Promise<PackageValidation> {
  const diagnostics: Diagnostic[] = [];
  const entities = new Map<string, EntityRecord>();
  const blocks = new Map<string, MarkdownBlock>();
  const documents = new Map<string, Value>();
  const actions = new Map<string, Value>();
  const roles = new Set<string>();
  const sources = new Map<string, { version: string; history_versions: string[] }>();
  const environments = new Map<string, Value>();
  const rootPath = await realpath(root);
  const report = (code: string, file: string, location: string, message: string) => {
    diagnostics.push({ code, file, location, message });
  };
  const safePath = async (file: string, owner: string, location: string): Promise<string | undefined> => {
    if (isAbsolute(file) || /^[A-Za-z]:|\\|(^|\/)\.\.(\/|$)/.test(file)) {
      report('unsafe_path', owner, location, `引用路径超出资料包或不是相对路径：${file}`);
      return;
    }
    if (options.includedPaths && !options.includedPaths.has(relative(rootPath, resolve(rootPath, file)).split(sep).join('/'))) {
      report('missing_file', owner, location, '引用原件不在本次盘点范围内');
      return;
    }
    try {
      const actual = await realpath(resolve(rootPath, file));
      const rel = relative(rootPath, actual);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        report('unsafe_path', owner, location, `引用指向资料包之外：${file}`);
        return;
      }
      return actual;
    } catch {
      report('missing_file', owner, location, `找不到引用文件：${file}`);
      return;
    }
  };
  const schemaPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../schemas/product-docs.schema.json');
  const schema = JSON.parse(await readFile(schemaPath, 'utf8'));
  const ajv = new Ajv({ allErrors: true, strict: true });
  // 每种文件单独校验，避免 oneOf 的无关分支淹没实际错误。
  const validators = new Map(Object.keys(schema.$defs).map(kind => [kind,
    ajv.compile({ ...schema, oneOf: undefined, $id: undefined, $ref: `#/$defs/${kind}` })]));
  const addEntity = (value: Value, file: string) => {
    if (typeof value.id !== 'string') return;
    if (entities.has(value.id)) report('duplicate_id', file, value.id, `实体编号重复：${value.id}`);
    else entities.set(value.id, { id: value.id, kind: value.kind, file, value });
    if (value.kind === 'journey') for (const step of value.steps) addEntity(step, file);
  };
  const scan = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = resolve(directory, entry.name);
      const file = relative(rootPath, absolute).split(sep).join('/');
      if (options.includedPaths && !options.includedPaths.has(file)) continue;
      // 历史快照与运行记录不属于当前资料实体，不能污染当前身份索引。
      if (file === 'provenance') continue;
      if (entry.isSymbolicLink()) {
        report('unsafe_path', file, '', '资料包不读取符号链接，请复制可移交的正式文件');
        continue;
      }
      if (entry.isDirectory()) { await scan(absolute); continue; }
      if (!entry.isFile()) continue;
      if (file.endsWith('.json')) {
        let value: Value;
        try { value = JSON.parse(await readFile(absolute, 'utf8')); }
        catch { report('invalid_json', file, '', 'JSON 无法解析'); continue; }
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          report('invalid_schema', file, '', '资料文件必须是对象'); continue;
        }
        if (value.schema_version !== '1.0') {
          report('unsupported_version', file, '/schema_version', `不支持资料格式版本：${value.schema_version}`);
          continue;
        }
        const validate = validators.get(value.kind);
        if (!validate) { report('unknown_kind', file, '/kind', `未知资料类型：${value.kind}`); continue; }
        if (!validate(value)) {
          for (const error of validate.errors ?? []) report('invalid_schema', file, error.instancePath, error.message ?? '格式不符');
          continue;
        }
        documents.set(file, value);
        if (value.kind === 'collection') for (const item of value.items) addEntity(item, file);
        else addEntity(value, file);
        if (value.kind === 'project') {
          for (const source of value.sources) {
            if (sources.has(source.source_id)) report('duplicate_id', file, source.source_id, '来源编号重复');
            sources.set(source.source_id, { version: source.version, history_versions: source.history_versions ?? [] });
          }
          for (const environment of value.environments) {
            if (environments.has(environment.id)) report('duplicate_id', file, environment.id, '环境编号重复');
            environments.set(environment.id, environment);
          }
        }
        if (value.kind === 'catalog') for (const role of value.roles) {
          if (roles.has(role.id)) report('duplicate_id', file, role.id, '角色编号重复');
          roles.add(role.id);
        }
        if (value.kind === 'runbook') for (const action of value.actions) {
          const key = `${file}#${action.id}`;
          if (actions.has(key)) report('duplicate_action', file, action.id, '操作编号重复');
          actions.set(key, action);
          const checks = new Set<string>();
          for (const assertion of action.assertions) {
            if (checks.has(assertion.id)) report('duplicate_assertion', file, assertion.id, '断言编号重复');
            checks.add(assertion.id);
          }
        }
      }
      if (file.endsWith('.md')) {
        const text = await readFile(absolute, 'utf8');
        const markers = /<!--\s*product-docs:(begin|end)\s+(\S+)\s*-->/g;
        let open: { id: string; start: number; line: number } | undefined;
        for (const marker of text.matchAll(markers)) {
          const line = text.slice(0, marker.index).split('\n').length;
          if (marker[1] === 'begin') {
            if (open) report('invalid_block', file, `line:${line}`, `正文块未闭合：${open.id}`);
            open = { id: marker[2], start: marker.index! + marker[0].length, line };
          } else {
            if (!open || open.id !== marker[2]) report('invalid_block', file, `line:${line}`, `正文结束标记没有匹配的开始：${marker[2]}`);
            else {
              if (blocks.has(open.id)) report('duplicate_block', file, `line:${line}`, `正文块编号重复：${open.id}`);
              else {
                const content = text.slice(open.start, marker.index).trim();
                if (!content) report('empty_block', file, `line:${open.line}`, `正文块内容为空：${open.id}`);
                blocks.set(open.id, { id: open.id, file, text: content, line: open.line });
              }
            }
            open = undefined;
          }
        }
        if (open) report('invalid_block', file, `line:${open.line}`, `正文块未闭合：${open.id}`);
      }
    }
  };
  await scan(rootPath);
  if (documents.get('manifest.json')?.kind !== 'project') report('missing_manifest', 'manifest.json', '', '缺少有效的项目资料清单');
  if (documents.get('catalog.json')?.kind !== 'catalog') report('missing_catalog', 'catalog.json', '', '缺少有效的功能目录');
  const entityRef = (id: string, kind: string, file: string, location: string) => {
    if (entities.get(id)?.kind !== kind) report('missing_reference', file, location, `找不到 ${kind} 引用：${id}`);
  };
  const textRef = async (ref: Value, file: string, location: string) => {
    if (!await safePath(ref.file, file, location)) return;
    const block = blocks.get(ref.block_id);
    if (!block || block.file !== ref.file) report('missing_block', file, location, `找不到正文块：${ref.file}#${ref.block_id}`);
  };
  const visitReferences = async (value: any, file: string, location = ''): Promise<void> => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.file === 'string' && typeof value.block_id === 'string') {
      await textRef(value, file, location);
      return;
    }
    if (Array.isArray(value)) { for (const [i, child] of value.entries()) await visitReferences(child, file, `${location}/${i}`); }
    else for (const [key, child] of Object.entries(value)) await visitReferences(child, file, `${location}/${key}`);
  };
  for (const [file, value] of documents) {
    await visitReferences(value, file);
    if (value.kind === 'catalog') {
      for (const id of value.feature_ids) entityRef(id, 'feature', file, '/feature_ids');
      for (const id of value.journey_ids) entityRef(id, 'journey', file, '/journey_ids');
    }
    if (value.kind === 'runbook') for (const action of value.actions) for (const assertion of action.assertions) await textRef(assertion.text_ref, file, `/actions/${action.id}/assertions/${assertion.id}`);
    if (value.kind === 'maintenance') for (const scope of value.scopes) {
      if (!['feature', 'journey'].includes(entities.get(scope.scope_id)?.kind ?? '')) report('missing_reference', file, '/scopes', `维护范围不存在：${scope.scope_id}`);
    }
  }
  for (const entity of entities.values()) {
    const { file, id } = entity;
    const value = entity.value as Value;
    for (const role of value.role_ids ?? []) if (!roles.has(role)) report('missing_role', file, id, `找不到角色：${role}`);
    if (value.kind === 'feature') {
      if (value.parent_id) entityRef(value.parent_id, 'feature', file, '/parent_id');
      if (value.parent_id === id) report('cyclic_feature', file, id, '功能不能作为自己的父功能');
      for (const journey of value.journey_ids) entityRef(journey, 'journey', file, '/journey_ids');
      const visited = new Set<string>([id]);
      let parent = value.parent_id;
      while (typeof parent === 'string' && entities.has(parent)) {
        if (visited.has(parent)) { report('cyclic_feature', file, id, '功能父子关系存在循环'); break; }
        visited.add(parent);
        parent = entities.get(parent)?.value.parent_id;
      }
    }
    if (value.kind === 'journey') {
      entityRef(value.feature_id, 'feature', file, '/feature_id');
      const featureJourneys = entities.get(value.feature_id)?.value.journey_ids as string[] | undefined;
      if (featureJourneys && !featureJourneys.includes(id)) report('unlinked_journey', file, id, '功能目录未登记此流程');
      for (const branch of value.branches) {
        if (!value.steps.some((step: Value) => step.id === branch.from_step)) report('missing_reference', file, '/branches', `分支不属于本流程步骤：${branch.from_step}`);
      }
    }
    if (value.kind === 'step') {
      const exec = value.execution_ref;
      await safePath(exec.file, file, `${id}/execution_ref`);
      const action = actions.get(`${exec.file}#${exec.action_id}`);
      if (!action) report('missing_action', file, `${id}/execution_ref`, `找不到执行动作：${exec.file}#${exec.action_id}`);
      else for (const check of value.check_refs) {
        const assertion = action.assertions.find((item: Value) => item.id === check);
        if (!assertion) report('missing_assertion', file, `${id}/check_refs`, `找不到断言：${check}`);
        else if (!value.result_refs.some((result: Value) => result.file === assertion.text_ref.file && result.block_id === assertion.text_ref.block_id)) report('unlinked_assertion', file, `${id}/check_refs`, `断言未关联本步骤结果：${check}`);
      }
      if (value.check_refs.length === 0 || value.result_refs.length === 0) report('missing_result', file, id, '步骤缺少结果正文或检查项');
      for (const asset of value.asset_refs) {
        entityRef(asset, 'asset', file, `${id}/asset_refs`);
        const linkedSteps = entities.get(asset)?.value.step_ids as string[] | undefined;
        if (linkedSteps?.includes(id) === false) report('unlinked_asset', file, id, `素材未关联本步骤：${asset}`);
      }
    }
    if (value.kind === 'evidence') {
      const source = sources.get(value.source_id);
      if (!source || source.version !== value.source_version && !source.history_versions.includes(value.source_version)) report('source_version_mismatch', file, id, `来源不存在或版本未登记为当前及历史版本：${value.source_id}`);
      if (value.type === 'observation') {
        if (!environments.has(value.environment_id)) report('missing_environment', file, id, '运行证据的环境不存在');
        if (!roles.has(value.role_id)) report('missing_role', file, id, '运行证据的角色不存在');
        const environment = environments.get(value.environment_id);
        if (environment && environment.build_version !== value.environment_build_version) report('environment_version_mismatch', file, id, '运行证据与环境档案的构建版本不一致');
        if (environment && !environment.role_ids.includes(value.role_id)) report('environment_role_mismatch', file, id, '环境档案不包含该运行角色');
        const visitedSteps = new Set<string>();
        for (const result of value.step_results) {
          entityRef(result.step_id, 'step', file, id);
          if (visitedSteps.has(result.step_id)) report('duplicate_step_result', file, id, '运行证据包含重复步骤结果');
          visitedSteps.add(result.step_id);
          if (value.verification === 'passed' && result.verification !== 'passed') report('verification_mismatch', file, id, '证据声明通过，但存在未通过的步骤');
          for (const asset of result.asset_ids) {
            entityRef(asset, 'asset', file, id);
            const recorded = entities.get(asset)?.value as Value | undefined;
            if (recorded && (recorded.environment_id !== value.environment_id
              || recorded.version !== value.environment_build_version || recorded.verification !== result.verification
              || !recorded.step_ids.includes(result.step_id))) report('asset_evidence_mismatch', file, id, `运行素材的环境、版本、结果或步骤不一致：${asset}`);
          }
        }
      }
    }
    if (value.kind === 'asset') {
      const absolute = await safePath(value.file, file, `${id}/file`);
      if (absolute) {
        const hash = createHash('sha256').update(await readFile(absolute)).digest('hex');
        if (hash !== value.sha256) report('asset_hash_mismatch', file, id, `素材哈希不符：${value.file}`);
      }
      for (const step of value.step_ids) entityRef(step, 'step', file, `${id}/step_ids`);
      if (!environments.has(value.environment_id)) report('missing_environment', file, id, `找不到采集环境：${value.environment_id}`);
      if (value.verification === 'passed' && environments.get(value.environment_id)?.build_version !== value.version) report('environment_version_mismatch', file, id, '已通过素材的构建版本与环境档案不一致');
      if (value.derived_from) entityRef(value.derived_from, 'asset', file, '/derived_from');
    }
    if (value.kind === 'relation') for (const endpoint of [value.from, value.to]) {
      if (!entities.has(endpoint) && !blocks.has(endpoint) && !sources.has(endpoint)) report('missing_reference', file, id, `关系端点不存在：${endpoint}`);
    }
    if (value.kind === 'publication') {
      for (const input of value.input_ids) if (!entities.has(input) && !blocks.has(input)) report('missing_reference', file, id, `成品输入不存在：${input}`);
      for (const role of value.audience) if (!roles.has(role)) report('missing_role', file, id, `成品受众不存在：${role}`);
      for (const output of value.outputs) {
        if (value.output_base !== 'project') await safePath(output, file, `${id}/outputs`);
        else if (isAbsolute(output) || /^[A-Za-z]:|\\|(^|\/)\.\.?(\/|$)/.test(output)) report('unsafe_path', file, `${id}/outputs`, `项目成品路径必须是安全的相对路径：${output}`);
      }
    }
  }
  return { valid: diagnostics.length === 0, diagnostics, entities, blocks };
}
