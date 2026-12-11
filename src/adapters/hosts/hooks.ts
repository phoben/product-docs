import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export type CodexEventName = 'SessionStart' | 'Stop' | 'SessionEnd';
interface HookHandler { type: 'command'; command: string; commandWindows?: string; args?: string[]; timeout: number; onFailure?: 'continue' }
interface HookGroup { matcher?: string; hooks: unknown[]; [key: string]: unknown }
export interface CodexHooksConfig { description?: string; hooks: Record<string, HookGroup[]>; [key: string]: unknown }
export type HookOwnership = Partial<Record<CodexEventName, HookHandler>>;
const events: CodexEventName[] = ['SessionStart', 'Stop', 'SessionEnd'];
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const powerShellQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Claude 2.1.340 的 exec 形式直接传参数，不借用 Codex 的 commandWindows 或 shell 转义。 */
export function planClaudeHooks(project: string, options: { cli_entry: string; node_executable?: string; existing?: CodexHooksConfig; owned?: HookOwnership }) {
  const root = resolve(project), node = options.node_executable ?? process.execPath;
  if (![root, options.cli_entry, node].every(value => value && !/[\0\r\n]/.test(value)) || !isAbsolute(options.cli_entry) || !isAbsolute(node)) throw new Error('Hook 入口和 Node 路径必须是明确的绝对路径');
  const config = structuredClone(options.existing ?? { hooks: {} });
  if (config.hooks === undefined) config.hooks = {};
  if (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) throw new Error('已有 Claude hooks 格式无效，停止覆盖');
  const owned: HookOwnership = {};
  for (const event of events) {
    const handler: HookHandler = { type: 'command', command: node, args: [options.cli_entry, 'hook', '--root', root, '--owner', 'product-docs'], timeout: event === 'SessionEnd' ? 3 : 5, onFailure: 'continue' };
    if (config.hooks[event] && !Array.isArray(config.hooks[event])) throw new Error('已有 Hook 事件不是分组列表');
    const groups: HookGroup[] = [];
    for (const group of config.hooks[event] ?? []) {
      if (!group || !Array.isArray(group.hooks)) throw new Error('已有 Hook 分组格式无效');
      const hooks = group.hooks.filter(value => {
        const candidate = value as HookHandler;
        if (!candidate || typeof candidate !== 'object') throw new Error('已有 Hook 处理器格式无效');
        const previous = options.owned?.[event];
        const sameTarget = (target: HookHandler) => candidate.command === target.command && JSON.stringify(candidate.args) === JSON.stringify(target.args);
        if (previous && sameTarget(previous)) {
          if (JSON.stringify(candidate) !== JSON.stringify(previous) || group.matcher !== undefined) throw new Error(`受管 ${event} Hook 已被用户修改，保留原内容`);
          return false;
        }
        if (sameTarget(handler)) throw new Error(`已有相同 ${event} Hook 但归属未知，请先核对现有安装记录`);
        return true;
      });
      if (hooks.length) groups.push({ ...group, hooks });
    }
    groups.push({ hooks: [handler] }); config.hooks[event] = groups; owned[event] = handler;
  }
  return { path: '.claude/settings.json', content: JSON.stringify(config, null, 2) + '\n', owned,
    requires_trust: true, registration: 'planned', compatibility: 'requires_native_run' };
}

/** 只产生项目级 Hook 计划，信任仍由 Codex 原生审核机制管理。 */
export function planCodexHooks(project: string, options: { cli_entry: string; node_executable?: string; existing?: CodexHooksConfig; owned?: HookOwnership }) {
  const root = resolve(project), node = options.node_executable ?? process.execPath;
  if (![root, options.cli_entry, node].every(value => value && !/[\0\r\n]/.test(value)) || !isAbsolute(options.cli_entry) || !isAbsolute(node)) throw new Error('Hook 入口和 Node 路径必须是明确的绝对路径');
  const command = `${shellQuote(node)} ${shellQuote(options.cli_entry)} hook --root ${shellQuote(root)} --owner product-docs`;
  const windows = `& ${powerShellQuote(node)} ${powerShellQuote(options.cli_entry)} hook --root ${powerShellQuote(root)} --owner product-docs\nexit $LASTEXITCODE`;
  const commandWindows = `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(windows, 'utf16le').toString('base64')}`;
  const config: CodexHooksConfig = structuredClone(options.existing ?? { description: 'Product Docs 轻量检查点与维护提醒', hooks: {} });
  if (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) throw new Error('已有 hooks.json 格式无效，停止覆盖');
  const owned: HookOwnership = {};
  for (const event of events) {
    const handler: HookHandler = { type: 'command', command, commandWindows, timeout: event === 'SessionEnd' ? 3 : 5 };
    const original = options.owned?.[event];
    if (config.hooks[event] && !Array.isArray(config.hooks[event])) throw new Error('已有 Hook 事件不是分组列表');
    const groups: HookGroup[] = [];
    for (const group of config.hooks[event] ?? []) {
      if (!group || !Array.isArray(group.hooks)) throw new Error('已有 Hook 分组格式无效');
      const handlers = group.hooks.filter(value => {
        const candidate = value as Record<string, unknown>;
        if (!candidate || typeof candidate !== 'object') throw new Error('已有 Hook 处理器格式无效');
        const ownedCommand = original && (candidate.command === original.command || candidate.commandWindows === original.commandWindows);
        if (ownedCommand) {
          if (JSON.stringify(candidate) !== JSON.stringify(original) || group.matcher !== undefined) throw new Error(`受管 ${event} Hook 已被用户修改，保留原内容`);
          return false;
        }
        if (candidate.command === command || candidate.commandWindows === commandWindows) throw new Error(`已有相同 ${event} Hook 但归属未知，请先核对现有安装记录`);
        return true;
      });
      if (handlers.length) groups.push({ ...group, hooks: handlers });
    }
    groups.push({ hooks: [handler] }); config.hooks[event] = groups; owned[event] = handler;
  }
  const content = JSON.stringify(config, null, 2) + '\n';
  return { path: '.codex/hooks.json', content, owned, hash: createHash('sha256').update(content).digest('hex'), requires_trust: true, registration: 'planned', compatibility: 'requires_native_run' };
}

export function removeCodexHooks(existing: CodexHooksConfig, owned: HookOwnership): CodexHooksConfig {
  const output = structuredClone(existing);
  for (const event of events) {
    const handler = owned[event];
    if (!handler) continue;
    output.hooks[event] = (output.hooks[event] ?? []).map(group => ({ ...group, hooks: group.hooks.filter(value => JSON.stringify(value) !== JSON.stringify(handler)) })).filter(group => group.hooks.length);
    if (!output.hooks[event].length) delete output.hooks[event];
  }
  return output;
}

export interface CodexNativeHookInput { hook_event_name: CodexEventName; session_id: string; cwd: string; stop_hook_active?: boolean; source?: string; reason?: string }
export function assertCodexHookInput(project: string, input: unknown): asserts input is CodexNativeHookInput {
  const value = input as CodexNativeHookInput;
  if (!value || !events.includes(value.hook_event_name) || typeof value.session_id !== 'string' || !value.session_id || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)) throw new Error('Codex Hook 事件身份或类型无效');
  const nested = relative(resolve(project), resolve(value.cwd));
  if (isAbsolute(nested) || nested === '..' || nested.startsWith(`..${sep}`)) throw new Error('Codex Hook 事件不属于安装项目');
}
