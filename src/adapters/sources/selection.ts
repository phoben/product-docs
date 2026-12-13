import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface SnapshotScanRules {
  version: '2' | '3';
  excluded_directories: string[];
  included_directories?: string[];
}
export interface SourceScanOptions {
  excludeDirectories?: string[];
  includeDirectories?: string[];
  scanRules?: SnapshotScanRules;
}
export interface ByteRange { start: number; end: number }
export interface TextSegment extends ByteRange { content?: string; content_ref?: string }
export interface SnapshotFile {
  path: string;
  hash: string;
  size: number;
  content?: string;
  content_ref?: string;
  segments?: TextSegment[];
  uncovered?: ByteRange[];
}
export interface Exclusion { path: string; reason: string }
export interface StagedChange { path: string; file?: SnapshotFile }
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const within = (path: string, directory: string) => path === directory || path.startsWith(directory + '/');
export function explicitlyIncluded(path: string, directories: string[] = [], directory = false) {
  return directories.some(included => within(path, included) || directory && within(included, path));
}

export function normalizedDirectories(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(path => typeof path !== 'string' || !path || isAbsolute(path)
    || /[:\\\x00-\x1f]|(^|\/)\.{1,2}(\/|$)/.test(path) || path.split('/').includes(''))) {
    throw new Error('来源目录范围必须是来源内的相对路径，使用 / 分隔');
  }
  return [...new Set<string>(value)].sort();
}

export function sourceScanRules(root: string, options: SourceScanOptions): SnapshotScanRules {
  if (options.scanRules) {
    const { version, excluded_directories, included_directories } = options.scanRules;
    if (version !== '2' && version !== '3') throw new Error('快照扫描规则版本不受支持');
    return { version, excluded_directories: normalizedDirectories(excluded_directories),
      ...(version === '3' ? { included_directories: normalizedDirectories(included_directories ?? []) } : {}) };
  }
  const excluded = [];
  for (const output of options.excludeDirectories ?? []) {
    const absolute = resolve(output);
    const sourceInsideOutput = relative(absolute, root);
    if (!sourceInsideOutput || sourceInsideOutput !== '..' && !sourceInsideOutput.startsWith('..' + sep) && !isAbsolute(sourceInsideOutput)) throw new Error('代码来源不能位于受管资料输出目录内部');
    const path = relative(root, absolute);
    if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) continue;
    excluded.push(path.split(sep).join('/'));
  }
  return { version: '3', excluded_directories: normalizedDirectories(excluded), included_directories: normalizedDirectories(options.includeDirectories ?? []) };
}

/** 纳入目录只能覆盖 out 的默认策略，凭据和受管输出始终排除。 */
export function exclusionReason(path: string, excludedDirectories: string[] = ['docs/product'], includedDirectories?: string[], directory = false): string | undefined {
  const parts = path.split('/');
  if (parts.some(part => ['.git', '.product-docs', 'node_modules', 'dist', 'build', 'coverage', '.venv', 'venv', '__pycache__', '.next', '.ssh', '.aws', '.azure'].includes(includedDirectories ? part.toLowerCase() : part))) return '版本元数据、工具状态、依赖或构建目录';
  const managed = excludedDirectories.find(directory => within(path, directory));
  if (managed) return `项目指定的产品资料输出目录：${managed}`;
  if ((includedDirectories ? parts : parts.slice(-1)).some(part => /^(\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|credentials(?:\..*)?|secrets?(?:\..*)?)$/i.test(part)
    || /\.(pem|key|pfx|p12|log)$/i.test(part))) return '常见凭据或日志文件';
  if (includedDirectories && !directory && /\.(avif|bmp|gif|ico|jpe?g|png|tiff?|webp|pdf|zip|gz|7z|rar|exe|dll|so|woff2?|mp[34]|mov|webm|wav|docx|xlsx|pptx)$/i.test(path)) return '无关二进制文件';
  if (includedDirectories && (directory ? parts : parts.slice(0, -1)).some(part => part.toLowerCase() === 'out')
    && !explicitlyIncluded(path, includedDirectories, directory)) return '默认排除生成的 out 目录，业务目录可显式纳入';
}

export const fileManifest = (files: SnapshotFile[]) => files.map(({ path, hash }) => ({ path, hash }));
export const stagedManifest = (staged: StagedChange[]) => staged.map(({ path, file }) => ({ path, hash: file?.hash ?? null }));
export function distinctStagedManifest(files: SnapshotFile[], staged: StagedChange[] = []) {
  const worktree = new Map(files.map(file => [file.path, file.hash]));
  return stagedManifest(staged).filter(({ path, hash }) => (worktree.get(path) ?? null) !== hash);
}
export function changedManifestPaths(before: Array<{ path: string; hash: string | null }>, after: Array<{ path: string; hash: string | null }>) {
  const previous = new Map(before.map(file => [file.path, file.hash]));
  const current = new Map(after.map(file => [file.path, file.hash]));
  return [...new Set([...previous.keys(), ...current.keys()])].filter(path => previous.get(path) !== current.get(path)).sort();
}

export function snapshotId(rules: SnapshotScanRules, files: SnapshotFile[], unavailable: Exclusion[] = [], staged: StagedChange[] = []) {
  const distinct = distinctStagedManifest(files, staged);
  return `snapshot_${digest(JSON.stringify({ scan_rules: rules, files: fileManifest(files),
    ...(unavailable.length ? { unavailable: unavailable.map(item => item.path) } : {}),
    ...(distinct.length ? { staged: distinct } : {}) }))}`;
}
