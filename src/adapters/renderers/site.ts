import { mkdir, readFile, writeFile, cp, readdir, realpath, lstat } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute, sep, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validatePackage } from '../../schema/index.ts';

function execute(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 180000 });
  if (result.error || result.status !== 0) throw new Error(`${command} 执行失败 ${result.error?.message ?? result.stderr}`);
  return result.stdout.trim();
}
async function exists(path: string) {
  try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
async function outputPath(project: string, path: string) {
  const base = await realpath(project);
  const parts = relative(base, resolve(base, path)).split(sep);
  if (parts.includes('..') || isAbsolute(path)) throw new Error('输出位置超出项目');
  let current = base;
  for (const part of parts) {
    current = join(current, part);
    if (await exists(current) && (await lstat(current)).isSymbolicLink()) throw new Error('输出路径不能经过符号链接');
  }
  return current;
}
export async function prepareSite(project: string) {
  const environment = await outputPath(project, '.product-docs/tools/site');
  const python = join(environment, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  await mkdir(resolve(project, '.product-docs', 'tools'), { recursive: true });
  if (!await exists(python)) execute('uv', ['venv', '--python', 'python', environment]);
  // 固定构建工具版本，首次准备时解析并保存传递依赖。
  const lock = resolve(project, '.product-docs', 'tools', 'site-requirements.txt');
  const input = resolve(project, '.product-docs', 'tools', 'site-requirements.in');
  if (!await exists(lock)) {
    await cp(fileURLToPath(new URL('../../../third-party/locks/site.txt', import.meta.url)), lock);
  }
  execute('uv', ['pip', 'sync', '--python', python, '--require-hashes', lock]);
  return { python, version: execute(python, ['-m', 'mkdocs', '--version']), lock };
}
export interface AudienceOptions { audience?: string[] }
export async function buildSite(project: string, packageDirectory: string, format: 'html' | 'pdf' = 'html', options: AudienceOptions = {}) {
  if (format !== 'html') throw new Error('当前渲染器仅实现 HTML');
  const checked = await validatePackage(packageDirectory);
  if (!checked.valid) throw new Error(`资料校验未通过 ${JSON.stringify(checked.diagnostics)}`);
  const root = await realpath(packageDirectory);
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8'));
  const scoped = options.audience !== undefined;
  const audience = options.audience ?? [];
  if (scoped && (audience.length === 0 || new Set(audience).size !== audience.length
    || audience.some(role => !catalog.roles.some((known: any) => known.id === role)))) throw new Error('网页受众必须使用资料包中不重复的角色编号。');
  const selectedIds = new Set<string>();
  const selectedBlocks = new Set<string>();
  const selectedAssets = new Set<string>();
  function selectedReferences(value: any) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.block_id === 'string' && typeof value.file === 'string') selectedBlocks.add(value.block_id);
    if (Array.isArray(value.asset_refs)) for (const id of value.asset_refs) selectedAssets.add(id);
    for (const child of Object.values(value)) selectedReferences(child);
  }
  if (scoped) {
    const features = [...checked.entities.values()].filter(entity => entity.kind === 'feature'
      && (entity.value.role_ids as string[]).some(role => audience.includes(role)));
    for (const feature of features) { selectedIds.add(feature.id); selectedReferences(feature.value); }
    for (const journey of checked.entities.values()) if (journey.kind === 'journey'
      && selectedIds.has(String(journey.value.feature_id)) && (journey.value.role_ids as string[]).some(role => audience.includes(role))) {
      selectedIds.add(journey.id); selectedReferences(journey.value);
      for (const step of journey.value.steps as any[]) selectedIds.add(step.id);
    }
    for (const id of selectedAssets) selectedIds.add(id);
    if (features.length === 0) throw new Error('没有适用该受众的功能，请先明确功能角色范围。');
  }
  const buildRoot = await outputPath(project, '.product-docs/site');
  // 每次构建使用独立目录，避免上次已移除的正文继续被发布。
  const work = join(buildRoot, String(Date.now()) + '-' + Math.random().toString(36).slice(2));
  const docs = join(work, 'docs');
  await mkdir(docs, { recursive: true });
  const files: string[] = [];
  const publicAssets = new Set([...checked.entities.values()].filter(item => item.kind === 'asset' && (!scoped || selectedAssets.has(item.id))).map(item => item.value.file));
  const publicTexts = new Set<string>(scoped ? [...selectedBlocks].map(id => checked.blocks.get(id)!.file) : ['README.md', 'glossary.md']);
  function collectReferences(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if ('file' in value && 'block_id' in value && typeof value.file === 'string') publicTexts.add(value.file);
    for (const child of Object.values(value)) collectReferences(child);
  }
  if (!scoped) for (const entity of checked.entities.values()) if (['feature', 'journey', 'step'].includes(entity.kind)) collectReferences(entity.value);
  function scopedMarkdown(path: string) {
    const selected = [...checked.blocks.values()].filter(block => block.file === path && selectedBlocks.has(block.id)).sort((left, right) => left.line - right.line);
    return selected.map(block => block.text).join('\n\n')
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (match, _label, target) => {
        const clean = String(target).trim().replace(/^<|>$/g, '').split(/\s+["']/)[0];
        const file = relative(root, resolve(root, path, '..', clean)).split(sep).join('/');
        return publicAssets.has(file) ? match : '';
      })
      .replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
      .replace(/<[^>]*>/g, '') + '\n';
  }
  async function copyPublic(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('发布输入不接受符号链接');
      const source = join(directory, entry.name);
      const path = relative(root, source).split(sep).join('/');
      if (entry.isDirectory()) {
        if (entry.name === 'provenance' || entry.name === 'runbooks' || entry.name === 'training' || entry.name === 'publications') continue;
        await copyPublic(source);
      } else if (publicTexts.has(path) || publicAssets.has(path)) {
        const destination = join(docs, path);
        await mkdir(resolve(destination, '..'), { recursive: true });
        if (scoped && path.endsWith('.md')) await writeFile(destination, scopedMarkdown(path));
        else await cp(source, destination);
        files.push(path);
      }
    }
  }
  await copyPublic(root);
  if (!files.some(file => file.endsWith('.md'))) throw new Error('没有可发布正文');
  if (scoped && !files.includes('README.md')) {
    await writeFile(join(docs, 'README.md'), `# ${manifest.name}\n\n` + files.filter(file => file.endsWith('.md')).map(file => `- [操作指南](${file})`).join('\n') + '\n');
    files.unshift('README.md');
  }
  const navigation: Record<string, string>[] = [];
  for (const path of files.filter(path => path.endsWith('.md'))) {
    const body = await readFile(join(docs, path), 'utf8');
    const title = body.match(/^#{1,6}\s+(.+)$/m)?.[1].trim() ?? basename(path, '.md');
    navigation.push({ [title]: path });
  }
  const config = { site_name: manifest.name, docs_dir: docs, site_dir: join(work, 'html'), use_directory_urls: false, theme: { name: 'mkdocs', locale: String(manifest.language).startsWith('zh') ? 'zh_CN' : 'en', highlightjs: false }, nav: navigation };
  const configFile = join(work, 'mkdocs.yml');
  await writeFile(configFile, JSON.stringify(config));
  const python = resolve(project, '.product-docs', 'tools', 'site', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  execute(python, ['-m', 'mkdocs', 'build', '--strict', '--config-file', configFile]);
  const output = await outputPath(project, 'build/product-docs/html/' + work.split(sep).at(-1)!);
  await mkdir(resolve(output, '..'), { recursive: true });
  await cp(join(work, 'html'), output, { recursive: true });
  await cp(fileURLToPath(new URL('../../../third-party/notices', import.meta.url)), join(output, 'notices'), { recursive: true });
  await cp(fileURLToPath(new URL('../../../third-party/NOTICE.md', import.meta.url)), join(output, 'THIRD-PARTY-NOTICES.txt'));
  const hashes: Record<string, string> = {};
  const inputFiles = scoped ? [...new Set(['manifest.json', 'catalog.json', ...[...selectedIds].map(id => checked.entities.get(id)!.file), ...publicTexts, ...[...publicAssets].map(String)])] : files;
  for (const file of inputFiles) hashes[file] = createHash('sha256').update(await readFile(join(root, file))).digest('hex');
  const consumed = [...checked.entities.values()].filter(item => scoped ? selectedIds.has(item.id) : ['feature', 'journey', 'step'].includes(item.kind) || item.kind === 'asset' && files.includes(String(item.value.file)));
  const publication = { schema_version: '1.0', renderer: 'mkdocs-1.6.1', documentation_version: manifest.documentation_version, audience: scoped ? audience : undefined,
    input_files: inputFiles, input_hashes: hashes, input_ids: [...consumed.map(item => item.id), ...(scoped ? [...selectedBlocks] : [...checked.blocks.values()].filter(item => files.includes(item.file)).map(item => item.id))], output };
  await writeFile(join(output, 'publication.json'), JSON.stringify(publication, null, 2));
  return { status: 'completed', output, publication, message: '网页构建完成。内容核验状态以资料包记录为准。' };
}
