import { mkdir, readFile, writeFile, cp, readdir, realpath, lstat } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute, sep } from 'node:path';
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
export async function buildSite(project: string, packageDirectory: string, format: 'html' | 'pdf' = 'html') {
  if (format !== 'html') throw new Error('当前渲染器仅实现 HTML');
  const checked = await validatePackage(packageDirectory);
  if (!checked.valid) throw new Error(`资料校验未通过 ${JSON.stringify(checked.diagnostics)}`);
  const root = await realpath(packageDirectory);
  const buildRoot = await outputPath(project, '.product-docs/site');
  // 每次构建使用独立目录，避免上次已移除的正文继续被发布。
  const work = join(buildRoot, String(Date.now()) + '-' + Math.random().toString(36).slice(2));
  const docs = join(work, 'docs');
  await mkdir(docs, { recursive: true });
  const files: string[] = [];
  const publicAssets = new Set([...checked.entities.values()].filter(item => item.kind === 'asset').map(item => item.value.file));
  const publicTexts = new Set(['README.md', 'glossary.md']);
  function collectReferences(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if ('file' in value && 'block_id' in value && typeof value.file === 'string') publicTexts.add(value.file);
    for (const child of Object.values(value)) collectReferences(child);
  }
  for (const entity of checked.entities.values()) if (['feature', 'journey', 'step'].includes(entity.kind)) collectReferences(entity.value);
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
        await cp(source, destination);
        files.push(path);
      }
    }
  }
  await copyPublic(root);
  if (!files.some(file => file.endsWith('.md'))) throw new Error('没有可发布正文');
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  const config = { site_name: manifest.name, docs_dir: docs, site_dir: join(work, 'html'), use_directory_urls: false, theme: { name: 'mkdocs' }, nav: files.filter(path => path.endsWith('.md')).map(path => ({ [path]: path })) };
  const configFile = join(work, 'mkdocs.yml');
  await writeFile(configFile, JSON.stringify(config));
  const python = resolve(project, '.product-docs', 'tools', 'site', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  execute(python, ['-m', 'mkdocs', 'build', '--strict', '--config-file', configFile]);
  const output = await outputPath(project, 'build/product-docs/html/' + work.split(sep).at(-1)!);
  await mkdir(resolve(output, '..'), { recursive: true });
  await cp(join(work, 'html'), output, { recursive: true });
  const hashes: Record<string, string> = {};
  for (const file of files) hashes[file] = createHash('sha256').update(await readFile(join(docs, file))).digest('hex');
  const consumed = [...checked.entities.values()].filter(item => ['feature', 'journey', 'step'].includes(item.kind) || item.kind === 'asset' && files.includes(String(item.value.file)));
  const publication = { schema_version: '1.0', renderer: 'mkdocs-1.6.1', documentation_version: manifest.documentation_version, input_files: files, input_hashes: hashes, input_ids: [...consumed.map(item => item.id), ...[...checked.blocks.values()].filter(item => files.includes(item.file)).map(item => item.id)], output };
  await writeFile(join(output, 'publication.json'), JSON.stringify(publication, null, 2));
  return { status: 'completed', output, publication, message: '网页构建完成。内容核验状态以资料包记录为准。' };
}
