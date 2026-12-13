import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { promisify } from 'node:util';
import { canonicalProjectPath } from '../../core/paths.ts';
import type { Diagnostic, Maker, ReaderFile, Work } from './types.ts';

const execute = promisify(execFile);
// Windows 自带的归档器支持含中文的绝对路径，避免 PATH 中其他同名程序误解码。
const nativeTar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : undefined;
const tar = nativeTar && existsSync(nativeTar) ? nativeTar : 'tar';
export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const portablePath = (path: unknown): path is string => typeof path === 'string' && path.length <= 240 &&
  path.split('/').every(part => !!part && !part.startsWith('.') && !/[. ]$|[\\:\x00-\x1f<>?"*|]/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));

export async function readRegular(root: string, file: string) {
  const path = await canonicalProjectPath(root, file);
  const info = await lstat(path);
  if (!info.isFile() || info.size > 20 * 1024 * 1024) throw new Error('需要不超过 20 MiB 的普通文件');
  const bytes = await readFile(path);
  if (bytes.length > 20 * 1024 * 1024) throw new Error('文件超过 20 MiB');
  return bytes;
}

export function imageExtension(file: string, bytes: Buffer) {
  const extension = file.split('.').at(-1)?.toLowerCase().replace(/^jpeg$/, 'jpg');
  if (extension === 'png' && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return extension;
  if (extension === 'jpg' && bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return extension;
  if (extension === 'webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return extension;
}

const ownerMarker = /(?:product-docs|pdocs|ontowick)\s*:\s*(?:owner|begin|end)|(?:data-)?(?:generator|owner)\s*[:=]\s*["']?(?:ontowick|product-docs|pdocs)|\bname\s*=\s*["'](?:generator|owner)["'][^>]*\bcontent\s*=\s*["'](?:ontowick|product-docs|pdocs)/i;
const internalMarker = /\.product-docs(?:[\\/]|\b)|(?:selection-grants|publication|maintenance|storyboard|receipt|internal-manifest)\.json\b|\b(?:artifact|claim|evidence)_[a-f0-9]{8}-/i;
const privateFile = /(?:^|\/)(?:publication|maintenance|storyboard|receipt|selection-grants|internal(?:-manifest)?)\.(?:json|txt|html)$/i;
const textFile = /\.(?:html?|md|txt|css|js|json|svg|xml|csv|vtt|srt)$/i;

export async function checkReader(maker: Maker, work: Work, restricted: string[]) {
  const paths = new Set(work.files.map(file => file.path));
  const diagnostics: Diagnostic[] = [];
  if (!paths.has(work.entry)) diagnostics.push({ code: 'ENTRY_MISSING', file: work.entry });
  if (paths.size !== work.files.length || new Set([...paths].map(path => path.toLowerCase())).size !== paths.size) {
    diagnostics.push({ code: 'DUPLICATE_READER_FILE', file: work.entry });
  }
  for (const file of work.files) {
    const report = (code: string, line?: number, reference?: string) =>
      diagnostics.push({ code, file: file.path, ...(line === undefined ? {} : { line }), ...(reference === undefined ? {} : { reference }) });
    if (!portablePath(file.path) || !/^[a-z0-9][a-z0-9_./-]*$/i.test(file.path) || !maker.allow(file.path)) report('FILE_NOT_ALLOWED');
    if (privateFile.test(file.path)) report('INTERNAL_MANIFEST');
    if (/\.(?:png|jpe?g|webp)$/i.test(file.path) && !imageExtension(file.path, file.bytes)) report('INVALID_IMAGE');
    // 扫描字节也能发现图像元数据中的明文标记。复杂格式的结构检查由制作器提供。
    const lines = file.bytes.toString('utf8').split(/\r?\n/);
    for (const [index, raw] of lines.entries()) {
      const line = raw.replace(/&(?:amp|lt|gt|quot|#39);/g, entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" })[entity]!);
      if (ownerMarker.test(line)) report('OWNER_MARKER', index + 1);
      if (internalMarker.test(line)) report('INTERNAL_MANIFEST', index + 1);
      if (restricted.some(term => line.normalize('NFKC').toLowerCase().includes(term))) report('RESTRICTED_TERM', index + 1);
      if (!textFile.test(file.path) || /\.md$/i.test(file.path) && maker.inspect) continue;
      const links = raw.matchAll(/(<img\b[^>]*?\bsrc|\bhref|\bsrc)\s*=\s*["']([^"']+)["']/gi);
      for (const [, attribute, reference] of links) {
        const [target, fragment] = reference.split('#', 2);
        const linked = target && portablePath(target) ? posix.normalize(posix.join(posix.dirname(file.path), target)) : target ? '' : file.path;
        const linkedFile = work.files.find(candidate => candidate.path === linked);
        if (!linkedFile) report(attribute.toLowerCase().startsWith('<img') ? 'IMAGE_MISSING' : 'REFERENCE_INVALID', index + 1, reference);
        else if (fragment && ![...linkedFile.bytes.toString('utf8').matchAll(/\bid=["']([^"']+)["']/g)].some(match => match[1] === fragment)) {
          report('REFERENCE_INVALID', index + 1, reference);
        }
      }
    }
    if (maker.inspect) diagnostics.push(...await maker.inspect(file, paths, restricted));
  }
  return diagnostics;
}

export async function writeReader(root: string, files: ReaderFile[]) {
  for (const file of files) {
    const target = await canonicalProjectPath(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.bytes, { flag: 'wx' });
  }
}

export async function readExpanded(root: string, prefix = ''): Promise<ReaderFile[]> {
  const files: ReaderFile[] = [];
  for (const item of await readdir(root, { withFileTypes: true })) {
    const path = prefix + item.name;
    if (item.isDirectory()) files.push(...await readExpanded(join(root, item.name), path + '/'));
    else files.push({ path, bytes: await readRegular(root, item.name) });
  }
  return files;
}

export async function packReader(stage: string, files: ReaderFile[]) {
  const copy = join(stage, 'copy');
  const reader = join(stage, 'reader');
  // 通过进程工作目录传入 Unicode 路径，归档器参数只用 ASCII 相对名。
  const archive = 'reader.tar.gz';
  await mkdir(copy);
  await mkdir(reader);
  await writeReader(copy, files);
  await execute(tar, ['-czf', '../' + archive, '--', ...files.map(file => file.path)], { cwd: copy, timeout: 60_000 });
  const { stdout } = await execute(tar, ['-tzf', archive], { cwd: stage, timeout: 60_000 });
  if (JSON.stringify(stdout.trim().split(/\r?\n/).sort()) !== JSON.stringify(files.map(file => file.path).sort())) {
    throw new Error('读者归档与白名单不一致');
  }
  await execute(tar, ['-xzf', '../' + archive], { cwd: reader, timeout: 60_000 });
  return { copy, files: await readExpanded(reader), archiveHash: sha(await readRegular(stage, archive)) };
}
