import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { REMOTION_VERSION } from './remotion.ts';

export interface DependencyDefinition {
  id: string;
  kind: 'runtime' | 'skill';
  source: string;
  version: string;
  license: string;
  required: boolean;
}
export const capabilityCatalog: Record<string, string[]> = {
  markdown: ['node'], site: ['node', 'python', 'mkdocs'], web: ['node', 'playwright', 'chromium'],
  pdf: ['node', 'python', 'mkdocs', 'playwright', 'chromium'], slides: ['node', 'pptxgenjs'],
  video: ['node', 'playwright', 'chromium'], 'video-subtitles': ['node', 'playwright', 'chromium'],
  'video-remotion': ['node', 'remotion-skill', 'remotion-runtime'], ego: ['ego-skill', 'ego-runtime'],
};
export const dependencyCatalog: Record<string, DependencyDefinition> = {
  node: { id: 'node', kind: 'runtime', source: 'https://nodejs.org/', version: '24.x', license: 'MIT', required: true },
  python: { id: 'python', kind: 'runtime', source: 'https://python.org/', version: '>=3.10', license: 'PSF-2.0', required: true },
  mkdocs: { id: 'mkdocs', kind: 'runtime', source: 'https://www.mkdocs.org/', version: '1.6.1', license: 'BSD-2-Clause', required: true },
  playwright: { id: 'playwright', kind: 'runtime', source: 'https://playwright.dev/', version: '1.66.0', license: 'Apache-2.0', required: true },
  chromium: { id: 'chromium', kind: 'runtime', source: 'https://playwright.dev/', version: '配套 Playwright 浏览器修订', license: 'Chromium 第三方声明', required: true },
  pptxgenjs: { id: 'pptxgenjs', kind: 'runtime', source: 'https://gitbrent.github.io/PptxGenJS/', version: '4.0.1', license: 'MIT', required: true },
  'ego-skill': { id: 'ego-skill', kind: 'skill', source: 'https://github.com/citrolabs/ego-lite', version: '显式固定提交后解析', license: '安装前核对所选提交许可', required: false },
  'ego-runtime': { id: 'ego-runtime', kind: 'runtime', source: 'https://github.com/citrolabs/ego-lite', version: '独立探测应用版本', license: '应用分发许可需独立核对', required: false },
  'remotion-skill': { id: 'remotion-skill', kind: 'skill', source: 'https://github.com/remotion-dev/skills', version: '显式固定提交后解析', license: '安装前核对所选提交许可', required: true },
  'remotion-runtime': { id: 'remotion-runtime', kind: 'runtime', source: 'https://www.remotion.dev/', version: REMOTION_VERSION, license: 'Remotion 许可', required: true },
};
export function resolveCapability(capabilities: string[]): DependencyDefinition[] {
  const ids = new Set<string>();
  for (const capability of capabilities) {
    if (!Object.hasOwn(capabilityCatalog, capability)) throw new Error(`未知能力 ${capability}`);
    for (const id of capabilityCatalog[capability]) ids.add(id);
  }
  return [...ids].map(id => ({ ...dependencyCatalog[id] }));
}
export interface ProbeResult { id: string; kind: 'runtime' | 'skill'; status: 'missing' | 'installed' | 'compatible' | 'blocked' | 'ready'; version?: string; location?: string; reason?: string }
function execute(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return result.status === 0 ? (result.stdout || result.stderr).trim() : undefined;
}
async function installedPackageVersion(name: string) {
  const require = createRequire(import.meta.url);
  try {
    let directory = dirname(require.resolve(name));
    for (let depth = 0; depth < 6; depth++) {
      try {
        const metadata = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
        if (metadata.name === name && typeof metadata.version === 'string') return metadata.version as string;
      } catch { /* 包导出可能隐藏元数据，沿实际入口向上查找。 */ }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  } catch { /* 没有安装时返回缺失，不下载或改变现有环境。 */ }
  return undefined;
}
export async function probeDependencies(options: { python?: string; skillPaths?: Record<string, string>; remotionRuntime?: string } = {}): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  results.push({ id: 'node', kind: 'runtime', version: process.version, location: process.execPath,
    status: Number(process.versions.node.split('.')[0]) === 24 ? 'compatible' : 'blocked' });
  const python = options.python || 'python';
  const pythonVersion = execute(python, ['--version']);
  const parsed = pythonVersion?.match(/Python (\d+)\.(\d+)/);
  results.push({ id: 'python', kind: 'runtime', version: pythonVersion, location: python,
    status: !pythonVersion ? 'missing' : parsed && Number(parsed[1]) === 3 && Number(parsed[2]) >= 10 ? 'compatible' : 'blocked' });
  const mkdocs = pythonVersion ? execute(python, ['-m', 'mkdocs', '--version']) : undefined;
  results.push({ id: 'mkdocs', kind: 'runtime', version: mkdocs, location: python,
    status: !mkdocs ? 'missing' : /version 1\.6\.[01](?:\s|$)/.test(mkdocs) ? 'compatible' : 'blocked' });
  try {
    const module = await import('playwright');
    // 包版本与浏览器文件分别检测，不能把 npm 包存在当成浏览器可启动。
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const version = require('playwright/package.json').version as string;
    results.push({ id: 'playwright', kind: 'runtime', version, status: version === dependencyCatalog.playwright.version ? 'compatible' : 'blocked' });
    const browserPath = module.chromium.executablePath();
    try { await access(browserPath); results.push({ id: 'chromium', kind: 'runtime', status: 'compatible', location: browserPath, reason: '浏览器文件存在，实际启动由执行器验证' }); }
    catch { results.push({ id: 'chromium', kind: 'runtime', status: 'missing', location: browserPath }); }
  } catch { results.push({ id: 'playwright', kind: 'runtime', status: 'missing' }, { id: 'chromium', kind: 'runtime', status: 'missing' }); }
  for (const id of ['ego-skill', 'remotion-skill']) {
    const path = options.skillPaths?.[id];
    if (path) {
      try { await access(path); results.push({ id, kind: 'skill', status: 'installed', location: path, reason: '技能文件存在，来源及宿主加载需独立验证' }); }
      catch { results.push({ id, kind: 'skill', status: 'missing', location: path }); }
    } else results.push({ id, kind: 'skill', status: 'missing', reason: '未提供已登记的技能位置' });
  }
  const pptxVersion = await installedPackageVersion('pptxgenjs');
  results.push({ id: 'pptxgenjs', kind: 'runtime', version: pptxVersion,
    status: !pptxVersion ? 'missing' : pptxVersion === dependencyCatalog.pptxgenjs.version ? 'compatible' : 'blocked' });
  let remotionVersion = await installedPackageVersion('remotion');
  if (options.remotionRuntime) {
    try { remotionVersion = createRequire(join(options.remotionRuntime, 'package.json'))('remotion/package.json').version; }
    catch { remotionVersion = undefined; }
  }
  results.push({ id: 'ego-runtime', kind: 'runtime', status: 'blocked', reason: '应用操作由独立的 ego 探测和真实探索验证' },
    { id: 'remotion-runtime', kind: 'runtime', version: remotionVersion, status: remotionVersion ? 'installed' : 'missing', reason: '包版本探测不代表渲染器、配套浏览器及许可条件已核验' });
  return results;
}
export function chooseInstallation(probe: ProbeResult) {
  return { id: probe.id, strategy: probe.status === 'installed' ? 'review' : ['compatible', 'ready'].includes(probe.status) ? 'reuse' : 'isolate',
    owned: false, reason: probe.status === 'installed' ? '先核对已有技能来源及兼容性' : ['compatible', 'ready'].includes(probe.status) ? '复用兼容环境，不接管其卸载归属' : '准备独立版本，保留已有环境' };
}

/** 保存实际探测结果与未准备项，不能把请求版本抄成已安装版本。 */
export function createDependencyLock(capabilities: string[], probes: ProbeResult[]) {
  const definitions = resolveCapability(capabilities);
  const entries = definitions.map(definition => {
    const actual = probes.find(probe => probe.id === definition.id);
    return { id: definition.id, kind: definition.kind, source: definition.source, requested_version: definition.version,
      resolved_version: actual?.version ?? null, status: actual?.status ?? 'missing', integrity: null,
      ownership: 'external_or_unprepared', license: definition.license };
  });
  return { schema_version: '1.0', capabilities: [...new Set(capabilities)], dependencies: entries,
    status: definitions.every(definition => {
      const actual = probes.find(probe => probe.id === definition.id);
      return actual && ['ready', 'compatible'].includes(actual.status);
    }) ? 'compatible' : 'blocked' };
}

export function officialSkillCommand(options: { id: 'ego-skill' | 'remotion-skill'; commit: string; skill: string; host: 'codex' | 'claude-code' }) {
  if (!['ego-skill', 'remotion-skill'].includes(options.id) || !/^[0-9a-f]{40}$/.test(options.commit)
    || !/^[a-z0-9][a-z0-9-]*$/.test(options.skill) || !['codex', 'claude-code'].includes(options.host)) throw new Error('官方技能需明确来源、固定提交、技能名和宿主');
  const source = dependencyCatalog[options.id].source + '/tree/' + options.commit;
  return { command: 'npx', args: ['skills', 'add', source, '-s', options.skill, '-a', options.host, '-y'], scope: 'project', audit: 'enabled' };
}
export async function prepareOfficialSkill(root: string, options: Parameters<typeof officialSkillCommand>[0]) {
  const plan = officialSkillCommand(options);
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `${plan.command} ${plan.args.join(' ')}`], { cwd: root, encoding: 'utf8', timeout: 180000, windowsHide: true })
    : spawnSync(plan.command, plan.args, { cwd: root, encoding: 'utf8', timeout: 180000, windowsHide: true });
  if (result.status !== 0) throw new Error('官方技能准备失败，请查看 skills 审计和安装结果');
  return { ...plan, status: 'installed', loading: 'not_verified', output: result.stdout };
}
