import { resolve } from 'node:path';
import { initialize, doctor, recoverInstallation, uninstall, upgrade } from '../core/install.ts';
import { validatePackage } from '../schema/index.ts';
import { createRun, resumeRun, submitRun, sourceIdentity } from '../core/runs.ts';
import { prepareSite, buildSite } from '../adapters/renderers/site.ts';
import { serveSite } from '../adapters/renderers/serve.ts';
import { readFile } from 'node:fs/promises';
import { createImpact, createSnapshotImpact } from '../core/impact.ts';
import { compareGitRange, resolveGitRange, resolvePullRequest } from '../adapters/sources/git.ts';
import { applyUpdate, recoverUpdate } from '../core/update.ts';
import { readMaintenance } from '../core/state.ts';
import { runWebJourney } from '../adapters/runners/web.ts';
import { runCliJourney } from '../adapters/runners/cli.ts';
import { runHttpJourney } from '../adapters/runners/http.ts';
import { auditPackage } from '../core/audit.ts';
import { buildPdf } from '../adapters/renderers/pdf.ts';
import { buildSlides } from '../adapters/renderers/slides.ts';
import { probeDependencies, createDependencyLock, resolveCapability } from '../dependencies/index.ts';
import { buildVideo } from '../adapters/renderers/video.ts';
import { createBatch, claimBatchItem, finishBatchItem, resumeBatch, batchReport, mergeBatchProgress } from '../core/batches.ts';
import { detectEgo, reuseEgoSkill } from '../dependencies/ego.ts';
import { handleLifecycleEvent } from '../core/events.ts';
import { documentationDirectory, configuredSources } from '../core/config.ts';
import { createRemoteRun } from '../core/remote-run.ts';
import { prepareRemotion } from '../dependencies/remotion.ts';
import { buildRemotionVideo } from '../adapters/renderers/remotion.ts';
import { recordPublication, packOffline, type RendererResult } from '../core/publications.ts';
import { videoAffectedScenes } from '../core/video-impact.ts';
import { fileURLToPath } from 'node:url';
import { installCodexHooks, uninstallCodexHooks, recoverCodexHooks } from '../adapters/hosts/hook-install.ts';
import { publishRun, recoverPublish } from '../core/publish.ts';

export async function run(args: string[]) {
  const [command, ...rawRest] = args;
  let rest = rawRest;
  const json = rawRest.includes('--json');
  const option = (name: string, fallback?: string) => {
    const at = rawRest.indexOf(name);
    if (at < 0) return fallback;
    const value = rawRest[at + 1];
    if (!value || value.startsWith('--')) throw new Error(`参数缺少值 ${name}`);
    return value;
  };
  if (!command || command === '--help' || command === '-h' || command === 'help' || rawRest.includes('--help')) {
    console.log('Product Docs\n项目：init [目录] --host codex | doctor [目录] | recover [目录] | uninstall [目录]\n资料：validate <资料目录> | status --package <资料目录>\n任务：run create --source <目录> | run resume <编号> | run submit <编号> --package <资料目录>\n维护：impact --from-run <编号> | update <请求JSON> --package <资料目录> | audit --package <资料目录> --expectations <清单JSON>\n执行：verify <流程JSON> --runner web|cli|http\n成品：deps prepare site | build --package <资料目录> --format html|pdf|pptx|video | serve <成品目录>\n批次：batch create <计划JSON> | batch claim <批次> <项> | batch finish <批次> <项> <token> <结果JSON> | batch resume|report <批次>\n事件：event <事件JSON>\n关键命令支持 --json。');
    return;
  }
  try {
    let result: unknown;
    const docsDirectory = async () => option('--package') ? resolve(option('--package')!) : documentationDirectory(process.cwd());
    const allowed: Record<string, string[]> = {
      init: ['--host'], upgrade: ['--host'], doctor: ['--host'], recover: [], uninstall: [], validate: [],
      run: ['--source', '--remote', '--ref', '--package', '--intent'], deps: ['--python', '--license-use'],
      build: ['--format', '--package', '--course', '--storyboard', '--renderer', '--audience'], pack: ['--results', '--output'], serve: [], verify: ['--runner', '--output'],
      impact: ['--from-run', '--to-run', '--source', '--source-id', '--package', '--repo', '--commit', '--from', '--to', '--pr', '--release-from', '--release-to'], update: ['--package'], 'recover-update': ['--package'], status: ['--package'], audit: ['--package', '--expectations'], batch: [], event: [], 'video-impact': ['--changed'], hooks: ['--root'],
    };
    const positionals: string[] = [], used = new Set<string>();
    for (let index = 0; index < rawRest.length; index++) {
      const argument = rawRest[index];
      if (!argument.startsWith('-')) { positionals.push(argument); continue; }
      if (used.has(argument)) throw new Error(`参数重复 ${argument}`);
      used.add(argument);
      if (argument === '--json') continue;
      if (!allowed[command]?.includes(argument)) throw new Error(`未知参数 ${argument}`);
      const value = rawRest[++index];
      if (!value || value.startsWith('-')) throw new Error(`参数缺少值 ${argument}`);
    }
    rest = positionals;
    const oneTarget = ['init', 'upgrade', 'doctor', 'recover', 'uninstall', 'validate', 'update', 'recover-update', 'verify', 'serve', 'event', 'video-impact'];
    if (oneTarget.includes(command) && rest.length > 1 || ['build', 'status', 'audit', 'impact', 'pack'].includes(command) && rest.length > 0)
      throw new Error('目标或位置参数过多，包含空格的路径请加引号');
    const directory = resolve(rest[0] ?? '.');
    switch (command) {
      case 'init': case 'upgrade': {
        const host = option('--host', 'codex');
        if (host !== 'codex' && host !== 'claude') throw new Error('宿主支持 codex 或 claude');
        result = await (command === 'upgrade' ? upgrade : initialize)(directory, { host }); break;
      }
      case 'doctor': {
        const host = option('--host');
        if (host && host !== 'codex' && host !== 'claude') throw new Error('宿主支持 codex 或 claude');
        result = await doctor(directory, { host: host as 'codex' | 'claude' | undefined }); break;
      }
      case 'recover': result = await recoverInstallation(directory); break;
      case 'uninstall': result = await uninstall(directory); break;
      case 'validate': {
        const validation = await validatePackage(directory);
        result = { status: validation.valid ? 'completed' : 'blocked', diagnostics: validation.diagnostics, entities: validation.entities.size, blocks: validation.blocks.size };
        break;
      }
      case 'run':
        if (rest[0] === 'create') {
          if (option('--source') && option('--remote')) throw new Error('本地来源和远程来源不能同时指定');
          result = option('--remote') ? await createRemoteRun(process.cwd(), option('--remote')!, option('--ref', 'HEAD')!, { intent: option('--intent', 'full') })
            : await createRun(process.cwd(), option('--source') ? resolve(option('--source')!) : await configuredSources(process.cwd()), { intent: option('--intent', 'full') });
        }
        else if (rest[0] === 'resume' && rest[1]) result = await resumeRun(process.cwd(), rest[1]);
        else if (rest[0] === 'submit' && rest[1] && option('--package')) result = await submitRun(process.cwd(), rest[1], resolve(option('--package')!));
        else if (rest[0] === 'publish' && rest[1]) result = await publishRun(process.cwd(), rest[1]);
        else if (rest[0] === 'recover-publish' && rest[1]) result = await recoverPublish(process.cwd(), rest[1]);
        else throw new Error('请指定 run create、resume 或 submit 及其参数');
        break;
      case 'deps':
        if (rest[0] === 'probe') result = await probeDependencies({ python: option('--python') });
        else if (rest[0] === 'prepare' && rest[1] === 'site') result = await prepareSite(process.cwd());
        else if (rest[0] === 'prepare' && rest[1] === 'video') {
          const licenseUse = option('--license-use');
          if (licenseUse && licenseUse !== 'individual-research' && licenseUse !== 'commercial-licensed') throw new Error('使用情境支持 individual-research 或 commercial-licensed');
          result = await prepareRemotion(process.cwd(), { licenseUse: licenseUse as 'individual-research' | 'commercial-licensed' | undefined });
        }
        else if (rest[0] === 'prepare' && rest[1] === 'ego') result = await reuseEgoSkill(process.cwd());
        else if (rest[0] === 'probe-ego') result = await detectEgo();
        else if (rest[0] === 'plan' && rest[1]) result = resolveCapability(rest[1].split(','));
        else throw new Error('支持 deps probe、plan <能力>、prepare site');
        break;
      case 'build':
        if (option('--format', 'html') === 'html') result = await buildSite(process.cwd(), await docsDirectory(), 'html', { audience: option('--audience')?.split(',') });
        else if (option('--format') === 'pdf') result = await buildPdf(process.cwd(), await docsDirectory(), undefined, { audience: option('--audience')?.split(',') });
        else if (option('--format') === 'pptx') {
          if (!option('--course')) throw new Error('课件需要 --course <课程JSON>');
          result = await buildSlides(process.cwd(), await docsDirectory(), JSON.parse(await readFile(resolve(option('--course')!), 'utf8')));
        } else if (option('--format') === 'video') {
          if (!option('--storyboard')) throw new Error('视频需要 --storyboard <分镜JSON>');
          const story = JSON.parse(await readFile(resolve(option('--storyboard')!), 'utf8'));
          if (option('--renderer', 'playwright') === 'remotion') result = await buildRemotionVideo(process.cwd(), await docsDirectory(), story);
          else if (option('--renderer', 'playwright') === 'playwright') result = await buildVideo(process.cwd(), await docsDirectory(), story);
          else throw new Error('视频渲染器支持 remotion 或 playwright');
        } else throw new Error('当前构建支持 html、pdf、pptx、video');
        {
          const rendered = result as RendererResult;
          const course = rendered.publication.course as { audience?: string[] } | undefined;
          const storyboard = option('--storyboard') ? JSON.parse(await readFile(resolve(option('--storyboard')!), 'utf8')) : undefined;
          const audience = option('--audience')?.split(',') ?? course?.audience ?? storyboard?.audience ?? JSON.parse(await readFile(resolve(await docsDirectory(), 'catalog.json'), 'utf8')).roles.map((role: { id: string }) => role.id);
          result = { ...rendered, audience, registration: await recordPublication(await docsDirectory(), process.cwd(), rendered, audience) };
        }
        break;
      case 'pack':
        if (!option('--results') || !option('--output')) throw new Error('离线打包需要 --results <构建结果数组JSON> 和 --output <新目录>');
        result = await packOffline(JSON.parse(await readFile(resolve(option('--results')!), 'utf8')), resolve(option('--output')!));
        break;
      case 'serve': {
        if (!rest[0] || rest[0].startsWith('-')) throw new Error('请指定 build 返回的输出目录');
        const preview = await serveSite(directory);
        result = { status: 'completed', url: preview.url, message: '按 Ctrl+C 结束预览' };
        break;
      }
      case 'verify':
        if (!rest[0]) throw new Error('请提供经过确认的流程 JSON');
        if (option('--runner', 'web') === 'cli') result = await runCliJourney(JSON.parse(await readFile(directory, 'utf8')));
        else if (option('--runner', 'web') === 'http') result = await runHttpJourney(JSON.parse(await readFile(directory, 'utf8')));
        else if (option('--runner', 'web') === 'web') result = await runWebJourney(JSON.parse(await readFile(directory, 'utf8')), resolve(option('--output', '.product-docs/evidence')!));
        else throw new Error('执行器支持 web、cli、http');
        break;
      case 'audit':
        if (!option('--expectations')) throw new Error('请提供独立业务范围 JSON');
        result = await auditPackage(await docsDirectory(), JSON.parse(await readFile(resolve(option('--expectations')!), 'utf8')));
        break;
      case 'impact': {
        const packageDirectory = option('--package') ? resolve(option('--package')!) : undefined;
        if (option('--from-run')) result = await createImpact(process.cwd(), { fromRun: option('--from-run')!, toRun: option('--to-run'), source: option('--source'), packageDirectory });
        else {
          const repository = resolve(option('--repo', '.')!);
          const range = option('--pr') ? await resolvePullRequest(option('--pr')!, repository)
            : option('--commit') ? await resolveGitRange(repository, { commit: option('--commit')! })
            : option('--release-from') && option('--release-to') ? await resolveGitRange(repository, { releaseFrom: option('--release-from')!, releaseTo: option('--release-to')! })
            : option('--from') && option('--to') ? await resolveGitRange(repository, { from: option('--from')!, to: option('--to')! }) : undefined;
          if (!range) throw new Error('请提供 --from-run、--commit、--from/--to、发布范围或 --pr');
          const identity = option('--source-id') ?? await sourceIdentity(process.cwd(), repository);
          if (!/^source_[a-f0-9-]{36}$/.test(identity)) throw new Error('来源编号无效');
          const snapshots = await compareGitRange(repository, range, identity);
          result = { ...await createSnapshotImpact(process.cwd(), snapshots.before, snapshots.after, packageDirectory, range), range };
        }
        break;
      }
      case 'update':
        if (!rest[0]) throw new Error('请指定更新请求 JSON 文件');
        result = await applyUpdate(await docsDirectory(), JSON.parse(await readFile(directory, 'utf8')));
        break;
      case 'recover-update':
        if (!rest[0]) throw new Error('请指定更新事务编号');
        result = await recoverUpdate(await docsDirectory(), rest[0]);
        break;
      case 'status':
        result = await readMaintenance(resolve(await docsDirectory(), 'maintenance.json'));
        break;
      case 'event':
        if (!rest[0]) throw new Error('请提供事件 JSON');
        result = await handleLifecycleEvent(process.cwd(), JSON.parse(await readFile(directory, 'utf8')));
        break;
      case 'hooks': {
        const project = resolve(option('--root', '.')!);
        if (rest[0] === 'install') result = await installCodexHooks(project, { cli_entry: fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../index.ts' : '../index.js', import.meta.url)) });
        else if (rest[0] === 'remove') result = await uninstallCodexHooks(project);
        else if (rest[0] === 'recover') result = await recoverCodexHooks(project);
        else throw new Error('显式 Hook 入口支持 install、remove、recover，信任须由用户在原生 /hooks 中审核');
        break;
      }
      case 'video-impact':
        if (!rest[0] || !option('--changed')) throw new Error('请提供分镜JSON和 --changed <变化编号列表>');
        result = { status: 'completed', scenes: videoAffectedScenes(JSON.parse(await readFile(directory, 'utf8')), option('--changed')!.split(',')) };
        break;
      case 'batch':
        if (rest[0] === 'create' && rest[1]) result = await createBatch(process.cwd(), JSON.parse(await readFile(resolve(rest[1]), 'utf8')));
        else if (rest[0] === 'resume' && rest[1]) result = await resumeBatch(process.cwd(), rest[1]);
        else if (rest[0] === 'report' && rest[1]) result = await batchReport(process.cwd(), rest[1]);
        else if (rest[0] === 'claim' && rest[1] && rest[2]) result = await claimBatchItem(process.cwd(), rest[1], rest[2]);
        else if (rest[0] === 'finish' && rest[1] && rest[2] && rest[3] && rest[4]) result = await finishBatchItem(process.cwd(), rest[1], rest[2], rest[3], JSON.parse(await readFile(resolve(rest[4]), 'utf8')));
        else if (rest[0] === 'merge' && rest[1] && /^\d+$/.test(rest[2] ?? '')) result = await mergeBatchProgress(process.cwd(), rest[1], Number(rest[2]));
        else throw new Error('批次参数不完整，请使用 --help');
        break;
      default: throw new Error(`不支持的命令 ${command}，使用 --help 查看已实现入口`);
    }
    console.log(json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
    if (['blocked', 'failed', 'conflict'].includes((result as { status?: string }).status ?? '')) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ status: 'blocked', code: 'PDOCS_COMMAND_FAILED', message: (error as Error).message }));
    process.exitCode = 1;
  }
}
