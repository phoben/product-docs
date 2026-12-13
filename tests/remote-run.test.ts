import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRemoteRun } from '../src/core/remote-run.ts';
import { resumeRun } from '../src/core/runs.ts';
import { createImpact } from '../src/core/impact.ts';

test('远程来源固定Git对象可恢复，两次克隆保持来源身份并比较新版本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-remote-run-'));
  const execute = promisify(execFile);
  const repository = join(root, 'remote');
  const git = async (...args: string[]) => execute('git', ['-C', repository, ...args]);
  try {
    await mkdir(repository); await git('init');
    await git('config', 'user.email', 'fixture@example.invalid'); await git('config', 'user.name', '样例');
    await writeFile(join(repository, 'app.txt'), '旧业务条件'); await git('add','.'); await git('commit','-m','准备样例');
    const first = await createRemoteRun(root, repository, 'HEAD');
    assert.equal(first.source.capture_mode, 'git_object');
    assert.equal((await resumeRun(root, first.run_id)).status, 'needs_agent');
    await writeFile(join(repository,'app.txt'),'新业务条件'); await git('add','.'); await git('commit','-m','调整条件');
    const second = await createRemoteRun(root,repository,'HEAD');
    assert.equal(second.source.source_id,first.source.source_id);
    assert.notEqual(second.source.snapshot_id,first.source.snapshot_id);
    await rm(first.source.root, { recursive: true, force: true });
    const restored = await resumeRun(root, first.run_id);
    assert.equal(restored.status, 'needs_agent');
    assert.equal(restored.source.files[0].content, '旧业务条件');
    const impact = await createImpact(root,{fromRun:first.run_id,toRun:second.run_id});
    assert.equal(impact.diff.changes[0].kind,'modified');
    assert.equal(impact.diff.changes[0].path,'app.txt');
  } finally { await rm(root,{recursive:true,force:true}); }
});
