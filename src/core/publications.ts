import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { safePublicationPath } from '../adapters/renderers/common.ts';
import { validatePackage } from '../schema/index.ts';
import { assertMaintenance } from './state.ts';

export interface RendererPublication {
  renderer: string;
  format?: string;
  template_version?: string;
  documentation_version: string;
  input_ids: string[];
  input_files: string[];
  input_hashes: Record<string, string>;
  output_files?: string[];
  output_hashes?: Record<string, string>;
  [key: string]: unknown;
}
export interface RendererResult {
  status?: string;
  output: string;
  publication: RendererPublication;
  audience?: string[];
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const portable = (value: string) => value.split(sep).join('/');
function localPath(value: string) {
  return typeof value === 'string' && value.length > 0 && !isAbsolute(value) && !/^[A-Za-z]:|\\|(^|\/)\.\.?(\/|$)/.test(value);
}
async function safePackagePath(root: string, path: string) {
  if (!localPath(path)) throw new Error('资料引用必须使用安全的相对路径。');
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('资料登记路径不能经过符号链接。'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return current;
}
function formatOf(publication: RendererPublication) {
  const format = publication.format ?? (publication.renderer.startsWith('mkdocs') ? 'html' : undefined);
  if (!format || !['html', 'pdf', 'pptx', 'video'].includes(format)) throw new Error('未支持的成品格式。');
  return format;
}
async function listFiles(directory: string, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('成品资源不能包含符号链接。');
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(join(directory, entry.name), path));
    else if (entry.isFile()) files.push(path);
    else throw new Error('成品资源必须是普通文件。');
  }
  return files;
}
function publicFile(file: string, format: string) {
  if (file.split('/').some(part => ['provenance', 'runbooks', 'publications', '.product-docs'].includes(part))) return false;
  if (basename(file) === 'publication.json' || basename(file) === 'storyboard.json') return false;
  if (format === 'html') return /\.(html|css|js|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|webmanifest)$/i.test(file) || file === 'search/search_index.json' || file === 'THIRD-PARTY-NOTICES.txt' || file.startsWith('notices/') && file.endsWith('.txt');
  if (format === 'pdf') return /\.pdf$/i.test(file);
  if (format === 'pptx') return /\.pptx$/i.test(file);
  return /\.(mp4|webm|vtt|srt|wav|mp3)$/i.test(file);
}
async function outputFiles(result: RendererResult, project: string) {
  if (result.status && result.status !== 'completed') throw new Error('只能登记已完成的构建结果。');
  const directory = await safePublicationPath(project, result.output);
  if (!(await lstat(directory)).isDirectory()) throw new Error('成品输出必须是目录。');
  const format = formatOf(result.publication);
  const files = format === 'html' ? (await listFiles(directory)).filter(file => publicFile(file, format)) : result.publication.output_files;
  if (!files?.length) throw new Error('成品缺少可移交文件。');
  const output: Record<string, string> = {};
  for (const file of files) {
    if (!localPath(file)) throw new Error('成品文件路径越界。');
    const target = await safePublicationPath(project, join(directory, file));
    if (!(await lstat(target)).isFile()) throw new Error('成品资源不是普通文件。');
    const actual = hash(await readFile(target));
    if (result.publication.output_hashes?.[file] && result.publication.output_hashes[file] !== actual) throw new Error('成品内容与构建哈希不一致。');
    output[file] = actual;
  }
  return { directory, files, hashes: output, format };
}

async function maintenanceLock<T>(root: string, writerId: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = await safePackagePath(root, 'maintenance.json.lock');
  let lock;
  try { lock = await open(lockPath, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('共享维护写锁已被占用，请等待原任务完成或通过维护恢复入口核实中断状态');
    throw error;
  }
  try {
    // 与更新和批次写入共享同一路径及进程归属协议，不能另建成品专用锁。
    await lock.writeFile(JSON.stringify({ pid: process.pid, writer_id: writerId, acquired_at: new Date().toISOString(), operation: 'record_publication' }));
    return await operation();
  } finally { await lock.close(); await rm(lockPath); }
}

/** 将已构建成品的实际输入与项目相对输出登记为资料包内的持久实体。 */
export async function recordPublication(root: string, project: string, result: RendererResult, audience: string[]) {
  if ((await lstat(resolve(root))).isSymbolicLink()) throw new Error('资料根目录不能是符号链接。');
  const packageRoot = await realpath(root);
  const projectRoot = await realpath(project);
  const id = `publication_${randomUUID()}`;
  const selectedAudience = [...audience];
  const frozenResult = { ...result, publication: structuredClone(result.publication) };
  return maintenanceLock(packageRoot, id, async () => {
    // 版本、维护修订和输入哈希的首次读取都在共享锁内，避免验后才加锁。
    const maintenancePath = await safePackagePath(packageRoot, 'maintenance.json');
    const maintenanceRaw = await readFile(maintenancePath, 'utf8');
    const maintenance: unknown = JSON.parse(maintenanceRaw);
    assertMaintenance(maintenance);
    const revision = maintenance.revision;
    const before = await validatePackage(packageRoot);
    if (!before.valid) throw new Error('资料包已存在问题，应先修复再登记成品。');
    const manifestPath = await safePackagePath(packageRoot, 'manifest.json');
    const catalogPath = await safePackagePath(packageRoot, 'catalog.json');
    const manifestRaw = await readFile(manifestPath, 'utf8'), catalogRaw = await readFile(catalogPath, 'utf8');
    const manifest = JSON.parse(manifestRaw), catalog = JSON.parse(catalogRaw);
    if (selectedAudience.length === 0 || new Set(selectedAudience).size !== selectedAudience.length || selectedAudience.some(role => !catalog.roles.some((item: any) => item.id === role))) throw new Error('成品受众应使用资料包中的角色编号。');
    const input = frozenResult.publication;
    if (Array.isArray(input.audience) && (input.audience.length !== selectedAudience.length || input.audience.some(role => !selectedAudience.includes(String(role)))))
      throw new Error('登记受众与实际构建受众不一致，请按同一范围重新构建');
    if (input.documentation_version !== manifest.documentation_version || !Array.isArray(input.input_ids) || !input.input_ids.length) throw new Error('构建资料版本或输入范围无效。');
    for (const item of input.input_ids) if (!before.entities.has(item) && !before.blocks.has(item)) throw new Error(`成品引用的输入不存在：${item}`);
    const inputHashes: Record<string, string> = {};
    if (!Array.isArray(input.input_files) || input.input_files.length === 0) throw new Error('成品缺少输入文件清单。');
    for (const file of input.input_files) {
      const path = await safePackagePath(packageRoot, file);
      const actual = hash(await readFile(path));
      if (input.input_hashes?.[file] !== actual) throw new Error(`成品输入已变化，请重新构建：${file}`);
      inputHashes[file] = actual;
    }
    const rendered = await outputFiles(frozenResult, projectRoot);
    const outputHashes: Record<string, string> = {};
    for (const file of rendered.files) outputHashes[portable(relative(projectRoot, join(rendered.directory, file)))] = rendered.hashes[file];
    const assertCurrent = async () => {
      const currentRaw = await readFile(await safePackagePath(packageRoot, 'maintenance.json'), 'utf8');
      const current: unknown = JSON.parse(currentRaw);
      assertMaintenance(current);
      if (current.revision !== revision || currentRaw !== maintenanceRaw) throw new Error('维护修订或进度在登记期间发生变化，停止登记');
      const currentManifest = await readFile(await safePackagePath(packageRoot, 'manifest.json'), 'utf8');
      if (currentManifest !== manifestRaw || JSON.parse(currentManifest).documentation_version !== input.documentation_version
        || await readFile(await safePackagePath(packageRoot, 'catalog.json'), 'utf8') !== catalogRaw) throw new Error('资料版本或受众目录在登记期间发生变化，停止登记');
      for (const [file, expected] of Object.entries(inputHashes)) {
        if (hash(await readFile(await safePackagePath(packageRoot, file))) !== expected) throw new Error(`成品输入已变化，请重新构建：${file}`);
      }
      for (const [file, expected] of Object.entries(rendered.hashes)) {
        if (hash(await readFile(await safePublicationPath(projectRoot, join(rendered.directory, file)))) !== expected) throw new Error(`成品输出在登记期间发生变化：${file}`);
      }
    };
    const publication = { schema_version: '1.0', kind: 'publication', id, audience: selectedAudience, language: manifest.language,
      input_ids: [...new Set(input.input_ids)], input_hashes: inputHashes, documentation_version: input.documentation_version,
      template_version: input.template_version ?? 'mkdocs-default-1.6.1', renderer_version: input.renderer,
      output_base: 'project', outputs: Object.keys(outputHashes), output_hashes: outputHashes, freshness: 'current' };
    const file = await safePackagePath(packageRoot, `publications/${id}.json`);
    const temporary = await safePackagePath(packageRoot, `publications/${id}.tmp`);
    const provenance = await safePackagePath(packageRoot, `provenance/publications/${id}.json`);
    const publicationText = JSON.stringify(publication, null, 2) + '\n';
    const details = { ...input }; delete details.output;
    const historyText = JSON.stringify({ ...details, output_root: portable(relative(projectRoot, rendered.directory)), actual_output_hashes: outputHashes }, null, 2) + '\n';
    let wroteCurrent = false, wroteHistory = false;
    try {
      await assertCurrent();
      await mkdir(dirname(file), { recursive: true });
      await mkdir(dirname(provenance), { recursive: true });
      await writeFile(provenance, historyText, { flag: 'wx' });
      wroteHistory = true;
      await writeFile(temporary, publicationText, { flag: 'wx' });
      await assertCurrent();
      // 提交前再做完整 CAS，随机新实体也不能替换已有同名文件。
      try { await lstat(file); throw new Error('成品编号目标已存在，停止覆盖'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await rename(await safePackagePath(packageRoot, `publications/${id}.tmp`), await safePackagePath(packageRoot, `publications/${id}.json`));
      wroteCurrent = true;
      const after = await validatePackage(packageRoot);
      if (!after.valid) throw new Error(`成品登记后资料校验失败：${JSON.stringify(after.diagnostics)}`);
      await assertCurrent();
      if (await readFile(file, 'utf8') !== publicationText) throw new Error('新成品登记内容已被其他写入修改');
    } catch (error) {
      // 仅撤销仍与本次写入一致的新记录，人工接管的内容保留现场。
      if (wroteCurrent && await readFile(file, 'utf8').catch(() => null) === publicationText) await rm(file);
      if (wroteHistory && await readFile(provenance, 'utf8').catch(() => null) === historyText) await rm(provenance);
      throw error;
    } finally { await rm(temporary, { force: true }); }
    return { status: 'completed', id, file, publication, output: rendered.directory };
  });
}

function projectForOutput(output: string) {
  let current = resolve(output);
  while (dirname(current) !== current) {
    if (basename(current) === 'product-docs' && basename(dirname(current)) === 'build') return dirname(dirname(current));
    current = dirname(current);
  }
  throw new Error('来源成品不在项目 build/product-docs 中。');
}

/** 打包调用方已选择的成品，不读取源码、执行资料或内部构建清单。 */
export async function packOffline(sourceResults: RendererResult[], target: string) {
  if (!sourceResults.length) throw new Error('离线包至少选择一个成品。');
  const project = await realpath(projectForOutput(sourceResults[0].output));
  const destination = await safePublicationPath(project, target);
  try { await lstat(destination); throw new Error('离线包目标已存在，请选择新目录。'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const staging = await safePublicationPath(project, `${destination}.${randomUUID()}.tmp`);
  const manifest: { schema_version: string; scope: string; publications: any[] } = {
    schema_version: '1.0', scope: '仅包含调用方已选择的成品；未执行自动角色权限裁剪', publications: [],
  };
  await mkdir(staging, { recursive: true });
  try {
    for (const [index, result] of sourceResults.entries()) {
      if (await realpath(projectForOutput(result.output)) !== project) throw new Error('单个离线包只接受同一项目的成品。');
      const rendered = await outputFiles(result, project);
      if (destination === rendered.directory || destination.startsWith(rendered.directory + sep)) throw new Error('离线包不能写入源成品目录。');
      const folder = `${index + 1}-${rendered.format}`;
      const resources = rendered.files.filter(file => publicFile(file, rendered.format));
      if (!resources.length) throw new Error('所选成品没有正式交付资源。');
      for (const file of resources) {
        const targetFile = join(staging, folder, file);
        await mkdir(dirname(targetFile), { recursive: true });
        await cp(join(rendered.directory, file), targetFile);
        if (hash(await readFile(targetFile)) !== rendered.hashes[file]) throw new Error('离线资源复制校验失败。');
      }
      manifest.publications.push({ format: rendered.format, renderer: result.publication.renderer,
        documentation_version: result.publication.documentation_version, audience: result.audience ?? (Array.isArray(result.publication.audience) ? result.publication.audience : []),
        files: resources.map(file => ({ file: `${folder}/${file}`, sha256: rendered.hashes[file] })) });
    }
    await writeFile(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(join(staging, 'README.md'), '# 离线资料包\n\n按 manifest.json 中的目录打开网页、PDF、课件或视频。该包只包含已选择的成品，不代表额外完成了角色权限裁剪。\n');
    await safePublicationPath(project, destination);
    await rename(staging, destination);
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
  return { status: 'completed', output: destination, manifest };
}
