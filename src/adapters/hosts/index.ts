import { spawnSync } from 'node:child_process';

export type HostName = 'codex' | 'claude';
export interface HostDefinition {
  name: HostName;
  rules: 'AGENTS.md' | 'CLAUDE.md';
  skills_directory: string;
  roles_directory: string;
  documented_events: string[];
  references: string[];
}
export const hosts: Record<HostName, HostDefinition> = {
  codex: { name: 'codex', rules: 'AGENTS.md', skills_directory: '.agents/skills', roles_directory: '.codex/agents',
    documented_events: ['Stop', 'SessionStart', 'SessionEnd'], references: [
      'https://learn.chatgpt.com/docs/build-skills', 'https://learn.chatgpt.com/docs/agent-configuration/subagents', 'https://learn.chatgpt.com/docs/hooks',
    ] },
  claude: { name: 'claude', rules: 'CLAUDE.md', skills_directory: '.claude/skills', roles_directory: '.claude/agents',
    documented_events: ['Stop', 'SessionStart', 'SessionEnd'], references: [
      'https://code.claude.com/docs/en/skills', 'https://code.claude.com/docs/en/sub-agents', 'https://code.claude.com/docs/en/hooks',
    ] },
};
function definition(host: HostName): HostDefinition {
  if (!Object.hasOwn(hosts, host)) throw new Error('未知宿主');
  return hosts[host];
}
export function probeHost(host: HostName) {
  const entry = definition(host);
  // 命令只来自上面的固定宿主列表，不插入项目路径或用户参数。
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `${host} --version`], { encoding: 'utf8', timeout: 10000, windowsHide: true })
    : spawnSync(host, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  return { ...entry, status: result.status === 0 ? 'detected' : 'missing', version: result.status === 0 ? result.stdout.trim() : null,
    loading: 'not_verified', roles: 'not_verified', hooks: { registration: 'not_registered', compatibility: 'not_verified', fallback: 'rules_and_explicit_command' },
    message: '版本探测不代表技能、角色或事件已实际加载。' };
}
export interface StandardRole { name: string; description: string; instructions: string }

/** 只生成宿主配置候选，实际写入和归属记录由安装器处理。 */
export function convertRole(host: HostName, role: StandardRole) {
  const entry = definition(host);
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(role.name) || !role.description.trim() || !role.instructions.trim()) throw new Error('角色名称或说明无效');
  const taskContract = '\n任务输入须包含范围、固定版本、环境、依据、允许写入位置和完成条件。输出结果文件、依据、关联、待确认项和阻塞。缺少子代理能力时由主会话按同一约定串行完成。\n';
  const instructions = role.instructions + taskContract;
  if (host === 'claude') return { path: `${entry.roles_directory}/${role.name}.md`, content:
    `---\nname: ${JSON.stringify(role.name)}\ndescription: ${JSON.stringify(role.description)}\n---\n\n${instructions}\n`, loading: 'not_verified' };
  return { path: `${entry.roles_directory}/${role.name}.toml`, content:
    `name = ${JSON.stringify(role.name)}\ndescription = ${JSON.stringify(role.description)}\ndeveloper_instructions = ${JSON.stringify(instructions)}\n`, loading: 'not_verified' };
}

export function completionRules(host: HostName) {
  const entry = definition(host);
  return { path: entry.rules, content: '完成开发回复前运行轻量的资料影响检查。仅报告有依据的业务影响和维护建议。会话退出只保存检查点，重新开始时查询未完成任务。事件未注册时通过显式命令执行这些步骤。\n', hooks_registered: false };
}
