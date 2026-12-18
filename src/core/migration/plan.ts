import { readdir, statfs } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { canonicalPath, canonicalProjectPath } from '../paths.ts';
import { managedFiles } from '../install.ts';
import { parseProjectDependencyLock } from '../../dependencies/project-lock.ts';
import { validatePackage } from '../../schema/index.ts';
import { digest, inventory, inventoryText, jsonObject, object, readOriginal, readableText, safeRelative, type Finding, type Inventory, type Report } from './inventory.ts';
import { inspectHosts } from './hosts.ts';
import { inspectSourceLocations, mapSources } from './sources.ts';

const configPath = 'product-docs.config.json';
const lockPath = 'product-docs.lock.json';
const converter = 'product-docs-1.0-preview.1';
const version = '1.0';
const paths = [configPath, lockPath, 'ontowick.config.json', 'ontowick.lock.json', '.ontowick', 'docs/knowledge/revisions',
  '.product-docs', 'build/product-docs', 'AGENTS.md', 'CLAUDE.md', '.codex/hooks.json', '.claude/settings.json', ...managedFiles];
const rootDocumentPaths = ['manifest.json', 'catalog.json', 'relations.json', 'maintenance.json', 'features', 'media', 'publications', 'provenance'];
// 实际环境、检出和索引是本地生成目录。保留指针、锁与归属记录，恢复时用原锁复建环境。
const excluded = new Set(['.product-docs/migrations', '.product-docs/sources/checkouts', '.product-docs/cache', '.product-docs/tools/remotion/node_modules',
  '.product-docs/tools/remotion/jobs', '.product-docs/tools/site', '.product-docs/inputs/knowledge.json', '.product-docs/knowledge-transactions']);

async function configuredProject(root: string, report: Report) {
  let raw: Buffer | null = null;
  let config: Record<string, unknown> | undefined;
  let docs = 'docs/product';
  try {
    raw = await readOriginal(join(root, configPath));
    if (raw !== null) {
      const value: unknown = JSON.parse(readableText(raw));
      if (!object(value) || value.schema_version !== version || typeof value.docs_dir !== 'string' || !value.docs_dir.trim())
        throw new Error('旧版配置格式无效');
      const output = relative(root, await canonicalProjectPath(root, value.docs_dir)).split(sep).join('/') || '.';
      if (output !== '.') {
        const lower = output.toLowerCase();
        if (!safeRelative(output) || ['.git', '.product-docs', '.ontowick', 'node_modules'].includes(lower.split('/')[0])
          || lower === 'build/product-docs' || lower.startsWith('build/product-docs/')) throw new Error('资料目录和其他资产位置冲突');
      }
      if (Object.keys(value).some(key => !['schema_version', 'docs_dir', 'sources', 'language', 'host', 'hosts', 'artifact_registration', 'delivery_summary'].includes(key)))
        report('unknown_format', configPath, '旧配置含当前转换器无法识别的字段，保留完整配置');
      config = value;
      docs = output;
    }
  } catch {
    report('unknown_format', configPath, '旧配置或资料目录无法安全识别，请核对原配置');
  }
  return { config, docs, configHash: raw === null ? undefined : digest(raw) };
}

async function inspectLock(original: Inventory, report: Report) {
  const raw = await inventoryText(original, lockPath, report);
  if (raw === null) return { status: original.files.has(lockPath) ? 'review' : 'missing' };
  try {
    const lock = parseProjectDependencyLock(raw);
    return { status: 'preserve', sha256: digest(raw), dependency_count: lock.dependencies.length,
      runtime_locks: Object.entries(lock.runtime_locks ?? {}).map(([capability, pin]) => ({ capability, version: pin.version, sha256: pin.sha256 })) };
  } catch {
    report('unknown_format', lockPath, '旧共享依赖锁的版本、内容或完整性无法确认');
    return { status: 'review', sha256: digest(raw) };
  }
}

async function inspectDocuments(root: string, docs: string, selected: string[], original: Inventory, report: Report) {
  const prefix = docs === '.' ? '' : docs + '/';
  const inDocs = (path: string) => selected.some(item => path === item || path.startsWith(item + '/'));
  const manifestFile = prefix + 'manifest.json';
  const manifest = await jsonObject(original, manifestFile, report);
  const selectedFiles = original.entries.filter(file => inDocs(file.path));
  const retainedFiles = selectedFiles.filter(file => file.kind === 'file').map(file => file.path);
  if (!manifest || manifest.schema_version !== version || manifest.kind !== 'project') {
    report(manifest ? 'unknown_format' : 'legacy_manifest_missing', manifestFile, '没有可识别的 1.0 项目资料清单');
  }
  const knownSources = Array.isArray(manifest?.sources) ? manifest.sources.flatMap(value => object(value)
    && typeof value.source_id === 'string' && typeof value.version === 'string' ? [{ source_id: value.source_id, version: value.version }] : []) : [];
  const entities: Array<{ old_id: string; new_id: string; kind: string; path: string }> = [];
  const blocks: Array<{
    path: string; old_block_id: string; line: number; body_sha256: string; baseline: 'present' | 'missing' | 'review';
    baseline_path: string; historical_evidence_ids: string[];
    candidate: { id: string; status: 'needs_review'; verification: 'not_run'; valid_time: 'unknown' };
  }> = [];
  if (!manifest || manifest.schema_version !== version || manifest.kind !== 'project'
    || selectedFiles.some(file => file.kind === 'unreadable')) {
    return { entities, blocks, knownSources, retainedFiles };
  }
  const includedPaths = new Set(selectedFiles.map(file => file.path.slice(prefix.length)));
  const validation = await validatePackage(join(root, docs), { includedPaths });
  for (const item of validation.diagnostics) {
    if (['unsupported_version', 'unknown_kind', 'invalid_json', 'invalid_schema'].includes(item.code))
      report('unknown_format', prefix + item.file, '旧资料文件包含当前转换器不支持的版本、类型或字段');
    else report('legacy_' + item.code, prefix + item.file, '旧资料校验发现待复核项（' + item.code + '）');
  }
  const duplicateIds = new Set(validation.diagnostics.filter(item => item.code === 'duplicate_id').map(item => item.location));
  const keep = (id: unknown, kind: string, file: string) => {
    if (typeof id === 'string' && !duplicateIds.has(id)) entities.push({ old_id: id, new_id: id, kind, path: prefix + file });
  };
  const includeList = (values: unknown, kind: string, file: string) => {
    if (Array.isArray(values)) for (const value of values) if (object(value)) keep(value.id, kind, file);
  };
  const catalog = await jsonObject(original, prefix + 'catalog.json', report);
  const invalidFiles = new Set(validation.diagnostics.filter(item => ['unknown_kind', 'invalid_schema', 'unsupported_version', 'invalid_json'].includes(item.code)).map(item => item.file));
  if (!invalidFiles.has('catalog.json')) includeList(catalog?.roles, 'role', 'catalog.json');
  if (!invalidFiles.has('manifest.json')) includeList(manifest.environments, 'environment', 'manifest.json');
  const evidenceByBlock = new Map<string, string[]>();
  for (const entry of validation.entities.values()) {
    keep(entry.id, entry.kind, entry.file);
    const refs = entry.value.conclusion_refs;
    if (entry.kind === 'evidence' && !duplicateIds.has(entry.id) && Array.isArray(refs)) for (const ref of refs) {
      if (!object(ref) || typeof ref.file !== 'string' || typeof ref.block_id !== 'string') continue;
      const key = JSON.stringify([ref.file, ref.block_id]);
      const ids = evidenceByBlock.get(key) ?? [];
      ids.push(entry.id);
      evidenceByBlock.set(key, ids);
    }
  }
  // 旧正文块是待拆分的候选输入。只有后续核对具体陈述与原证据，才能记录核验或业务生效时间。
  const invalidBlocks = new Set(validation.diagnostics.filter(item => ['invalid_block', 'duplicate_block', 'empty_block'].includes(item.code)).map(item => item.file));
  if (validation.diagnostics.some(item => item.code === 'duplicate_block')) {
    // 重复编号会连带污染扫描中先出现的同名块，待消除歧义后重新预检。
    return { entities, blocks, knownSources, retainedFiles };
  }
  const bases = new Map<string, string | null>();
  for (const block of validation.blocks.values()) {
    if (invalidBlocks.has(block.file)) continue;
    const path = prefix + block.file;
    const baselinePath = prefix + 'provenance/baselines/' + Buffer.from(block.file).toString('hex') + '.baseline';
    if (!bases.has(baselinePath)) bases.set(baselinePath, await inventoryText(original, baselinePath, report));
    const base = bases.get(baselinePath) ?? null;
    const markers = base?.matchAll(/<!--\s*product-docs:begin\s+(\S+)\s*-->([\s\S]*?)<!--\s*product-docs:end\s+\1\s*-->/g);
    const prior = markers ? [...markers].filter(match => match[1] === block.id).map(match => match[2].trim()) : [];
    const baseline = prior.length === 0 ? 'missing' : prior.length === 1 && prior[0] === block.text ? 'present' : 'review';
    if (baseline === 'missing') report('missing_baseline', path + '#' + block.id, '找不到此旧块的生成基线，保留现稿等待核对');
    if (baseline === 'review') report('block_conflict', path + '#' + block.id, '现有块与生成基线不同或有多份基线，保留人工修订');
    const bodyHash = digest(block.text);
    blocks.push({ path, old_block_id: block.id, line: block.line, body_sha256: bodyHash, baseline, baseline_path: baselinePath,
      historical_evidence_ids: evidenceByBlock.get(JSON.stringify([block.file, block.id])) ?? [],
      candidate: { id: 'candidate_' + digest(JSON.stringify([block.file, block.id, bodyHash])), status: 'needs_review', verification: 'not_run', valid_time: 'unknown' } });
  }
  return { entities, blocks, knownSources, retainedFiles };
}

async function inspectState(prefix: string, original: Inventory, report: Report) {
  const checkpointPath = prefix + 'provenance/hooks/checkpoint.json';
  const checkpoint = await jsonObject(original, checkpointPath, report);
  const pending = new Set<string>();
  if (Array.isArray(checkpoint?.pending_runs) && checkpoint.pending_runs.every(id => typeof id === 'string' && /^run_[0-9a-f-]{36}$/.test(id))) {
    for (const id of checkpoint.pending_runs) pending.add(id);
  } else if (checkpoint?.pending_runs !== undefined) report('unknown_format', checkpointPath, '旧检查点待办格式无效');
  const eventPath = prefix + 'provenance/events/state.json';
  const events = await jsonObject(original, eventPath, report);
  const reminders: string[] = [];
  if (events) {
    if (events.schema_version !== version || !Array.isArray(events.reminders)) {
      report('unknown_format', eventPath, '旧宿主维护提醒格式不受支持');
    } else for (const item of events.reminders) {
      if (!object(item) || typeof item.id !== 'string' || !['pending', 'completed'].includes(String(item.status))) {
        report('unknown_format', eventPath, '旧宿主维护提醒的编号或状态无效');
      } else if (item.status === 'pending') reminders.push(item.id);
    }
  }
  const maintenancePath = prefix + 'maintenance.json';
  const maintenance = await jsonObject(original, maintenancePath, report);
  const changes: Array<{ scope_id: string; change_id: string; status: string }> = [];
  if (Array.isArray(maintenance?.scopes)) for (const scope of maintenance.scopes) {
    if (!object(scope) || typeof scope.scope_id !== 'string' || !Array.isArray(scope.pending_changes)) continue;
    const scopeId = scope.scope_id;
    for (const item of scope.pending_changes) if (object(item) && typeof item.change_id === 'string' && typeof item.status === 'string') {
      changes.push({ scope_id: scopeId, change_id: item.change_id, status: item.status });
    }
  }
  const writers: string[] = [];
  const journals: string[] = [];
  for (const { path } of original.entries) {
    if (/^git-common\/\d+\/source-identities\.json\.lock$/.test(path)
      || /^\.product-docs\/(?:install|recovery|codex-hooks|claude-hooks|publish|tools\/remotion\/prepare|batch-locks\/[^/]+|dependencies\/project-(?:write|recovery))\.lock$/.test(path)
      || /^\.product-docs\/dependencies\/environments\/(?:site|remotion)\/(?:write|recovery)\.lock$/.test(path)
      || [prefix + 'provenance/source-identities.lock', maintenancePath + '.lock', eventPath + '.lock'].includes(path)) writers.push(path);
    if (/^\.product-docs\/(?:install|checkpoint|codex-hooks|claude-hooks|dependencies\/runtime)-journal\.json$/.test(path)) journals.push(path);
    if (/^\.product-docs\/dependencies\/environments\/(?:site|remotion)\/transaction\.json$/.test(path)) journals.push(path);
    if (path.startsWith(prefix + 'provenance/updates/') && path.endsWith('.journal')
      || /^\.product-docs\/publish-transactions\/[^/]+\/journal\.json$/.test(path)) {
      const old = await jsonObject(original, path, report);
      if (old && !['committed', 'rolled_back'].includes(String(old.status))) journals.push(path);
    }
    if (/^\.product-docs\/runs\/run_[0-9a-f-]{36}\/run\.json$/.test(path)) {
      const run = await jsonObject(original, path, report);
      const id = path.split('/')[2];
      if (run?.schema_version !== version || run.run_id !== id || !['completed', 'needs_agent', 'blocked'].includes(String(run.status))) {
        if (run) report('unknown_format', path, '旧运行任务格式不受支持');
      } else if (run.status !== 'completed') pending.add(id);
    }
  }
  for (const path of writers) report('legacy_writer', path, '发现旧写锁。锁可能仍在使用，切换前须核实所有者和事务状态');
  for (const path of journals) report('unfinished_transaction', path, '发现需要使用旧版恢复或核对的事务');
  return { changes, pending_runs: [...pending].sort(), reminders: [...new Set(reminders)].sort(), writers, journals,
    checkpoint: checkpoint ? { path: checkpointPath, has_suggestion: object(checkpoint.suggestion) } : null };
}

/** 预检只读取原件和 Git 身份，计划返回调用方，不创建计划文件或写锁。 */
export async function planMigration(project: string) {
  return (await inspectMigration(project)).plan;
}

/** 复制原件时复用预检的物理位置，包括 Git 公共目录；位置不进入公开计划。 */
export async function inspectMigration(project: string, options?: {
  lockingDependencies?: boolean; recovery?: boolean; handoffPaths?: readonly string[];
}) {
  const root = await canonicalPath(project);
  const findings: Finding[] = [];
  const report: Report = (code, path, message, blocking = true) => {
    if (!findings.some(item => item.code === code && item.path === path)) findings.push({ code, path, message, blocking });
  };
  const { config, docs, configHash } = await configuredProject(root, report);
  const prefix = docs === '.' ? '' : docs + '/';
  const documentPaths = async () => docs === '.'
    ? [...rootDocumentPaths, ...(await readdir(root)).filter(file => file.endsWith('.md') && !['AGENTS.md', 'CLAUDE.md'].includes(file))]
    : [docs];
  const selected = await documentPaths();
  const locations = await inspectSourceLocations(root, config, report);
  const scopes = (documentPaths: string[]) => [...new Set([...paths, ...documentPaths])]
    .map(label => ({ path: join(root, label), label })).concat(locations.scopes);
  const ignored = new Set(excluded);
  if (options?.recovery) {
    ignored.add('docs/knowledge/revisions');
    ignored.add('.product-docs/dependencies/project-recovery.lock');
    for (const path of options.handoffPaths ?? []) ignored.add(path);
  }
  if (options?.lockingDependencies) ignored.add('.product-docs/dependencies/project-write.lock');
  const omitEmpty = ['.product-docs/inputs', '.product-docs/dependencies', '.product-docs'];
  const before = await inventory(scopes(selected), ignored, omitEmpty);
  if (before.files.get(configPath)?.sha256 !== configHash) report('original_changed', configPath, '读取配置与盘点期间出现变化，请在写入者暂停后重试');
  for (const file of before.entries) if (file.kind === 'unreadable') report('unreadable_asset', file.path, '无法读取原件或遇到符号链接，保留原位置并等待核对');
  for (const file of ['ontowick.config.json', 'ontowick.lock.json', '.ontowick', 'docs/knowledge/revisions']) if (before.files.has(file))
    report('target_conflict', file, '已存在 OntoWick 目标资产，切换前需确认新旧配置归属');
  const sources = await mapSources(root, prefix, locations, before, report);
  const documents = await inspectDocuments(root, docs, selected, before, report);
  for (const item of documents.knownSources) if (!sources.some(source => source.new_id === item.source_id))
    report('source_identity_unresolved', item.source_id, '旧清单中的来源版本已保留，当前来源尚未匹配该编号');
  const dependencyLock = await inspectLock(before, report);
  const hosts = await inspectHosts(before, report);
  const state = await inspectState(prefix, before, report);
  if (hosts.legacyHooks.length) for (const file of hosts.legacyHooks)
    report('legacy_hook_writer', file, '此宿主仍登记旧入口，切换前须停用旧写入者并重新审核宿主信任', false);
  const afterLocations = await inspectSourceLocations(root, config, report);
  if (JSON.stringify(locations) !== JSON.stringify(afterLocations)) report('original_changed', '.', '预检期间来源位置或公共 Git 目录发生变化，请重新盘点');
  const after = await inventory(scopes(await documentPaths()), ignored, omitEmpty);
  if (before.sha256 !== after.sha256) report('original_changed', '.', '预检期间原件发生变化，请暂停写入后重新盘点');
  const backupBytes = before.entries.reduce((total, file) => total + (file.bytes ?? 0), 0);
  const stagingBytes = backupBytes * 2;
  const volume = await statfs(root);
  const available = volume.bavail * volume.bsize;
  if (available < backupBytes + stagingBytes) report('insufficient_space', '.', '当前项目卷可用空间低于预检估算');
  const plan = {
    status: findings.some(item => item.blocking) ? 'blocked' : 'completed',
    schema_version: version, converter_version: converter,
    plan_id: 'migration_' + digest(JSON.stringify([converter, before.sha256, sources.map(({ key, kind, old_id, new_id }) => [key, kind, old_id, new_id]), docs])),
    docs_dir: docs, sources, source_versions: documents.knownSources, entities: documents.entities, blocks: documents.blocks,
    original: { before_sha256: before.sha256, after_sha256: after.sha256, files: before.entries },
    retained: { documents: documents.retainedFiles, historical_artifacts: before.entries.filter(file => file.kind === 'file' && file.path.startsWith('build/product-docs/')).map(file => file.path) },
    dependency_lock: dependencyLock, hosts: hosts.assets,
    pending: { runs: state.pending_runs, changes: state.changes, reminders: state.reminders, checkpoint: state.checkpoint },
    old_writers: { locks: state.writers, unresolved_transactions: state.journals, registered_hooks: hosts.legacyHooks, external_clients_verified: false },
    findings, space: { backup_bytes: backupBytes, staging_bytes: stagingBytes, required_bytes: backupBytes + stagingBytes, available_bytes: available, same_volume_required: true },
    rollback: { required: true, requirements: ['切换前停止旧版写入和监听，核对锁和未结束事务', '复查计划编号和原件摘要，在同卷备份原文件、权限与配置', '切换应保留旧入口、旧资料与恢复日志，回退前先保存两版和新改动'] },
  };
  return { plan, original: before };
}
