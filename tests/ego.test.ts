import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { detectEgo, reuseEgoSkill, runEgoScript } from '../src/dependencies/ego.ts';

test('技能存在而CLI缺失时分开诊断，不伪造应用可操作', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-ego-'));
  try {
    const path = join(root, 'SKILL.md');
    await writeFile(path, '---\nname: ego-browser\nmetadata:\n  version: "2.2.1"\n---\n操作指南入口');
    const result = await detectEgo({ skillPath: path, command: join(root, 'missing-ego.exe') });
    assert.equal(result.skill.status, 'installed');
    assert.equal(result.skill.version, '2.2.1');
    assert.equal(result.runtime.status, 'blocked');
    assert.equal(result.runtime.application, 'not_probed');
    assert.equal(result.ownership, 'external');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('复用只登记技能位置与哈希，保留共享技能归属和正文', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pdocs-ego-'));
  try {
    const path = join(root, 'SKILL.md');
    await writeFile(path, '---\nname: ego-browser\nmetadata:\n  version: "2.2.1"\n---\n操作指南入口');
    const result = await reuseEgoSkill(root, path);
    assert.equal(result.reference.remove_on_uninstall, false);
    assert.equal(result.reference.upstream_commit, null);
    assert.equal(result.reference.loading, 'not_verified');
    assert.deepEqual(await readdir(join(root, '.product-docs/dependencies')), ['ego-reference.json']);
    assert.equal((await reuseEgoSkill(root, path)).status, 'reused');
    await writeFile(path, '---\nname: ego-browser\nmetadata:\n  version: "2.2.2"\n---\n已修改');
    await assert.rejects(reuseEgoSkill(root, path), /重新核对来源/);
    await assert.rejects(runEgoScript(path), /mjs/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
