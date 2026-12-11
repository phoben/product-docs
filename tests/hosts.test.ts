import test from 'node:test';
import assert from 'node:assert/strict';
import { hosts, convertRole, completionRules, probeHost } from '../src/adapters/hosts/index.ts';

test('同一角色转换为两种宿主格式，保留任务交接条件', () => {
  const role = { name: 'feature-discovery', description: '发现功能并保留依据', instructions: '读取指定范围，记录角色、操作目标和未确认项。' };
  const codex = convertRole('codex', role);
  assert.equal(codex.path, '.codex/agents/feature-discovery.toml');
  assert.match(codex.content, /developer_instructions/);
  assert.match(codex.content, /允许写入位置/);
  const claude = convertRole('claude', role);
  assert.equal(claude.path, '.claude/agents/feature-discovery.md');
  assert.match(claude.content, /name: "feature-discovery"/);
  assert.match(claude.content, /主会话.*串行/);
  assert.equal(claude.loading, 'not_verified');
  assert.throws(() => convertRole('claude', { ...role, name: '../escape' }), /角色名称/);
});

test('按宿主生成规则入口，能力探测不冒充实际加载', () => {
  assert.equal(completionRules('codex').path, 'AGENTS.md');
  assert.equal(completionRules('claude').path, 'CLAUDE.md');
  assert.equal(completionRules('claude').hooks_registered, false);
  assert.equal(hosts.claude.skills_directory, '.claude/skills');
  const actual = probeHost('codex');
  assert.ok(['detected', 'missing'].includes(actual.status));
  assert.equal(actual.loading, 'not_verified');
  assert.equal(actual.hooks.registration, 'not_registered');
  assert.throws(() => probeHost('arbitrary-command' as 'codex'), /未知宿主/);
});
