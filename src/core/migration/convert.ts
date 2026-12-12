import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { digest as knowledgeDigest, type ProjectData } from '../../schema/knowledge.ts';
import { validatePackage } from '../../schema/index.ts';
import { assertNoSymbolicPath } from '../source-identity.ts';
import { readKnowledge, saveKnowledge } from '../knowledge/store.ts';
import { queryKnowledge, queryLocalKnowledge, rebuildQueryIndex } from '../query/index.ts';
import { digest, inventory, object, safeRelative, type Inventory } from './inventory.ts';
import type { planMigration } from './plan.ts';

export const firstRevision = 'docs/knowledge/revisions/0000000000000001.json';
type Plan = Awaited<ReturnType<typeof planMigration>>;

/** 备份盘点覆盖的原件，连同文件权限和 Git 公共目录登记；逐项复算后才使用备份。 */
export async function copyOriginals(original: Inventory, backup: string) {
  const dirs: Array<{ path: string; mode: number }> = [];
  const scopes = [];
  for (const entry of original.entries) {
    if (!safeRelative(entry.path) || entry.kind === 'unreadable' || entry.mode === undefined) throw new Error('原件不能安全备份');
    const path = join(backup, entry.path);
    scopes.push({ path, label: entry.path });
    if (entry.kind === 'directory') {
      await mkdir(path, { recursive: true });
      dirs.push({ path, mode: entry.mode });
      continue;
    }
    const source = original.sourcePath(entry.path)!;
    await assertNoSymbolicPath(source);
    await mkdir(dirname(path), { recursive: true });
    await copyFile(source, path, constants.COPYFILE_EXCL);
    await chmod(path, entry.mode);
  }
  for (const { path, mode } of dirs.reverse()) await chmod(path, mode);
  const copied = await inventory(scopes, new Set());
  if (copied.sha256 !== original.sha256) throw new Error('备份的清单、权限或字节摘要与预检不符');
  return copied;
}

export async function convertMigration(staging: string, backup: string, local: string, plan: Plan, copied: Inventory) {
  const docs = join(backup, plan.docs_dir);
  const legacy = await validatePackage(docs);
  if (!legacy.valid) throw new Error('隔离区内旧版资料读取失败');
  const manifest = JSON.parse(await readFile(join(docs, 'manifest.json'), 'utf8'));
  const catalog = JSON.parse(await readFile(join(docs, 'catalog.json'), 'utf8'));
  if (knowledgeDigest(manifest.sources) !== knowledgeDigest(plan.source_versions)) throw new Error('旧清单来源向量无法对应');

  const featureIds = new Set(plan.entities.filter(item => item.kind === 'feature').map(item => item.old_id));
  const records: Array<{ schema_version: '2.0'; id: string; kind: 'feature' | 'role'; name: string;
    revision: number; lifecycle: 'active' | 'retired'; domain: string }> = [];
  for (const item of legacy.entities.values()) {
    if (!featureIds.has(item.id) || !['active', 'retired'].includes(String(item.value.lifecycle))) continue;
    records.push({ schema_version: '2.0', kind: 'feature', id: item.id, name: String(item.value.name), revision: 1,
      lifecycle: item.value.lifecycle as 'active' | 'retired', domain: 'legacy' });
  }
  for (const role of catalog.roles) records.push({ schema_version: '2.0', kind: 'role', id: role.id, name: role.name,
    revision: 1, lifecycle: 'active', domain: 'legacy' });
  const imported = new Set(records.map(record => record.id));
  // 字段和关系的语义未经核对。旧流程、证据和多义关系保留原编号与原件，进入复核清单。
  const archived = plan.entities.filter(item => !imported.has(item.old_id));
  const archive = { plan_id: plan.plan_id, converter_version: plan.converter_version, imported_at: new Date().toISOString(),
    original: { sha256: copied.sha256, files: copied.entries }, docs_dir: plan.docs_dir,
    sources: plan.sources, source_versions: plan.source_versions, entities: plan.entities, blocks: plan.blocks,
    dependency_lock: plan.dependency_lock, retained: plan.retained, hosts: plan.hosts, pending: plan.pending,
    review: { status: 'needs_review', records: archived, blocks: plan.blocks.map(item => item.candidate.id),
      relations_path: (plan.docs_dir === '.' ? '' : plan.docs_dir + '/') + 'relations.json',
      scope_complete: false, collection_dependencies: 'unknown', findings: plan.findings } };
  const archiveText = JSON.stringify(archive, null, 2) + '\n';
  await writeFile(join(staging, 'archive.json'), archiveText, { flag: 'wx' });

  const candidate: ProjectData & { base_digest: null } = { schema_version: '2.0', project_id: manifest.id, base_digest: null,
    domains: [{ namespace: 'legacy', version: '1.0', requires: { core: '1.0' }, predicates: [] }], inventory: [], records };
  const converted = await saveKnowledge(staging, candidate);
  if (converted.status !== 'completed') throw new Error('新格式的项目身份、模型或对象无法校验');
  const location = join(staging, firstRevision);
  const { digest: _prior, ...body } = JSON.parse(await readFile(location, 'utf8'));
  body.migration = { plan_id: plan.plan_id, converter_version: plan.converter_version, input_sha256: copied.sha256,
    archive_sha256: digest(archiveText), configuration: { legacy_docs_dir: plan.docs_dir, source_versions: plan.source_versions,
      dependency_lock: plan.dependency_lock } };
  const revisionDigest = knowledgeDigest(body);
  const contents = JSON.stringify({ ...body, digest: revisionDigest }, null, 2) + '\n';
  await writeFile(location, contents);

  const newRead: unknown = await readKnowledge(staging);
  if (!object(newRead) || !Array.isArray(newRead.records) || knowledgeDigest(newRead.records) !== knowledgeDigest(records) ||
      newRead.project_id !== manifest.id) throw new Error('新入口读回的对象或身份与转换候选不符');
  const index = await rebuildQueryIndex(staging);
  if (index.status !== 'completed') throw new Error('隔离区无法重建查询索引');
  const sample = records.find(item => item.lifecycle === 'active');
  const inquiry: unknown = sample ? await queryLocalKnowledge(staging, { text: sample.id }) : await queryLocalKnowledge(staging, { overview: true });
  const rule: unknown = await queryLocalKnowledge(staging, { kind: 'claim' });
  if (!object(inquiry) || inquiry.status !== 'completed' || sample && (!Array.isArray(inquiry.results) ||
      !inquiry.results.some(hit => object(hit) && object(hit.record) && hit.record.id === sample.id)) ||
      !object(rule) || rule.status !== 'completed' || rule.total !== 0) {
    throw new Error('新入口试跑未复现导航编号或错误采纳了业务结论');
  }
  const delivery: unknown = await queryKnowledge(staging, { purpose: 'delivery' }, {
    subject: 'migration-preview', permissionVersion: '1', records, delivery: [], cursorKey: randomBytes(32),
  });
  if (!object(delivery) || delivery.status !== 'completed' || delivery.total !== 0) throw new Error('读者预览包含未核对材料');
  await writeFile(join(staging, 'reader-preview.html'), '<!doctype html>\n<html lang="zh-CN"><meta charset="utf-8">\n' +
    '<title>知识读者预览</title><main><h1>知识读者预览</h1><p>暂无已核对并可供读者使用的业务结论。</p></main></html>\n', { flag: 'wx' });
  return { contents, receipt: { status: 'completed', plan_id: plan.plan_id, converter_version: plan.converter_version,
    original_sha256: copied.sha256, revision: 1, revision_digest: revisionDigest, archive: local + '/archive.json',
    preview: local + '/reader-preview.html', checks: { original_entries: copied.entries.length, legacy_read: 'passed',
      knowledge_read: 'passed', index: 'rebuilt_in_staging', navigation_query: 'passed', adopted_claims: 0, reader_items: 0,
      converted_objects: records.length, archived_objects: archived.length, pending_blocks: plan.blocks.length } } };
}
