import { createInterface } from 'node:readline/promises';
import { readFile } from 'node:fs/promises';
import { hosts, type HostName } from '../adapters/hosts/index.ts';
import { registeredPlatforms, type InitializeOptions } from '../core/install.ts';
import { canonicalProjectPath } from '../core/paths.ts';

export interface PromptIO { question(message: string): Promise<string>; write(message: string): void; close(): void }
export function terminalPrompts(): PromptIO {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('此操作需要交互终端；自动化请准备固定输入文件并显式使用 --yes');
  const controller = new AbortController();
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  terminal.on('SIGINT', () => controller.abort());
  terminal.on('close', () => controller.abort());
  return { question: message => terminal.question(message, { signal: controller.signal }), write: message => process.stdout.write(message), close: () => terminal.close() };
}
function platforms(value: unknown): HostName[] {
  if (!Array.isArray(value) || !value.length || value.some(name => !Object.hasOwn(hosts, name)) || new Set(value).size !== value.length) throw new Error('平台列表必须明确选择 codex 或 claude，不能留空或重复');
  return value;
}
export function initRequest(value: unknown): InitializeOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('初始化配置必须是对象');
  const request = value as Record<string, unknown>;
  if (Object.keys(request).some(key => !['hosts', 'docsDir', 'language', 'sources', 'hooks', 'artifactSkills'].includes(key))) throw new Error('初始化配置包含未支持字段');
  if (request.docsDir !== undefined && typeof request.docsDir !== 'string' || request.language !== undefined && typeof request.language !== 'string'
    || request.hooks !== undefined && typeof request.hooks !== 'boolean'
    || request.artifactSkills !== undefined && typeof request.artifactSkills !== 'boolean'
    || request.sources !== undefined && (!Array.isArray(request.sources) || request.sources.some(path => typeof path !== 'string'))) throw new Error('初始化配置字段类型无效');
  const { artifactSkills: _legacy, ...settings } = request;
  return { ...settings, hosts: platforms(settings.hosts) } as InitializeOptions;
}
export function uninstallRequest(value: unknown): HostName[] {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'hosts')) throw new Error('卸载配置只接受明确的 hosts 平台列表');
  return platforms((value as { hosts?: unknown }).hosts);
}
async function select(io: PromptIO, available: HostName[], defaults: HostName[], title: string) {
  io.write(`${title}\n` + available.map((name, index) => `${index + 1}. [${defaults.includes(name) ? 'x' : ' '}] ${name === 'codex' ? 'Codex' : 'Claude Code'}`).join('\n') + '\n');
  while (true) {
    const answer = (await io.question('输入编号，多选用逗号分隔；Enter 使用标记项，q 取消：')).trim();
    if (/^q$/i.test(answer)) return undefined;
    const indexes = answer ? answer.split(/[,，\s]+/).map(value => /^\d+$/.test(value) ? Number(value) - 1 : -1) : defaults.map(name => available.indexOf(name));
    if (indexes.length && new Set(indexes).size === indexes.length && indexes.every(index => index >= 0 && index < available.length)) return indexes.map(index => available[index]);
    io.write('请选择至少一个有效编号，不要重复。\n');
  }
}
async function yes(io: PromptIO, message: string, defaultYes = false) {
  while (true) {
    const answer = (await io.question(message + (defaultYes ? ' [Y/n]：' : ' [y/N]：'))).trim().toLowerCase();
    if (!answer) return defaultYes;
    if (['y', 'yes', '是', '确认'].includes(answer)) return true;
    if (['n', 'no', '否', 'q', '取消'].includes(answer)) return false;
    io.write('请输入 y 或 n。\n');
  }
}
export async function initializePrompt(root: string, io: PromptIO): Promise<InitializeOptions | undefined> {
  const registered = await registeredPlatforms(root);
  io.write(`当前项目：${root}\n已登记平台：${registered.join('、') || '无'}\n`);
  const selected = await select(io, Object.keys(hosts) as HostName[], registered.length ? registered : ['codex'], '选择要初始化的平台');
  if (!selected) return undefined;
  let config: any = {};
  try { config = JSON.parse(await readFile(await canonicalProjectPath(root, 'product-docs.config.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const docsDir = (await io.question(`资料目录 [${config.docs_dir ?? 'docs/product'}]：`)).trim() || config.docs_dir || 'docs/product';
  const sourceDefault: string = (config.sources ?? [{ path: '.' }]).map((source: { path: string }) => source.path).join(';');
  const sourceText = (await io.question(`来源目录，多个用分号分隔 [${sourceDefault}]：`)).trim() || sourceDefault;
  const language = (await io.question(`资料语言 zh-CN 或 en [${config.language ?? 'zh-CN'}]：`)).trim() || config.language || 'zh-CN';
  const hooks = await yes(io, '为所选平台配置会话自动提醒？配置后仍需宿主原生审核');
  const options = initRequest({ hosts: selected, docsDir, sources: sourceText.split(';').map(value => value.trim()), language, hooks });
  io.write(`将初始化：${selected.join('、')}；资料：${docsDir}；来源：${options.sources!.join('、')}；自动提醒：${hooks ? '配置并待审核' : '不新增，保留已有设置'}。\n`);
  return await yes(io, '确认初始化以上配置？') ? options : undefined;
}
export async function uninstallPrompt(root: string, io: PromptIO): Promise<HostName[] | undefined> {
  const registered = await registeredPlatforms(root);
  io.write(`当前项目：${root}\n`);
  if (!registered.length) { io.write('当前项目没有已登记平台，无需卸载。\n'); return []; }
  const selected = await select(io, registered, [], '选择要卸载的平台（保留产品资料和用户修改）');
  if (!selected) return undefined;
  io.write(`将卸载 ${selected.join('、')} 的受管 Hook、技能、角色和规则；${selected.length === registered.length ? '同时移除共享受管入口。' : '保留其他平台与共享入口。'}\n`);
  return await yes(io, '确认卸载以上平台资产？') ? selected : undefined;
}
