import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { exclusionReason, type LocalSnapshot, type SnapshotFile } from './local.ts';

const execute = promisify(execFile);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const reference = (value: string) => {
  if (!value || value.startsWith('-') || /[\x00-\x20\x7f]/.test(value) || value.length > 1024) throw new Error('Git 版本引用无效');
  return value;
};
async function git(root: string, args: string[]) {
  return (await execute('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120000 })).stdout.trim();
}
async function commit(root: string, ref: string) {
  return git(root, ['rev-parse', '--verify', '--end-of-options', reference(ref) + '^{commit}']);
}
export type GitRangeRequest = { commit: string } | { from: string; to: string } | { releaseFrom: string; releaseTo: string };
export interface GitRange { from: string | null; to: string; strategy: 'first_parent' | 'explicit_range' | 'release_range' | 'pull_request'; pr?: { url: string; base: string; head: string; merge_base: string } }

export async function resolveGitRange(root: string, request: GitRangeRequest): Promise<GitRange> {
  if ('commit' in request) {
    const target = await commit(root, request.commit);
    const parents = (await git(root, ['rev-list', '--parents', '-n', '1', target])).split(' ');
    return { from: parents[1] || null, to: target, strategy: 'first_parent' };
  }
  const release = 'releaseFrom' in request;
  const from = await commit(root, release ? request.releaseFrom : request.from);
  const to = await commit(root, release ? request.releaseTo : request.to);
  return { from, to, strategy: release ? 'release_range' : 'explicit_range' };
}

/** 从固定 Git 对象读取源码，不运行工作区脚本、过滤器或检出 Hook。 */
export async function readGitSnapshot(repository: string, revision: string | null, sourceId = `source_${randomUUID()}`): Promise<LocalSnapshot> {
  const root = await realpath(repository);
  const fixed = revision === null ? null : await commit(root, revision);
  const files: SnapshotFile[] = [];
  const excluded: LocalSnapshot['excluded'] = [];
  if (fixed) {
    const tree = await execute('git', ['-C', root, 'ls-tree', '-r', '-z', '--full-tree', fixed], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    for (const entry of tree.stdout.split('\0').filter(Boolean)) {
      const tab = entry.indexOf('\t');
      const path = entry.slice(tab + 1);
      const [mode, type, object] = entry.slice(0, tab).split(' ');
      const reason = exclusionReason(path);
      if (reason || type !== 'blob' || mode === '120000') { excluded.push({ path, reason: reason || '符号链接和子模块不进入固定源码快照' }); continue; }
      const size = Number(await git(root, ['cat-file', '-s', object]));
      if (size > 1024 * 1024) { excluded.push({ path, reason: '文件超过首版 1 MiB 读取预算' }); continue; }
      const blob = await execute('git', ['-C', root, 'cat-file', 'blob', object], { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024 });
      if (blob.stdout.includes(0)) { excluded.push({ path, reason: '二进制文件暂不进入分析任务' }); continue; }
      files.push({ path, hash: hash(blob.stdout), size: blob.stdout.length, content: blob.stdout.toString('utf8') });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { source_id: sourceId, root, kind: 'git', capture_mode: 'git_object', commit: fixed, snapshot_id: `snapshot_${hash(JSON.stringify(files.map(({ path, hash }) => ({ path, hash }))))}`, rules_version: '1', files, excluded };
}
export async function compareGitRange(repository: string, range: GitRange, sourceId = `source_${randomUUID()}`) {
  const before = await readGitSnapshot(repository, range.from, sourceId);
  const after = await readGitSnapshot(repository, range.to, sourceId);
  return { range, before, after };
}

function remoteUrl(value: string) {
  if (/^git@[A-Za-z0-9.-]+:[A-Za-z0-9_./-]+$/.test(value)) return value;
  if (/^https:\/\//.test(value)) {
    const parsed = new URL(value);
    if (parsed.username || parsed.password || parsed.hash || parsed.search) throw new Error('远程地址不能内嵌凭据、片段或查询参数');
    return parsed.toString();
  }
  if (isAbsolute(value)) return resolve(value);
  throw new Error('远程来源仅接受 HTTPS、git@host SSH 地址或明确的本地绝对仓库路径');
}
export async function checkoutRemote(url: string, ref: string, parentDirectory: string) {
  const remote = remoteUrl(url);
  reference(ref);
  await mkdir(parentDirectory, { recursive: true });
  const parent = await realpath(parentDirectory);
  const directory = await mkdtemp(join(parent, 'remote-'));
  try {
    await execute('git', ['clone', '--no-checkout', '--', remote, directory], { timeout: 120000, maxBuffer: 1024 * 1024 });
    const fixed = await commit(directory, ref);
    return { directory, commit: fixed, snapshot: await readGitSnapshot(directory, fixed) };
  } catch (error) {
    const target = await realpath(directory);
    const nested = relative(parent, target);
    if (nested && nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested) && !(await lstat(directory)).isSymbolicLink()) await rm(target, { recursive: true, force: true });
    throw error;
  }
}

export function githubRepositoryIdentity(remote: string): string | null {
  let path: string;
  const scp = remote.match(/^git@github\.com:([^?#]+)$/i);
  if (scp) path = scp[1];
  else {
    try {
      const url = new URL(remote);
      if (url.hostname.toLowerCase() !== 'github.com' || !['https:', 'http:', 'ssh:'].includes(url.protocol) || url.search || url.hash) return null;
      path = url.pathname.replace(/^\//, '');
    } catch { return null; }
  }
  const match = path.replace(/\/$/, '').replace(/\.git$/i, '').match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}
export async function assertPullRequestRepository(repository: string, identity: string) {
  let names: string[];
  try { names = (await git(repository, ['remote'])).split(/\r?\n/).filter(Boolean); }
  catch { throw new Error('无法核对本地 Git 仓库的 GitHub 来源'); }
  for (const name of names) {
    if (name.startsWith('-')) continue;
    let remote: string;
    try { remote = await git(repository, ['remote', 'get-url', '--', name]); }
    catch { continue; }
    if (githubRepositoryIdentity(remote) === identity.toLowerCase()) return;
  }
  throw new Error('PR 所属 GitHub 仓库与本地明确远程不匹配，请核对 --repo 的来源归属');
}
export async function resolvePullRequest(url: string, repository: string): Promise<GitRange> {
  const parsed = url.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/);
  if (!parsed) throw new Error('当前仅支持明确的 GitHub PR 地址');
  await assertPullRequestRepository(repository, `${parsed[1]}/${parsed[2]}`);
  const result = await execute('gh', ['pr', 'view', url, '--json', 'url,number,baseRefOid,headRefOid'], { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
  const pr = JSON.parse(result.stdout);
  if (![pr.baseRefOid, pr.headRefOid].every(value => typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value)) || pr.number !== Number(parsed[3])) throw new Error('PR 元数据缺少有效的固定版本');
  const remote = `https://github.com/${parsed[1]}/${parsed[2]}.git`;
  await git(repository, ['fetch', '--no-tags', '--', remote, pr.baseRefOid, pr.headRefOid]);
  const base = await commit(repository, pr.baseRefOid), head = await commit(repository, pr.headRefOid);
  const mergeBase = await git(repository, ['merge-base', base, head]);
  return { from: mergeBase, to: head, strategy: 'pull_request', pr: { url: pr.url, base, head, merge_base: mergeBase } };
}
