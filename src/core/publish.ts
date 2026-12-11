import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { documentationDirectory } from './config.ts';
import { hashRunCandidate, readRun } from './runs.ts';
import { validatePackage } from '../schema/index.ts';
import { recordGeneratedBaselines } from './update.ts';
import { createMaintenance, sameSources } from './state.ts';

interface PublishJournal { schema_version: '1.0'; run_id: string; status: 'prepared' | 'committed' | 'rolled_back'; target: string; stage: string; backup: string; before_hash: string; after_hash: string }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function validId(id: string) { if (!/^run_[0-9a-f-]{36}$/.test(id)) throw new Error('发布任务编号无效'); }

async function safe(root: string, path: string) {
  const target = resolve(path);
  const nested = relative(root, target);
  if (!nested || nested === '..' || nested.startsWith('..' + sep) || isAbsolute(nested)) throw new Error('发布路径必须在项目内，不能替换项目根目录');
  let current = root;
  for (const part of nested.split(sep)) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('发布路径不能经过符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return target;
}
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
async function publicationPaths(project: string, id: string) {
  validId(id);
  if ((await lstat(resolve(project))).isSymbolicLink()) throw new Error('项目根目录不能是符号链接');
  const root = await realpath(project);
  const target = await safe(root, await documentationDirectory(root));
  const transaction = await safe(root, join(root, '.product-docs/publish-transactions', id));
  return { root, target, transaction, stage: join(transaction, 'stage'), backup: join(transaction, 'backup'), journal: join(transaction, 'journal.json'),
    lock: join(root, '.product-docs/publish.lock'), durableJournal: join(target, 'provenance/publish', id + '.json') };
}
async function fingerprint(directory: string): Promise<string | null> {
  if (!await exists(directory)) return null;
  const files: Array<[string, string]> = [];
  async function visit(current: string, prefix = '') {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = prefix + entry.name;
      if (file === 'provenance/publish') continue;
      if (entry.isSymbolicLink()) throw new Error('资料历史不能包含符号链接');
      if (entry.isDirectory()) await visit(join(current, entry.name), file + '/');
      else if (entry.isFile()) files.push([file, hash(await readFile(join(current, entry.name)))]);
      else throw new Error('资料历史包含非普通文件');
    }
  }
  await visit(directory);
  return hash(JSON.stringify(files));
}
async function atomic(root: string, path: string, value: unknown) {
  const file = await safe(root, path);
  await mkdir(dirname(file), { recursive: true });
  const temporary = await safe(root, file + '.tmp');
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  try { await rename(await safe(root, temporary), await safe(root, file)); }
  finally { await rm(temporary, { force: true }); }
}
async function checkedRename(root: string, from: string, to: string) {
  const source = await safe(root, from), destination = await safe(root, to);
  if (await exists(destination)) throw new Error('发布目录目标已存在，保留现场');
  await rename(source, destination);
}
async function locked<T>(paths: Awaited<ReturnType<typeof publicationPaths>>, operation: () => Promise<T>, recovering = false) {
  const lockPath = await safe(paths.root, paths.lock);
  await mkdir(dirname(lockPath), { recursive: true });
  const recoveryPath = await safe(paths.root, lockPath + '.recover');
  const recovery = recovering ? await open(recoveryPath, 'wx') : undefined;
  try {
    if (recovering && await exists(lockPath)) {
      const owner = JSON.parse(await readFile(lockPath, 'utf8'));
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('发布锁归属未知');
      try { process.kill(owner.pid, 0); throw new Error('发布进程仍在运行'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      await rm(lockPath);
    }
    const lock = await open(lockPath, 'wx');
    try { await lock.writeFile(JSON.stringify({ pid: process.pid })); return await operation(); }
    finally { await lock.close(); await rm(lockPath); }
  } finally { if (recovery) { await recovery.close(); await rm(recoveryPath); } }
}
async function saveJournal(paths: Awaited<ReturnType<typeof publicationPaths>>, journal: PublishJournal) {
  await atomic(paths.root, paths.journal, journal);
  if (await exists(paths.target)) await atomic(paths.root, paths.durableJournal, journal);
}
async function rollback(paths: Awaited<ReturnType<typeof publicationPaths>>, journal: PublishJournal) {
  const targetHash = await fingerprint(paths.target), backupHash = await fingerprint(paths.backup);
  if (backupHash !== null && backupHash !== journal.before_hash) throw new Error('发布备份已有其他修改，保留现场');
  if (targetHash !== null && targetHash !== journal.before_hash && targetHash !== journal.after_hash) throw new Error('发布目标已有其他修改，保留现场');
  if (targetHash === journal.after_hash && backupHash === journal.before_hash) {
    if (await exists(paths.stage)) throw new Error('发布暂存目录已存在，保留现场');
    await checkedRename(paths.root, paths.target, paths.stage);
    await checkedRename(paths.root, paths.backup, paths.target);
  } else if (targetHash === null && backupHash === journal.before_hash) await checkedRename(paths.root, paths.backup, paths.target);
  else if (targetHash !== journal.before_hash) throw new Error('缺少可恢复的旧资料目录');
  journal.status = 'rolled_back';
  await saveJournal(paths, journal);
}

/** 首次将已提交候选提升为现行资料；已有现行资料必须走局部更新事务。 */
export async function publishRun(project: string, id: string) {
  const paths = await publicationPaths(project, id);
  return locked(paths, async () => {
    const record = await readRun(paths.root, id);
    if (record.status !== 'completed' || !record.durable_result || !record.durable_result_sha256) throw new Error('任务尚未提交可靠的持久候选');
    if (resolve(record.task.known_package) !== paths.target) throw new Error('资料位置已变化，请先迁移历史再发布');
    const candidate = await safe(paths.root, record.durable_result);
    if (await hashRunCandidate(candidate) !== record.durable_result_sha256) throw new Error('已提交候选发生变化，请重新提交任务');
    const checked = await validatePackage(candidate);
    if (!checked.valid) throw new Error('候选资料校验失败');
    const manifest = [...checked.entities.values()].find(item => item.kind === 'project');
    const sources = manifest?.value.sources as Array<{ source_id: string; version: string }> | undefined;
    if (!sources || !sameSources(Object.fromEntries(sources.map(source => [source.source_id, source.version])), record.task.source_versions)) throw new Error('候选来源版本不匹配任务');
    await mkdir(paths.target, { recursive: true });
    const existing = await readdir(paths.target);
    if (existing.some(name => name !== 'provenance')) throw new Error('已有现行资料或人工内容，必须使用 update，首次发布不会覆盖');
    if (await exists(paths.transaction)) throw new Error('该任务已有发布事务，请先检查或恢复');
    await mkdir(paths.transaction, { recursive: true });
    const before_hash = (await fingerprint(paths.target))!;
    await cp(candidate, paths.stage, { recursive: true });
    // 最小合法候选可以没有维护记录；只建立接续范围，不从结构通过推断分析、正文或实测进度。
    if (!await exists(join(paths.stage, 'maintenance.json'))) {
      const scopes = [...checked.entities.values()].filter(entity => entity.kind === 'feature' || entity.kind === 'journey').map(entity => entity.id);
      await writeFile(join(paths.stage, 'maintenance.json'), JSON.stringify(createMaintenance(scopes), null, 2) + '\n', { flag: 'wx' });
    }
    // 保留全部已有维护历史，候选档案不携带来源外的原始数据。
    if (await exists(join(paths.target, 'provenance'))) await cp(join(paths.target, 'provenance'), join(paths.stage, 'provenance'), { recursive: true });
    const markdown: Array<{ path: string; text: string }> = [];
    async function collect(directory: string, prefix = '') {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = prefix + entry.name;
        if (file === 'provenance') continue;
        if (entry.isDirectory()) await collect(join(directory, entry.name), file + '/');
        else if (file.endsWith('.md')) markdown.push({ path: file, text: await readFile(join(directory, entry.name), 'utf8') });
      }
    }
    await collect(paths.stage);
    await recordGeneratedBaselines(paths.stage, markdown);
    const validated = await validatePackage(paths.stage);
    if (!validated.valid) throw new Error('发布暂存资料校验失败');
    const journal: PublishJournal = { schema_version: '1.0', run_id: id, status: 'prepared', target: paths.target, stage: paths.stage,
      backup: paths.backup, before_hash, after_hash: (await fingerprint(paths.stage))! };
    await saveJournal(paths, journal);
    // 暂存包也携带恢复记录，目录切换后仍能从资料包找到提交状态。
    await atomic(paths.root, join(paths.stage, 'provenance/publish', id + '.json'), journal);
    try {
      if (await fingerprint(paths.target) !== before_hash || await fingerprint(paths.stage) !== journal.after_hash) throw new Error('发布准备期间资料发生变化，停止替换');
      await checkedRename(paths.root, paths.target, paths.backup);
      await checkedRename(paths.root, paths.stage, paths.target);
      journal.status = 'committed';
      await saveJournal(paths, journal);
    } catch (error) {
      // 若用户又修改了目录，恢复会拒绝并保留全部备份及暂存现场。
      await rollback(paths, journal);
      throw error;
    }
    return { status: 'completed', run_id: id, output: paths.target, backup: paths.backup, journal: paths.durableJournal, message: '已首次发布资料并保留历史、正文基线及来源快照。后续修改使用 update。' };
  });
}

export async function recoverPublish(project: string, id: string) {
  const paths = await publicationPaths(project, id);
  return locked(paths, async () => {
    let raw: string;
    try { raw = await readFile(await safe(paths.root, paths.journal), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; raw = await readFile(await safe(paths.root, paths.durableJournal), 'utf8'); }
    const journal = JSON.parse(raw) as PublishJournal;
    if (journal.schema_version !== '1.0' || journal.run_id !== id || journal.target !== paths.target || journal.stage !== paths.stage || journal.backup !== paths.backup
      || !['prepared', 'committed', 'rolled_back'].includes(journal.status) || !/^[a-f0-9]{64}$/.test(journal.before_hash) || !/^[a-f0-9]{64}$/.test(journal.after_hash)) throw new Error('发布恢复记录与项目路径不匹配');
    if (journal.status === 'committed') {
      if (await fingerprint(paths.target) !== journal.after_hash) throw new Error('已发布资料发生变化，保留当前稿，不回放旧事务');
      return { status: 'committed', output: paths.target };
    }
    if (journal.status === 'rolled_back') return { status: 'rolled_back', output: paths.target };
    await rollback(paths, journal);
    return { status: 'rolled_back', output: paths.target };
  }, true);
}
