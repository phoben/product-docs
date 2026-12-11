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
import { installCodexHooks, uninstallCodexHooks, recoverCodexHooks, installClaudeHooks, uninstallClaudeHooks, recoverClaudeHooks } from '../adapters/hosts/hook-install.ts';
import { publishRun, recoverPublish } from '../core/publish.ts';
import { recordProgress } from '../core/progress.ts';
import { manageRuntimeCapability } from '../dependencies/runtime.ts';
import { readCheckpoint, recoverCheckpoint, saveCheckpoint, resolveCheckpointReminder } from '../core/checkpoint.ts';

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
    console.log("Product Docs\n项目：init [目录] --host codex | upgrade [目录] | doctor [目录] | recover [目录] | uninstall [目录]\n资料：validate <资料目录> | status --package <资料目录>\n任务：run create --source <本地目录> | run create --remote <Git地址> --ref <版本>\n任务：run resume|publish|recover-publish <编号> | run submit <编号> --package <暂存资料目录>\n维护：impact --from-run <编号> | impact --commit <提交> | impact --from <起点> --to <终点> | impact --pr <地址> --repo <对应仓库>\n维护：progress <依据与事件JSON> | update <更新JSON> | recover-update <事务编号>，以上可加 --package <资料目录>\n审计：audit --package <资料目录> --expectations <独立业务清单JSON>\n执行：verify <流程JSON> --runner web|cli|http\n依赖：deps probe | deps plan <能力> | deps prepare site|ego | deps prepare video --license-use individual-research\n独立环境：deps inspect|upgrade|repair|rollback|uninstall|recover site|video\n成品：build --package <资料目录> --format html|pdf|pptx|video，课件需 --course，视频需 --storyboard\n成品：视频可选 --renderer remotion，网页和PDF可选 --audience <角色编号列表>\n交付：serve <成品目录> | pack --results <构建结果数组JSON> --output <新目录>\n批次：batch create <计划JSON> | batch claim <批次> <项> | batch finish <批次> <项> <token> <结果JSON> | batch resume|report <批次>\n检查点：checkpoint show | checkpoint <建议JSON> | checkpoint recover | checkpoint resolve <建议编号> <解决依据>\n事件：event <事件JSON> | hooks install|remove|recover --root <目录> --host codex|claude，原生Hook信任由用户审核\n关键命令支持 --json。");
    return;
  }
  try {
    let result: unknown;
    const docsDirectory = async () => option('--package') ? resolve(option('--package')!) : documentationDirectory(process.cwd());
    const allowed: Record<string, string[]> = {
      init: ['--host'], upgrade: ['--host'], doctor: ['--host'], recover: [], uninstall: [], validate: [], checkpoint: [],
      run: ['--source', '--remote', '--ref', '--package', '--intent'], deps: ['--python', '--license-use'],
      build: ['--format', '--package', '--course', '--storyboard', '--renderer', '--audience'], pack: ['--results', '--output'], serve: [], verify: ['--runner', '--output'],
      impact: ['--from-run', '--to-run', '--source', '--source-id', '--package', '--repo', '--commit', '--from', '--to', '--pr', '--release-from', '--release-to'], update: ['--package'], progress: ['--package'], 'recover-update': ['--package'], status: ['--package'], audit: ['--package', '--expectations'], batch: [], event: [], 'video-impact': ['--changed'], hooks: ['--root', '--host'],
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
    const subcommandShape: Record<string, { count: number; flags: string[] }> = {
      'run/create': { count: 1, flags: ['--source', '--remote', '--ref', '--intent'] },
      'run/resume': { count: 2, flags: [] }, 'run/submit': { count: 2, flags: ['--package'] },
      'run/publish': { count: 2, flags: [] }, 'run/recover-publish': { count: 2, flags: [] },
      'deps/probe': { count: 1, flags: ['--python'] }, 'deps/probe-ego': { count: 1, flags: [] }, 'deps/plan': { count: 2, flags: [] },
      'deps/prepare/site': { count: 2, flags: [] }, 'deps/prepare/video': { count: 2, flags: ['--license-use'] }, 'deps/prepare/ego': { count: 2, flags: [] },
      'deps/inspect': { count: 2, flags: [] }, 'deps/upgrade': { count: 2, flags: ['--license-use'] },
      'deps/repair': { count: 2, flags: ['--license-use'] }, 'deps/rollback': { count: 2, flags: [] },
      'deps/uninstall': { count: 2, flags: [] }, 'deps/recover': { count: 2, flags: [] },
      'hooks/install': { count: 1, flags: ['--root', '--host'] }, 'hooks/remove': { count: 1, flags: ['--root', '--host'] }, 'hooks/recover': { count: 1, flags: ['--root', '--host'] },
      'batch/create': { count: 2, flags: [] }, 'batch/resume': { count: 2, flags: [] }, 'batch/report': { count: 2, flags: [] },
      'batch/claim': { count: 3, flags: [] }, 'batch/finish': { count: 5, flags: [] }, 'batch/merge': { count: 3, flags: [] },
    };
    const assertFlags = (flags: string[]) => {
      for (const flag of used) if (flag !== '--json' && !flags.includes(flag)) throw new Error(`当前子命令不支持参数 ${flag}`);
    };
    if (['run', 'deps', 'hooks', 'batch'].includes(command)) {
      const key = command === 'deps' && rest[0] === 'prepare' ? `deps/prepare/${rest[1]}` : `${command}/${rest[0]}`;
      const shape = subcommandShape[key];
      if (!shape) throw new Error('子命令无效或不完整，请使用 --help');
      if (rest.length !== shape.count) throw new Error('子命令位置参数不完整或包含多余目标，Hook 项目请使用 --root 明确指定');
      assertFlags(shape.flags);
    }
    if (command === 'run' && rest[0] === 'create' && used.has('--ref') && !used.has('--remote')) throw new Error('--ref 需要明确的 --remote 来源，本地任务请使用固定版本比较入口');
    if (command === 'build') {
      const format = option('--format', 'html');
      const formatFlags: Record<string, string[]> = { html: ['--audience'], pdf: ['--audience'], pptx: ['--course', '--audience'], video: ['--storyboard', '--renderer', '--audience'] };
      if (format && formatFlags[format]) assertFlags(['--format', '--package', ...formatFlags[format]]);
    }
    if (command === 'verify' && option('--runner', 'web') !== 'web') assertFlags(['--runner']);
    if (command === 'impact') {
      if (used.has('--from-run')) assertFlags(['--from-run', '--to-run', '--source', '--package']);
      else {
        assertFlags(['--commit', '--from', '--to', '--release-from', '--release-to', '--pr', '--repo', '--source-id', '--package']);
        const modes = [used.has('--commit'), used.has('--from') || used.has('--to'), used.has('--release-from') || used.has('--release-to'), used.has('--pr')].filter(Boolean).length;
        if (modes !== 1) throw new Error('版本比较需要且只能选择一种来源范围');
        if (used.has('--from') !== used.has('--to') || used.has('--release-from') !== used.has('--release-to')) throw new Error('版本比较范围需要同时指定起点和终点');
      }
    }
    if (command === 'checkpoint' && (rest[0] === 'resolve' ? rest.length !== 3 : rest.length > 1)) throw new Error('检查点参数无效，resolve 需要建议编号和解决依据');
    const oneTarget = ['init', 'upgrade', 'doctor', 'recover', 'uninstall', 'validate', 'update', 'progress', 'recover-update', 'verify', 'serve', 'event', 'video-impact'];
    if (oneTarget.includes(command) && rest.length > 1 || ['build', 'status', 'audit', 'impact', 'pack'].includes(command) && rest.length > 0)
      throw new Error('目标或位置参数过多，包含空格的路径请加引号');
    const directory = resolve(rest[0] ?? '.');
    switch (command) {
      case 'checkpoint':
        result = rest[0] === 'resolve' ? await resolveCheckpointReminder(process.cwd(), rest[1], rest[2])
          : rest[0] === 'recover' ? await recoverCheckpoint(process.cwd())
          : !rest[0] || rest[0] === 'show' ? await readCheckpoint(process.cwd())
          : await saveCheckpoint(process.cwd(), JSON.parse(await readFile(resolve(rest[0]), 'utf8')));
        break;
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
        if (['inspect', 'upgrade', 'repair', 'rollback', 'uninstall', 'recover'].includes(rest[0])) {
          const capability = rest[1] === 'video' || rest[1] === 'remotion' ? 'remotion' : rest[1] === 'site' ? 'site' : undefined;
          if (!capability) throw new Error('独立环境管理支持 site 或 video（Remotion），外部共享依赖不由项目删除');
          const licenseUse = option('--license-use');
          if (licenseUse && (capability !== 'remotion' || !['individual-research', 'commercial-licensed'].includes(licenseUse))) throw new Error('使用情境仅适用于 video，并需明确个人研究或商业许可声明');
          result = await manageRuntimeCapability(process.cwd(), capability, rest[0] as 'inspect' | 'upgrade' | 'repair' | 'rollback' | 'uninstall' | 'recover', { licenseUse: licenseUse as 'individual-research' | 'commercial-licensed' | undefined });
        }
        else if (rest[0] === 'probe') result = await probeDependencies({ python: option('--python') });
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
      case 'progress':
        if (!rest[0]) throw new Error('请指定带依据的进度请求 JSON');
        result = await recordProgress(await docsDirectory(), JSON.parse(await readFile(directory, 'utf8')));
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
        const selected = option('--host', 'codex');
        if (selected !== 'codex' && selected !== 'claude') throw new Error('Hook 宿主仅支持 codex 或 claude');
        const adapter = selected === 'codex' ? { install: installCodexHooks, remove: uninstallCodexHooks, recover: recoverCodexHooks }
          : { install: installClaudeHooks, remove: uninstallClaudeHooks, recover: recoverClaudeHooks };
        if (rest[0] === 'install') result = await adapter.install(project, { cli_entry: fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../index.ts' : '../index.js', import.meta.url)) });
        else if (rest[0] === 'remove') result = await adapter.remove(project);
        else if (rest[0] === 'recover') result = await adapter.recover(project);
        else throw new Error('显式 Hook 入口支持 install、remove、recover，审核与生效按目标宿主的原生规则处理');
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
