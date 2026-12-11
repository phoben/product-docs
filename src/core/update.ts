import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validatePackage } from '../schema/index.ts';
import { applyProgress, readMaintenance, sameSources, type SourceVersion } from './state.ts';

interface Block { id: string; text: string; start: number; end: number }
export interface MergeResult { text: string; conflicts: string[]; changedBlocks: string[]; missingBaseline: boolean }
function blocks(text: string) {
  const result = new Map<string, Block>();
  const expression = /<!-- product-docs:begin ([^\s]+) -->[\s\S]*?<!-- product-docs:end \1 -->/g;
  for (const match of text.matchAll(expression)) {
    const id = match[1];
    if (result.has(id)) throw new Error(`正文块编号重复：${id}`);
    result.set(id, { id, text: match[0], start: match.index!, end: match.index! + match[0].length });
  }
  if ((text.match(/<!-- product-docs:(?:begin|end) /g) || []).length !== result.size * 2) throw new Error('正文块标记不完整或嵌套');
  return result;
}
function outsideBlocks(text: string, managed: Map<string, Block>): string {
  let start = 0;
  const fragments: string[] = [];
  for (const block of managed.values()) {
    fragments.push(text.slice(start, block.start));
    start = block.end;
  }
  fragments.push(text.slice(start));
  // 增删生成块产生的空行不视为块外改写，实际文字和 Markdown 缩进仍逐行比较。
  return fragments.join('').split(/\r?\n/).filter(line => line.trim().length > 0).join('\n');
}
/** 仅替换明确标记的生成块，块外人工文字始终保留。 */
export function mergeBlocks(base: string | null, current: string, proposed: string): MergeResult {
  if (base === null) return { text: current, conflicts: ['missing_baseline'], changedBlocks: [], missingBaseline: true };
  const old = blocks(base), actual = blocks(current), next = blocks(proposed);
  const conflicts: string[] = [], changedBlocks: string[] = [];
  if (outsideBlocks(base, old) !== outsideBlocks(proposed, next)) conflicts.push('outside_blocks');
  const edits: Array<{ start: number; end: number; text: string }> = [];
  let appended = '';
  for (const id of new Set([...old.keys(), ...next.keys()])) {
    const original = old.get(id)?.text, present = actual.get(id), suggestion = next.get(id)?.text;
    if (suggestion === original || present?.text === suggestion) continue;
    if (present?.text !== original) { conflicts.push(id); continue; }
    if (!present && !original && suggestion) appended += '\n' + suggestion + '\n';
    else if (present) edits.push({ start: present.start, end: present.end, text: suggestion || '' });
    changedBlocks.push(id);
  }
  let text = current;
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  return { text: text + appended, conflicts, changedBlocks, missingBaseline: false };
}

export interface UpdateRequest {
  baseRevision: number;
  scopeId: string;
  changeId: string;
  target: SourceVersion;
  files: Array<{ path: string; base: string | null; proposed: string }>;
  structuredFiles?: Array<{ path: string; base_sha256: string | null; proposed: Record<string, unknown> }>;
  assetFiles?: Array<{ path: string; base_sha256: string | null; data_base64: string; sha256: string }>;
}
interface SavedFile { path: string; original: string | null; next: string; encoding?: 'base64' }
interface Journal { id: string; status: 'prepared' | 'committed' | 'rolled_back'; files: SavedFile[]; conflicts: Record<string, string[]>; suggestions: UpdateRequest['files']; structured_suggestions?: UpdateRequest['structuredFiles']; asset_suggestions?: UpdateRequest['assetFiles'] }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const baselinePath = (file: string) => `provenance/baselines/${Buffer.from(file).toString('hex')}.baseline`;
async function safe(root: string, file: string) {
  if (isAbsolute(file) || !file || /^[A-Za-z]:|\\|(^|\/)\.\.?(\/|$)/.test(file)) throw new Error('更新路径必须位于资料包中');
  let current = root;
  for (const part of file.split('/')) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('更新路径不能包含符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return current;
}
async function optional(file: string, encoding?: 'base64') {
  try { const bytes = await readFile(file); return bytes.toString(encoding ?? 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function replace(root: string, file: string, text: string | null, encoding?: 'base64', expected?: string | null) {
  const target = await safe(root, file);
  if (expected !== undefined && await optional(target, encoding) !== expected) throw new Error(`资料在提交期间发生变化，停止覆盖 ${file}`);
  if (text === null) { await rm(target, { force: true }); return; }
  await mkdir(dirname(target), { recursive: true });
  const temporary = target + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, encoding ? Buffer.from(text, encoding) : text, { flag: 'wx' });
  try {
    if (expected !== undefined && await optional(target, encoding) !== expected) throw new Error(`资料在提交期间发生变化，停止覆盖 ${file}`);
    await rename(temporary, target);
  }
  finally { await rm(temporary, { force: true }); }
}
export async function readGenerationBaseline(packageRoot: string, file: string) {
  await safe(resolve(packageRoot), file);
  return optional(await safe(resolve(packageRoot), baselinePath(file)));
}
/** 初次发布时登记实际生成稿，已有基线由更新事务维护。 */
export async function recordGeneratedBaselines(packageRoot: string, files: Array<{ path: string; text: string }>) {
  const root = resolve(packageRoot);
  const validated = await validatePackage(root);
  if (!validated.valid) throw new Error('资料包校验通过后才能登记生成基线');
  for (const file of files) {
    if (!file.path.endsWith('.md') || await optional(await safe(root, file.path)) !== file.text) throw new Error('生成正文与实际发布内容不一致');
    const target = await safe(root, baselinePath(file.path));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.text, { flag: 'wx' });
  }
}
async function withLock<T>(root: string, operation: () => Promise<T>, recovering = false) {
  const path = await safe(root, 'maintenance.json.lock');
  if (recovering) {
    const saved = await optional(path);
    if (saved) {
      const owner = JSON.parse(saved);
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('锁归属未知，无法自动恢复');
      try { process.kill(owner.pid, 0); throw new Error('仍有进程持有写锁，停止恢复'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        if (await optional(path) !== saved) throw new Error('锁已被其他写入者更换');
        await rm(path);
      }
    }
  }
  const lock = await open(path, 'wx');
  await lock.writeFile(JSON.stringify({ pid: process.pid, writer_id: randomUUID() }));
  try { return await operation(); }
  finally { await lock.close(); await rm(path, { force: true }); }
}

export async function applyUpdate(packageRoot: string, request: UpdateRequest) {
  const root = resolve(packageRoot);
  if ((await lstat(root)).isSymbolicLink()) throw new Error('资料根目录不能是符号链接');
  return withLock(root, async () => {
    const state = await readMaintenance(await safe(root, 'maintenance.json'));
    if (state.revision !== request.baseRevision) throw new Error('资料修订号已变化，重新分析后再更新');
    const before = await validatePackage(root);
    if (!before.valid) throw new Error('现行资料校验失败，请先修复再进行更新');
    const duplicate = new Set<string>();
    const reserve = async (path: string) => {
      if (duplicate.has(path)) throw new Error('更新文件路径重复');
      await safe(root, path); duplicate.add(path);
    };
    for (const file of request.files) {
      if (!file.path.endsWith('.md') || file.path.startsWith('provenance/')) throw new Error('正文更新只接受当前 Markdown 文件');
      await reserve(file.path);
    }
    for (const file of request.structuredFiles ?? []) {
      if (!( ['manifest.json', 'catalog.json', 'relations.json'].includes(file.path)
        || /^(features|media|publications|training)\/.+\.json$/.test(file.path))
        || file.path.split('/').includes('provenance') || file.path.split('/').includes('maintenance.json')
        || !file.proposed || Array.isArray(file.proposed) || typeof file.proposed !== 'object') throw new Error('结构更新只接受当前资料 JSON，维护进度和历史文件由工具管理');
      await reserve(file.path);
    }
    for (const file of request.assetFiles ?? []) {
      if (!/^media\/.+\.(png|jpe?g|webp|gif|svg)$/i.test(file.path)) throw new Error('素材更新只接受 media 中的图片');
      await reserve(file.path);
    }
    const stage = await mkdtemp(join(tmpdir(), 'pdocs-update-'));
    const id = `update_${randomUUID()}`;
    const journalPath = `provenance/updates/${id}.journal`;
    const journal: Journal = { id, status: 'prepared', files: [], conflicts: {}, suggestions: request.files,
      structured_suggestions: request.structuredFiles, asset_suggestions: request.assetFiles };
    const edits = new Map<string, SavedFile>();
    const queue = async (path: string, next: string, encoding?: 'base64', capturedOriginal?: string | null) => {
      const existing = edits.get(path);
      if (existing && existing.encoding !== encoding) throw new Error('同一文件的编码冲突');
      const original = existing ? existing.original : capturedOriginal !== undefined ? capturedOriginal : await optional(await safe(root, path), encoding);
      if (original === next) edits.delete(path);
      else edits.set(path, { path, original, next, ...(encoding ? { encoding } : {}) });
      await replace(stage, path, next, encoding);
    };
    const checkHash = async (path: string, expected: string | null, encoding?: 'base64') => {
      if (expected !== null && !/^[0-9a-f]{64}$/.test(expected)) throw new Error('更新基线哈希无效');
      const original = await optional(await safe(root, path), encoding);
      const actual = original === null ? null : hash(encoding ? Buffer.from(original, encoding) : original);
      if (actual !== expected) throw new Error(`更新文件的基线未知或已被人工修改，停止覆盖 ${path}`);
      return original;
    };
    try {
      await cp(root, stage, { recursive: true });
      const changed = new Set<string>();
      for (const file of request.files) {
        const original = await optional(await safe(root, file.path));
        const recorded = await readGenerationBaseline(root, file.path);
        if (file.base !== null && recorded !== file.base) throw new Error('缺少匹配的生成基线，请使用建议模式保留原稿');
        const result = mergeBlocks(file.base, original || '', file.proposed);
        if (result.conflicts.length) journal.conflicts[file.path] = result.conflicts;
        if (result.text !== (original || '')) {
          await queue(file.path, result.text, undefined, original);
          for (const block of result.changedBlocks) changed.add(block);
        }
      }
      const conflicted = Object.keys(journal.conflicts).length > 0;
      const hasStructuredChanges = !!(request.structuredFiles?.length || request.assetFiles?.length);
      if (conflicted && hasStructuredChanges) {
        // 同一批的正文有冲突时不发布结构或素材，保存整批建议供后续复核。
        edits.clear(); changed.clear();
        await rm(stage, { recursive: true, force: true });
        await cp(root, stage, { recursive: true });
      } else {
        for (const file of request.structuredFiles ?? []) {
          const original = await checkHash(file.path, file.base_sha256);
          await queue(file.path, JSON.stringify(file.proposed, null, 2) + '\n', undefined, original);
        }
        for (const file of request.assetFiles ?? []) {
          const bytes = Buffer.from(file.data_base64, 'base64');
          if (bytes.toString('base64') !== file.data_base64 || hash(bytes) !== file.sha256) throw new Error('素材 base64 或内容哈希不匹配');
          if (/\.png$/i.test(file.path) && !bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('PNG 素材缺少正确文件签名');
          const original = await checkHash(file.path, file.base_sha256, 'base64');
          await queue(file.path, file.data_base64, 'base64', original);
        }
      }
      const nextState = applyProgress(state, { scope_id: request.scopeId, change_id: request.changeId, phase: 'documented', target: request.target,
        outcome: conflicted ? 'conflict' : 'passed', reason: conflicted ? '正文存在人工修改冲突、生成块外变更或缺少可靠生成基线，已保留原稿及整批建议' : undefined });
      await queue('maintenance.json', JSON.stringify(nextState, null, 2) + '\n');
      const validated = await validatePackage(stage);
      if (!validated.valid) throw new Error(`暂存资料校验失败：${JSON.stringify(validated.diagnostics)}`);
      if (!conflicted) {
        const project = [...validated.entities.values()].find(entity => entity.kind === 'project');
        const sources = project?.value.sources as Array<{ source_id: string; version: string }> | undefined;
        if (!sources || !sameSources(Object.fromEntries(sources.map(source => [source.source_id, source.version])), request.target)) throw new Error('暂存资料当前来源版本与更新目标不一致');
      }
      for (const entity of before.entities.values()) {
        if (entity.kind === 'feature' && validated.entities.get(entity.id)?.kind !== 'feature') throw new Error(`更新丢失已有功能编号 ${entity.id}`);
      }
      const affected = new Set(changed);
      for (const entity of [...before.entities.values(), ...validated.entities.values()]) {
        if (edits.has(entity.file) && entity.kind !== 'publication' && !isDeepStrictEqual(before.entities.get(entity.id)?.value, validated.entities.get(entity.id)?.value)
          || entity.kind === 'asset' && edits.has(String(entity.value.file))) affected.add(entity.id);
      }
      const strings = (value: unknown): string[] => typeof value === 'string' ? [value]
        : Array.isArray(value) ? value.flatMap(strings)
          : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const entity of validated.entities.values()) {
          if (entity.kind === 'publication' || affected.has(entity.id)) continue;
          if (strings(entity.value).some(item => affected.has(item))) { affected.add(entity.id); expanded = true; }
        }
      }
      const publications = new Map<string, unknown>();
      for (const entity of validated.entities.values()) {
        if (entity.kind !== 'publication' || !(entity.value.input_ids as string[]).some(item => affected.has(item))) continue;
        const data = publications.get(entity.file) ?? JSON.parse((await optional(await safe(stage, entity.file)))!);
        const mark = (value: unknown) => {
          if (!value || typeof value !== 'object') return;
          const item = value as Record<string, unknown>;
          if (item.kind === 'publication' && item.id === entity.id) item.freshness = 'stale';
          for (const child of Object.values(item)) if (Array.isArray(child)) child.forEach(mark);
        };
        mark(data); publications.set(entity.file, data);
      }
      for (const [path, data] of publications) await queue(path, JSON.stringify(data, null, 2) + '\n');
      for (const file of request.files) {
        if (journal.conflicts[file.path] || conflicted && hasStructuredChanges) continue;
        await queue(baselinePath(file.path), file.proposed);
      }
      const final = await validatePackage(stage);
      if (!final.valid) throw new Error(`成品状态更新后的资料校验失败：${JSON.stringify(final.diagnostics)}`);
      journal.files = [...edits.values()];
      for (const file of journal.files) if (await optional(await safe(root, file.path), file.encoding) !== file.original) throw new Error('资料在准备期间发生变化，停止覆盖');
      await replace(root, journalPath, JSON.stringify(journal, null, 2));
      try {
        for (const file of journal.files) await replace(root, file.path, file.next, file.encoding, file.original);
        journal.status = 'committed';
        await replace(root, journalPath, JSON.stringify(journal, null, 2));
      } catch (error) {
        let conflict = false;
        for (const file of [...journal.files].reverse()) {
          const current = await optional(await safe(root, file.path), file.encoding);
          if (current === file.next) await replace(root, file.path, file.original, file.encoding, current);
          else if (current !== file.original) conflict = true;
        }
        if (!conflict) journal.status = 'rolled_back';
        await replace(root, journalPath, JSON.stringify(journal, null, 2));
        throw error;
      }
      return { update_id: id, status: conflicted ? 'blocked' : 'completed', conflicts: journal.conflicts,
        changed_blocks: [...changed], changed_files: journal.files.filter(file => !file.path.startsWith('provenance/')).map(file => file.path), revision: nextState.revision };
    } finally { await rm(stage, { recursive: true, force: true }); }
  });
}

export async function recoverUpdate(packageRoot: string, id: string) {
  if (!/^update_[0-9a-f-]{36}$/.test(id)) throw new Error('更新编号无效');
  const root = resolve(packageRoot);
  return withLock(root, async () => {
    const path = `provenance/updates/${id}.journal`;
    const journal: Journal = JSON.parse(await readFile(await safe(root, path), 'utf8'));
    if (journal.id !== id || !Array.isArray(journal.files) || !['prepared', 'committed', 'rolled_back'].includes(journal.status)
      || journal.files.some(file => file.encoding !== undefined && file.encoding !== 'base64')) throw new Error('恢复记录身份或编码不匹配');
    if (journal.status !== 'prepared') return { status: journal.status };
    for (const file of journal.files) {
      const current = await optional(await safe(root, file.path), file.encoding);
      if (current !== file.original && current !== file.next) throw new Error('恢复目标已有其他修改，保留现场并报告冲突');
    }
    for (const file of [...journal.files].reverse()) {
      const current = await optional(await safe(root, file.path), file.encoding);
      if (current !== file.original && current !== file.next) throw new Error('恢复目标在提交期间发生其他修改');
      await replace(root, file.path, file.original, file.encoding, current);
    }
    journal.status = 'rolled_back';
    await replace(root, path, JSON.stringify(journal, null, 2));
    return { status: 'rolled_back' };
  }, true);
}
