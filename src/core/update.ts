import { randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { validatePackage } from '../schema/index.ts';
import { applyProgress, readMaintenance, type SourceVersion } from './state.ts';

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
/** 仅替换明确标记的生成块，块外人工文字始终保留。 */
export function mergeBlocks(base: string | null, current: string, proposed: string): MergeResult {
  if (base === null) return { text: current, conflicts: ['missing_baseline'], changedBlocks: [], missingBaseline: true };
  const old = blocks(base), actual = blocks(current), next = blocks(proposed);
  const conflicts: string[] = [], changedBlocks: string[] = [];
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
}
interface SavedFile { path: string; original: string | null; next: string }
interface Journal { id: string; status: 'prepared' | 'committed' | 'rolled_back'; files: SavedFile[]; conflicts: Record<string, string[]>; suggestions: UpdateRequest['files'] }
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
async function optional(file: string) {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function replace(root: string, file: string, text: string | null) {
  const target = await safe(root, file);
  if (text === null) { await rm(target, { force: true }); return; }
  await mkdir(dirname(target), { recursive: true });
  const temporary = target + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, text, { flag: 'wx' });
  try { await rename(temporary, target); }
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
  return withLock(root, async () => {
    const state = await readMaintenance(await safe(root, 'maintenance.json'));
    if (state.revision !== request.baseRevision) throw new Error('资料修订号已变化，重新分析后再更新');
    const duplicate = new Set<string>();
    for (const file of request.files) {
      if (!file.path.endsWith('.md') || file.path.startsWith('provenance/') || duplicate.has(file.path)) throw new Error('正文更新只接受不重复的 Markdown 文件');
      await safe(root, file.path); duplicate.add(file.path);
    }
    const stage = await mkdtemp(join(tmpdir(), 'pdocs-update-'));
    const id = `update_${randomUUID()}`;
    const journalPath = `provenance/updates/${id}.journal`;
    const journal: Journal = { id, status: 'prepared', files: [], conflicts: {}, suggestions: request.files };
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
          journal.files.push({ path: file.path, original, next: result.text });
          await replace(stage, file.path, result.text);
          for (const block of result.changedBlocks) changed.add(block);
        }
      }
      const conflicted = Object.keys(journal.conflicts).length > 0;
      const nextState = applyProgress(state, { scope_id: request.scopeId, change_id: request.changeId, phase: 'documented', target: request.target,
        outcome: conflicted ? 'conflict' : 'passed', reason: conflicted ? '正文存在人工修改冲突或缺少可靠生成基线，已保留原稿及建议' : undefined });
      const stateText = JSON.stringify(nextState, null, 2) + '\n';
      journal.files.push({ path: 'maintenance.json', original: await optional(join(root, 'maintenance.json')), next: stateText });
      await replace(stage, 'maintenance.json', stateText);
      const validated = await validatePackage(stage);
      if (!validated.valid) throw new Error(`暂存资料校验失败：${JSON.stringify(validated.diagnostics)}`);
      const affected = new Set(changed);
      const strings = (value: unknown): string[] => typeof value === 'string' ? [value]
        : Array.isArray(value) ? value.flatMap(strings)
          : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const entity of validated.entities.values()) {
          if (entity.kind === 'publication' || affected.has(entity.id)) continue;
          if (strings(entity.value).some(id => affected.has(id))) { affected.add(entity.id); expanded = true; }
        }
      }
      const publications = new Map<string, unknown>();
      for (const entity of validated.entities.values()) {
        if (entity.kind !== 'publication' || !(entity.value.input_ids as string[]).some(id => affected.has(id))) continue;
        const data = publications.get(entity.file) ?? JSON.parse((await optional(await safe(root, entity.file)))!);
        const mark = (value: unknown) => {
          if (!value || typeof value !== 'object') return;
          const item = value as Record<string, unknown>;
          if (item.kind === 'publication' && item.id === entity.id) item.freshness = 'stale';
          for (const child of Object.values(item)) {
            if (Array.isArray(child)) child.forEach(mark);
          }
        };
        mark(data); publications.set(entity.file, data);
      }
      for (const [path, data] of publications) {
        journal.files.push({ path, original: await optional(await safe(root, path)), next: JSON.stringify(data, null, 2) + '\n' });
      }
      for (const file of request.files) {
        if (journal.conflicts[file.path]) continue;
        const path = baselinePath(file.path);
        journal.files.push({ path, original: await optional(await safe(root, path)), next: file.proposed });
      }
      for (const file of journal.files) if (await optional(await safe(root, file.path)) !== file.original) throw new Error('资料在准备期间发生变化，停止覆盖');
      await replace(root, journalPath, JSON.stringify(journal, null, 2));
      try {
        for (const file of journal.files) await replace(root, file.path, file.next);
        journal.status = 'committed';
        await replace(root, journalPath, JSON.stringify(journal, null, 2));
      } catch (error) {
        for (const file of [...journal.files].reverse()) {
          if (await optional(await safe(root, file.path)) === file.next) await replace(root, file.path, file.original);
        }
        journal.status = 'rolled_back';
        await replace(root, journalPath, JSON.stringify(journal, null, 2));
        throw error;
      }
      return { update_id: id, status: conflicted ? 'blocked' : 'completed', conflicts: journal.conflicts, changed_blocks: [...changed], revision: nextState.revision };
    } finally { await rm(stage, { recursive: true, force: true }); }
  });
}

export async function recoverUpdate(packageRoot: string, id: string) {
  if (!/^update_[0-9a-f-]{36}$/.test(id)) throw new Error('更新编号无效');
  const root = resolve(packageRoot);
  return withLock(root, async () => {
    const path = `provenance/updates/${id}.journal`;
    const journal: Journal = JSON.parse(await readFile(await safe(root, path), 'utf8'));
    if (journal.id !== id) throw new Error('恢复记录身份不匹配');
    if (journal.status !== 'prepared') return { status: journal.status };
    for (const file of journal.files) {
      const current = await optional(await safe(root, file.path));
      if (current !== file.original && current !== file.next) throw new Error('恢复目标已有其他修改，保留现场并报告冲突');
    }
    for (const file of [...journal.files].reverse()) await replace(root, file.path, file.original);
    journal.status = 'rolled_back';
    await replace(root, path, JSON.stringify(journal, null, 2));
    return { status: 'rolled_back' };
  }, true);
}
