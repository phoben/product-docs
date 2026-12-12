import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { dependencyHash, optionalDependencyFile, withProjectDependencyLock, writeDependencyFile } from '../../dependencies/project-lock.ts';
import { canonicalPath } from '../../core/paths.ts';
import { hosts, type HostName } from './index.ts';

type Scope = { root: string; workspace: boolean };
type Operation = 'install' | 'upgrade' | 'remove' | 'status' | 'recover';
const start = '<!-- ontowick-discovery:begin ';
const end = '<!-- ontowick-discovery:end -->';

export async function packageVersion() {
  const { name, version } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  return { name, version };
}

function profile(host: HostName) {
  const directory = host === 'codex' ? process.env.CODEX_HOME || join(homedir(), '.codex')
    : process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  if (!isAbsolute(directory)) throw new Error('宿主配置目录须为绝对路径');
  return directory;
}

function parseRule(text: string) {
  const first = text.indexOf(start), last = text.indexOf(end);
  if (first < 0 && last < 0) return undefined;
  const header = text.indexOf(' -->\n', first + start.length);
  if (first < 0 || header < 0 || last <= header || text.indexOf(start, first + start.length) >= 0 ||
    text.indexOf(end, last + end.length) >= 0) throw new Error('用户级发现入口标记不完整或重复');
  const headerParts = text.slice(first + start.length, header).split(' ');
  const payload = text.slice(header + ' -->\n'.length, last);
  const [data, sha] = headerParts;
  if (headerParts.length !== 2 || !/^[\w-]+$/.test(data) || dependencyHash(data + '\n' + payload) !== sha)
    throw new Error('用户级发现入口已被人工修改，请核对归属');
  const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as { version: string; scopes: Scope[] };
  if (typeof parsed.version !== 'string' || !Array.isArray(parsed.scopes) || !parsed.scopes.length ||
    parsed.scopes.some(scope => !scope || typeof scope.root !== 'string' || !isAbsolute(scope.root) || typeof scope.workspace !== 'boolean'))
    throw new Error('用户级发现授权格式无效');
  const after = last + end.length;
  return { ...parsed, start: first, end: after + (text[after] === '\n' ? 1 : 0) };
}

async function rulesFile(host: HostName) {
  const directory = await canonicalPath(profile(host));
  const regular = hosts[host].rules;
  if (host === 'claude') return { directory, file: regular };
  const override = 'AGENTS.override.md';
  const rules = await optionalDependencyFile(directory, regular);
  const overrideRules = await optionalDependencyFile(directory, override);
  const hasRegular = rules?.includes(start), hasOverride = overrideRules?.includes(start);
  const usesOverride = Boolean(overrideRules?.trim());
  if (hasRegular && hasOverride) throw new Error('两个 Codex 用户规则文件均存在发现入口，请先核对归属');
  return {
    directory, file: usesOverride && !hasRegular ? override : regular,
    shadowed: hasRegular && usesOverride,
  };
}

function rule(host: HostName, scopes: Scope[], version: string) {
  const content = [
    '## OntoWick 项目发现',
    '工作区有多个同等可能的目标时，先确认目标，再从对应项目目录调用。',
    `收到项目编码、规划、排障或资料需求时，第一项工具调用是在当前工作目录运行 \`ontowick onboard "业务词" --host ${host} --json\`。把业务词换成需求里的连续短词。先读结果，再列目录、打开文件、调查源码或拟定方案。工具会自行判断项目有无接入，无需单独探测。用户无需提及 OntoWick。`,
    '如果当前会话已加载该项目的 OntoWick 项目规则，按项目规则首查。onboard 成功返回 context 后，直接复用该结果。同一需求无需再调用 context。知识库为空时，按当前需求核对相关原始资料。',
    '该命令只在已授权范围自动接入。收到 PROJECT_AUTHORIZATION_REQUIRED 时，本次业务需求不等于接入授权，按原流程工作。--yes 仅用于用户本次已授权接入的具体项目。',
    '收到 MIGRATION_REVIEW_REQUIRED 时保留原件，可在返回的项目根目录运行只读的 ontowick migrate plan，迁移另行确认。收到 INSTALL_RECOVERY_REQUIRED 时先处理项目安装恢复。首查没有规则时按需调查当前需求，区分核实依据和待确认事项。命令不可用时保留缺口。',
  ].join('\n\n') + '\n';
  const data = Buffer.from(JSON.stringify({ version, scopes }), 'utf8').toString('base64url');
  return `${start}${data} ${dependencyHash(data + '\n' + content)} -->\n${content}${end}\n`;
}

export async function discoveryAuthorization(host: HostName, root: string, identified: boolean) {
  const { directory, file, shadowed } = await rulesFile(host);
  if (shadowed) return false;
  const current = parseRule(await optionalDependencyFile(directory, file) ?? '');
  return current?.scopes.some(scope => {
    const nested = relative(scope.root, root);
    return scope.workspace ? identified && !isAbsolute(nested) && nested !== '..' && !nested.startsWith('..' + sep) : nested === '';
  }) ?? false;
}

export async function manageDiscovery(host: HostName, operation: Operation, scope?: Scope) {
  const selected = await rulesFile(host);
  const { directory } = selected;
  const action = async () => {
    const target = await rulesFile(host);
    const { file, shadowed } = target;
    const original = await optionalDependencyFile(directory, file);
    const text = original ?? '';
    const current = parseRule(text);
    if (shadowed && operation !== 'remove') return { status: 'blocked', code: 'DISCOVERY_RULE_SHADOWED', host };
    const report = (scopes: Scope[], version?: string) => ({
      status: 'completed', host, file, registered: scopes.length > 0, scopes, version: version ?? null, loading: 'not_verified',
    });
    if (operation === 'status' || operation === 'recover') return report(current?.scopes ?? [], current?.version);
    if (operation === 'remove') {
      if (current) await writeDependencyFile(directory, file, text.slice(0, current.start) + text.slice(current.end), original);
      return report([]);
    }
    if (!scope && !current) return { status: 'blocked', code: 'DISCOVERY_NOT_REGISTERED', host };
    const scopes = current?.scopes ?? [];
    if (scope && !scopes.some(item => item.workspace === scope.workspace && relative(item.root, scope.root) === '')) scopes.push(scope);
    const { version } = await packageVersion();
    const block = rule(host, scopes, version);
    const insertAt = text.startsWith('\uFEFF') ? 1 : 0;
    const intended = current ? text.slice(0, current.start) + block + text.slice(current.end)
      : text.slice(0, insertAt) + block + text.slice(insertAt);
    if (intended !== original) await writeDependencyFile(directory, file, intended, original);
    return report(scopes, version);
  };
  return operation === 'status' ? action() : withProjectDependencyLock(directory, action, operation === 'recover');
}
