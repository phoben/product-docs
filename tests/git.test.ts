import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { checkoutRemote, compareGitRange, resolveGitRange, resolvePullRequest, githubRepositoryIdentity, assertPullRequestRepository } from '../src/adapters/sources/git.ts';

async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-git-range-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.name', '样例作者');
  git('config', 'user.email', 'fixture@example.invalid');
  const commit = (message: string) => { git('add', '.'); git('commit', '-m', message); return git('rev-parse', 'HEAD'); };
  await writeFile(join(root, 'app.js'), '初始版本');
  const first = commit('准备初版');
  git('tag', 'v1');
  git('checkout', '-b', 'feature');
  await writeFile(join(root, 'feature.js'), '功能入口');
  const feature = commit('增加功能');
  git('checkout', 'main');
  await writeFile(join(root, 'main.js'), '主分支入口');
  const main = commit('主分支修改');
  git('merge', '--no-ff', 'feature', '-m', '合并功能');
  const merge = git('rev-parse', 'HEAD');
  git('tag', 'v2');
  return { root, git, first, feature, main, merge };
}

test('固定单提交和合并提交第一父范围，不受工作区修改影响', async () => {
  const repo = await repository();
  try {
    const first = await resolveGitRange(repo.root, { commit: repo.first });
    assert.equal(first.from, null);
    const rootDiff = await compareGitRange(repo.root, first);
    assert.equal(rootDiff.before.files.length, 0);
    assert.equal(rootDiff.after.files[0].path, 'app.js');
    const range = await resolveGitRange(repo.root, { commit: repo.merge });
    assert.equal(range.from, repo.main);
    assert.equal(range.to, repo.merge);
    await writeFile(join(repo.root, 'app.js'), '工作区尚未提交');
    const snapshots = await compareGitRange(repo.root, range);
    assert.equal(snapshots.before.files.find(file => file.path === 'app.js')!.content, '初始版本');
    assert.ok(snapshots.after.files.some(file => file.path === 'feature.js'));
    assert.ok(!snapshots.before.files.some(file => file.path === 'feature.js'));
    assert.equal(snapshots.before.source_id, snapshots.after.source_id);
  } finally { await rm(repo.root, { recursive: true, force: true }); }
});

test('提交区间与发布标签分别解析为明确版本，拒绝选项式版本输入', async () => {
  const repo = await repository();
  try {
    const range = await resolveGitRange(repo.root, { from: repo.first, to: repo.merge });
    const release = await resolveGitRange(repo.root, { releaseFrom: 'v1', releaseTo: 'v2' });
    assert.equal(range.strategy, 'explicit_range');
    assert.equal(release.strategy, 'release_range');
    assert.equal(range.from, release.from);
    assert.equal(range.to, release.to);
    await assert.rejects(resolveGitRange(repo.root, { commit: '--output=bad' }), /引用无效/);
    await assert.rejects(resolvePullRequest('https://example.com/project/pull/1', repo.root), /GitHub PR/);
  } finally { await rm(repo.root, { recursive: true, force: true }); }
});

test('独立克隆固定远程标签，仅读取 Git 对象而不执行检出流程', async () => {
  const repo = await repository();
  const destination = await mkdtemp(join(tmpdir(), 'pdocs-remote-'));
  try {
    const remote = await checkoutRemote(repo.root, 'v1', destination);
    assert.equal(remote.commit, repo.first);
    assert.equal(remote.snapshot.files.length, 1);
    assert.equal(remote.snapshot.files[0].path, 'app.js');
    await assert.rejects(access(join(remote.directory, 'app.js')));
    await assert.rejects(checkoutRemote('https://user:secret@example.com/repo.git', 'main', destination), /内嵌凭据/);
  } finally {
    await rm(repo.root, { recursive: true, force: true });
    await rm(destination, { recursive: true, force: true });
  }
});

test('GitHub仓库身份统一HTTPS与SSH，归属比较不返回URL凭据', () => {
  assert.equal(githubRepositoryIdentity('https://github.com/Octocat/Hello-World.git'), 'octocat/hello-world');
  assert.equal(githubRepositoryIdentity('git@github.com:octocat/Hello-World.git'), 'octocat/hello-world');
  assert.equal(githubRepositoryIdentity('ssh://git@github.com/Octocat/Hello-World'), 'octocat/hello-world');
  assert.equal(githubRepositoryIdentity('https://username:dummy-token@github.com/Octocat/Hello-World.git'), 'octocat/hello-world');
  assert.equal(githubRepositoryIdentity('https://github.com.example.invalid/Octocat/Hello-World.git'), null);
  assert.equal(githubRepositoryIdentity('https://github.com/Octocat/Hello-World/pull/1'), null);
});

test('PR仓库不匹配或没有GitHub远程时，在读取PR元数据和fetch之前拒绝', async () => {
  const repo = await repository();
  try {
    await assert.rejects(resolvePullRequest('https://github.com/octocat/Hello-World/pull/1', repo.root), /本地明确远程不匹配/);
    repo.git('remote', 'add', 'origin', 'https://username:dummy-token@github.com/wrong/other.git');
    await assert.rejects(resolvePullRequest('https://github.com/octocat/Hello-World/pull/1', repo.root), error => /本地明确远程不匹配/.test(error.message) && !/dummy-token|username/.test(error.message));
    await assert.rejects(access(join(repo.root, '.git/FETCH_HEAD')));
    repo.git('remote', 'add', 'upstream', 'git@github.com:octocat/Hello-World.git');
    await assertPullRequestRepository(repo.root, 'octocat/hello-world');
    await assert.rejects(access(join(repo.root, '.git/FETCH_HEAD')));
  } finally { await rm(repo.root, { recursive: true, force: true }); }
});
