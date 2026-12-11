import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

const execute = promisify(execFile);
export interface SnapshotFile { path: string; hash: string; size: number; content: string }
export interface Exclusion { path: string; reason: string }
export interface LocalSnapshot {
  source_id: string;
  root: string;
  kind: 'git' | 'directory';
  commit: string | null;
  snapshot_id: string;
  rules_version: '1';
  files: SnapshotFile[];
  excluded: Exclusion[];
}
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** 返回可解释的排除原因。业务配置不会被整类排除。 */
export function exclusionReason(path: string): string | undefined {
  const parts = path.split('/');
  if (parts.some(part => ['.git', '.product-docs', 'node_modules', 'dist', 'build', 'coverage', '.venv', 'venv', '__pycache__', '.next', '.ssh', '.aws', '.azure'].includes(part))) return '版本元数据、工具状态、依赖或构建目录';
  if (path === 'docs/product' || path.startsWith('docs/product/')) return '默认产品资料输出目录';
  const file = parts.at(-1)!;
  if (/^(\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|credentials(?:\..*)?|secrets?(?:\..*)?)$/i.test(file)
    || /\.(pem|key|pfx|p12|log)$/i.test(file)) return '常见凭据或日志文件';
  return;
}

export async function captureLocalSource(directory: string, sourceId?: string): Promise<LocalSnapshot> {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error('代码来源必须是目录');
  const scan = async () => {
    const files: SnapshotFile[] = [];
    const excluded: Exclusion[] = [];
    async function visit(path: string) {
      for (const item of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const absolute = join(path, item.name);
        const relativePath = relative(root, absolute).replaceAll('\\', '/');
        const reason = exclusionReason(relativePath);
        if (reason) { excluded.push({ path: relativePath, reason }); continue; }
        const info = await lstat(absolute);
        if (info.isSymbolicLink()) { excluded.push({ path: relativePath, reason: '符号链接不进入本地快照' }); continue; }
        if (info.isDirectory()) { await visit(absolute); continue; }
        if (!info.isFile()) { excluded.push({ path: relativePath, reason: '不是普通文件' }); continue; }
        if (info.size > 1024 * 1024) { excluded.push({ path: relativePath, reason: '文件超过首版 1 MiB 读取预算' }); continue; }
        const bytes = await readFile(absolute);
        if (bytes.includes(0)) { excluded.push({ path: relativePath, reason: '二进制文件暂不进入分析任务' }); continue; }
        files.push({ path: relativePath, hash: digest(bytes), size: bytes.length, content: bytes.toString('utf8') });
      }
    }
    await visit(root);
    return { files, excluded };
  };
  const first = await scan();
  let commit: string | null = null;
  try {
    const gitRoot = await realpath((await execute('git', ['-C', root, 'rev-parse', '--show-toplevel'])).stdout.trim());
    if (gitRoot === root) commit = (await execute('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  } catch { /* 普通目录与未提交仓库仍可按内容固定。 */ }
  const second = await scan();
  const fingerprint = (files: SnapshotFile[]) => digest(JSON.stringify(files.map(({ path, hash }) => ({ path, hash }))));
  if (fingerprint(first.files) !== fingerprint(second.files)) throw new Error('扫描期间代码发生变化，请固定工作区后重试');
  const snapshot_id = `snapshot_${fingerprint(second.files)}`;
  return { source_id: sourceId || `source_${randomUUID()}`, root, kind: commit ? 'git' : 'directory', commit, snapshot_id, rules_version: '1', ...second };
}
