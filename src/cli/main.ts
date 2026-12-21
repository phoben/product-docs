import { resolve, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { initialize, doctor, recoverInstallation, uninstall, upgrade, registeredPlatforms, manageProjectHooks } from '../core/install.ts';
import { validatePackage } from '../schema/index.ts';
import { createRun, resumeRun, submitRun, sourceIdentity } from '../core/runs.ts';
import { prepareSite, buildSite } from '../adapters/renderers/site.ts';
import { serveSite } from '../adapters/renderers/serve.ts';
import { readFile } from 'node:fs/promises';
import { createImpact, createSnapshotImpact } from '../core/impact.ts';
import { compareGitRange, resolveGitRange, resolvePullRequest } from '../adapters/sources/git.ts';
import { normalizedDirectories } from '../adapters/sources/selection.ts';
import { applyUpdate, recoverUpdate } from '../core/update.ts';
import { readMaintenance } from '../core/state.ts';
import { runCliJourney } from '../adapters/runners/cli.ts';
import { runHttpJourney } from '../adapters/runners/http.ts';
import { verifyObservation } from '../core/observation.ts';
import { auditPackage } from '../core/audit.ts';
import { probeDependencies, createDependencyLock, resolveCapability } from '../dependencies/index.ts';
import { createBatch, claimBatchItem, finishBatchItem, resumeBatch, batchReport, mergeBatchProgress } from '../core/batches.ts';
import { detectEgo, reuseEgoSkill } from '../dependencies/ego.ts';
import { handleLifecycleEvent } from '../core/events.ts';
import { documentationDirectory, configuredSources, sourceSettings } from '../core/config.ts';
import { createRemoteRun } from '../core/remote-run.ts';
import { recordPublication, packOffline, type RendererResult } from '../core/publications.ts';
import { videoAffectedScenes } from '../core/video-impact.ts';
import { publishRun, recoverPublish } from '../core/publish.ts';
import { recordProgress } from '../core/progress.ts';
import { manageRuntimeCapability } from '../dependencies/runtime.ts';
import { readCheckpoint, recoverCheckpoint, saveCheckpoint, resolveCheckpointReminder } from '../core/checkpoint.ts';
import { canonicalPath, canonicalProjectPath } from '../core/paths.ts';
import { optionalDependencyFile, writeDependencyFile } from '../dependencies/project-lock.ts';
import { safePublicationPath } from '../adapters/renderers/common.ts';
import { readInput } from './inputs.ts';
import { terminalPrompts, initializePrompt, uninstallPrompt, initRequest, uninstallRequest } from './interactive.ts';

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
    console.log(['用法：ontowick <命令>（兼容入口：pdocs）',
      'Product Docs：项目命令使用当前目录，不接受路径参数。接入和任务首查可从当前目录识别项目根。',
      '项目：init（默认仅安装知识核心） | upgrade（更新全部已登记平台） | uninstall（交互多选卸载） | doctor | recover',
      '自动化：init/uninstall --yes 从 .product-docs/inputs/init.json 或 uninstall.json 读取明确选择。',
      '接入：onboard [目标] [--host codex|claude] [--language zh-CN|en] [--yes]，从当前目录识别项目；--yes 确认接入该项目。',
      '用户级发现：discovery install|status|upgrade|remove|recover [--host codex|claude]；修改须 --yes，install --workspace 授权从当前目录识别子项目。',
      '资料：validate | status；资料目录来自当前项目配置。',
      '迁移：migrate plan 只读预检。暂停写入后可执行 migrate apply|recover|rollback <计划编号> --legacy-writers paused。',
      '任务：run create | run resume|submit|publish|recover-publish <编号>',
      'Agent 任务：prepare | context [目标] [--task-id 编号] | finish <编号> [--attempt 提交编号]',
      '可选复核：check-receipt <任务编号> --commit <完整提交号>',
      '只读分题续查：context <目标> [短词1 短词2 …] --read-only [--max-tokens 预算] [--cursor 游标]；已有分题文件可用 --task-id 编号',
      '任务分流：flow status [编号] | flow start|mode|pause|continue|take|interrupt|record|question|ask|answer|notice <编号> | flow close <编号> [--artifacts]',
      '会话复核：review status | review claim <codex|claude> [租约秒数] | review submit <复核编号> <令牌>',
      '分题补查：review status | claim <宿主> <缺口> [租约秒数] | submit <缺口> <令牌>，附加 --task-id 编号。确认候选或人工决定见输入指南。',
      '维护：impact [--artifacts] | progress | update | recover-update <事务编号> | audit',
      '知识维护授权：maintenance authorization status | grant --yes | pause|resume|revoke <当前修订> --yes。',
      '知识维护收尾：maintenance closeout prepare|finish <任务编号> | status [批次编号] | decide <批次编号> --yes。',
      '摘要展示确认：maintenance closeout acknowledge <批次编号> <展示编号> --yes。',
      '知识维护查证：maintenance verification run <批次编号> <请求编号> <codex|claude> | status <批次编号> <请求编号> | candidate <回执编号> | handoff <回执编号>。',
      '已失效授权的查证结账：maintenance verification settle <批次编号> <请求编号> --yes。',
      '授权说明与示例见 docs/知识维护授权.md。',
      '监听：watch 在当前目录前台记录来源文件变化；watch status 查看序号、批次与降级状态。',
      '独立盘点：inventory save <entry|write|candidates|expected|questions> | inventory read <清单类别> <范围> [修订] | inventory audit <范围> [问题集修订]',
      '独立评测：evaluation open|freeze|blind|judge|follow-up|summary|report；publish|flag|revoke 需要 --yes。授权和标准输入格式见 CLI 输入约定。',
      '执行：verify --runner web|cli|http',
      '成品：build --format html|pdf|pptx|video [--renderer remotion] [--audience 角色列表] | serve | pack',
      '通用制品登记：artifact plan <批次> | artifact decide <批次> <approve|reject|skip> <作品编号...> | artifact read <批次> | artifact list | artifact history <登记编号>。见 .product-docs/inputs/README.md。',
      '可选制品连接：produce install | uninstall | preview <批次> | publish <批次>。',
      '查找已登记课件：produce slides-find [标题] [业务名称]。',
      '依赖：deps probe | deps plan <能力> | deps prepare site|ego|video | deps inspect|upgrade|repair|rollback|uninstall|recover site|video',
      '视频许可使用声明：--license-use individual-research 或 commercial-licensed',
      '批次：batch create | batch claim <批次> <项> | batch finish <批次> <项> <token> | batch resume|report <批次> | batch merge <批次> <修订>',
      '检查点：checkpoint show|save|recover | checkpoint resolve <建议编号> <解决依据>',
      '事件：event | hooks install|remove|recover（全部已登记平台，原生信任由用户审核）',
      '知识：knowledge save | knowledge submit | knowledge publish <候选编号> | knowledge recover <候选编号> <resume|discard>',
      '领域调查：knowledge create|prioritize|pause|resume | knowledge claim <宿主> | knowledge renew <范围> <令牌> | knowledge submit <范围> <令牌> | knowledge investigation [范围]',
      '范围审核：knowledge check <范围> | knowledge retry <范围> <问题> | knowledge publish-scope <范围> | knowledge released <范围>',
      '维护候选：knowledge review-maintenance <范围> <查证回执> --yes | knowledge maintenance-status <查证回执>',
      '知识包：knowledge export 从获准选集生成本地 Markdown、结构化条目和版本清单。',
      '证据模式：knowledge evidence-mode 查看当前协议及模式。',
      '开发检查：knowledge quality 读取约定的知识输入，返回当前检查集和补查入口。',
      '查询：knowledge read [对象编号] | knowledge trace <流程编号> | knowledge derive <结论编号> <规则@版本>',
      '检索：overview | search <名称、术语或编号> | rules|roles|flows|glossary [名称或编号] | locate <名称、编号或来源位置>',
      '索引：knowledge rebuild-index；检索可按 --revision 指定知识修订，search/rules/locate 可按业务和记录时点查询规则。',
      '收货判断：rules [名称或编号] --receipt 场景JSON。',
      '流程判断：flows [名称或编号] --operation 场景JSON。',
      '来源影响：locate <来源位置> --impact-from <固定来源任务编号>。',
      '授权选集：select [export] | media <素材编号>，请求和授权格式见 docs/授权知识选集.md。',
      '知识分发：rag export | rag publish | rag release | rag recover | rag impact | rag deploy | rag status | rag pause --yes | rag resume --yes | rag feedback | rag feedback-list | rag feedback-review --yes | rag cleanup --yes，使用已获准的选集和本机 RAGFlow。会话只记录影响，正式发布才分发；反馈默认关闭。',
      '用途与续查：--purpose development|delivery [--role 角色] [--max-tokens 预算] [--cursor 游标]。',
      '回放：knowledge replay <结论编号> [--valid-at 业务时点] [--known-at 记录时点] [--conditions 条件JSON]',
      '阶段回放：knowledge replay <动作编号或名称> <阶段> [--valid-at 业务时点] [--known-at 记录时点] [--conditions 条件JSON]',
      '请求文件统一放在 .product-docs/inputs/，格式见该目录 README.md 或随包 docs/CLI输入约定.md。关键命令支持 --json。'].join('\n'));
    return;
  }
  try {
    if (command === '--version' && rawRest.every(value => value === '--json') && rawRest.length <= 1) {
      const { packageVersion } = await import('../adapters/hosts/discovery.ts');
      const version = await packageVersion();
      console.log(json ? JSON.stringify(version) : `${version.name} ${version.version}`);
      return;
    }
    let result: unknown;
    const root = await canonicalPath(process.cwd());
    const docsDirectory = () => documentationDirectory(root);
    const revisionFlags = ['--revision', '--domain'];
    const timeFlags = ['--valid-at', '--known-at', '--conditions'];
    const answerFlags = ['--purpose', '--role', '--max-tokens', '--cursor'];
    const allowed: Record<string, string[]> = {
      init: ['--yes'], upgrade: [], doctor: [], recover: [], uninstall: ['--yes'], validate: [], checkpoint: [],
      run: ['--intent'], deps: ['--license-use'], migrate: ['--legacy-writers'],
      prepare: ['--task-id'], context: ['--task-id', '--max-tokens', '--cursor', '--read-only', '--format', '--require-evidence-mode'], finish: ['--attempt'],
      'check-receipt': ['--commit'], review: ['--task-id', '--yes'], flow: ['--attempt', '--artifacts'],
      onboard: ['--host', '--language', '--yes'],
      discovery: ['--host', '--workspace', '--yes'],
      build: ['--format', '--renderer', '--audience'], pack: [], serve: [], verify: ['--runner'],
      impact: ['--artifacts'], update: [], progress: [], 'recover-update': [], status: [], audit: [], batch: [], event: [], 'video-impact': ['--changed'], hooks: [],
      knowledge: ['--valid-at', '--known-at', '--conditions', '--yes'], maintenance: ['--yes'],
      overview: ['--revision', ...answerFlags], roles: [...revisionFlags, ...answerFlags],
      flows: [...revisionFlags, ...answerFlags, '--operation'], glossary: [...revisionFlags, ...answerFlags],
      search: [...revisionFlags, ...timeFlags, ...answerFlags], rules: [...revisionFlags, ...timeFlags, ...answerFlags, '--receipt'],
      locate: [...revisionFlags, ...timeFlags, ...answerFlags, '--impact-from'],
      select: [], media: [], rag: ['--yes'], artifact: [], produce: [], evaluation: ['--yes'],
    };
    const positionals: string[] = [], used = new Set<string>();
    for (let index = 0; index < rawRest.length; index++) {
      const argument = rawRest[index];
      if (!argument.startsWith('-')) { positionals.push(argument); continue; }
      if (used.has(argument)) throw new Error(`参数重复 ${argument}`);
      used.add(argument);
      if (argument === '--json') continue;
      if (!allowed[command]?.includes(argument)) throw new Error(`未知参数 ${argument}`);
      if (argument === '--yes' || argument === '--artifacts' || argument === '--workspace' || argument === '--read-only') continue;
      const value = rawRest[++index];
      if (!value || value.startsWith('-')) throw new Error(`参数缺少值 ${argument}`);
    }
    rest = positionals;
    const subcommandShape: Record<string, { count: number; flags: string[] }> = {
      'run/create': { count: 1, flags: ['--intent'] },
      'run/resume': { count: 2, flags: [] }, 'run/submit': { count: 2, flags: [] },
      'run/publish': { count: 2, flags: [] }, 'run/recover-publish': { count: 2, flags: [] },
      'deps/probe': { count: 1, flags: [] }, 'deps/probe-ego': { count: 1, flags: [] }, 'deps/plan': { count: 2, flags: [] },
      'deps/prepare/site': { count: 2, flags: [] }, 'deps/prepare/video': { count: 2, flags: ['--license-use'] }, 'deps/prepare/ego': { count: 2, flags: [] },
      'deps/inspect': { count: 2, flags: [] }, 'deps/upgrade': { count: 2, flags: ['--license-use'] },
      'deps/repair': { count: 2, flags: ['--license-use'] }, 'deps/rollback': { count: 2, flags: [] },
      'deps/uninstall': { count: 2, flags: [] }, 'deps/recover': { count: 2, flags: [] },
      'hooks/install': { count: 1, flags: [] }, 'hooks/remove': { count: 1, flags: [] }, 'hooks/recover': { count: 1, flags: [] },
      'batch/create': { count: 1, flags: [] }, 'batch/resume': { count: 2, flags: [] }, 'batch/report': { count: 2, flags: [] },
      'batch/claim': { count: 3, flags: [] }, 'batch/finish': { count: 4, flags: [] }, 'batch/merge': { count: 3, flags: [] },
    };
    const assertFlags = (flags: string[]) => {
      for (const flag of used) if (flag !== '--json' && !flags.includes(flag)) throw new Error(`当前子命令不支持参数 ${flag}`);
    };
    if (['run', 'deps', 'hooks', 'batch'].includes(command)) {
      const key = command === 'deps' && rest[0] === 'prepare' ? `deps/prepare/${rest[1]}` : `${command}/${rest[0]}`;
      const shape = subcommandShape[key];
      if (!shape) throw new Error('子命令无效或不完整，请使用 --help');
      if (rest.length !== shape.count) throw new Error('子命令参数不完整或包含多余目标；仅支持当前目录，输入文件使用约定位置');
      assertFlags(shape.flags);
    }
    if (command === 'build') {
      const format = option('--format', 'html');
      const formatFlags: Record<string, string[]> = { html: ['--audience'], pdf: ['--audience'], pptx: ['--audience'], video: ['--renderer', '--audience'] };
      if (format && formatFlags[format]) assertFlags(['--format', ...formatFlags[format]]);
    }
    if (command === 'verify' && option('--runner', 'web') !== 'web') assertFlags(['--runner']);
    if (command === 'checkpoint' && (rest[0] === 'resolve' ? rest.length !== 3 : rest.length > 1 || rest.length === 1 && !['show', 'save', 'recover'].includes(rest[0]))) throw new Error('检查点只支持 show、save、recover 或 resolve 编号 依据，不接受路径');
    const noTargets = ['init', 'upgrade', 'doctor', 'recover', 'uninstall', 'validate', 'update', 'progress', 'verify', 'serve', 'event', 'video-impact', 'build', 'status', 'audit', 'impact', 'pack'];
    if (noTargets.includes(command) && rest.length || command === 'recover-update' && rest.length !== 1) throw new Error('不接受路径或多余目标，仅支持当前目录和约定输入文件');
    const directory = root;
    switch (command) {
      case 'evaluation': {
        if (rest.length !== 1) throw new Error('评测命令只接受一个子命令，评测输入使用标准输入');
        const { evaluationCommand } = await import('../core/knowledge/evaluation-run.ts');
        result = await evaluationCommand(root, rest[0], used.has('--yes'));
        break;
      }
      case 'produce': {
        const { productionCommand } = await import('../adapters/production/index.ts');
        result = await productionCommand(root, rest);
        break;
      }
      case 'artifact': {
        const { artifactCommand } = await import('../core/artifacts/registration.ts');
        result = await artifactCommand(root, rest);
        break;
      }
      case 'watch': {
        if (rest.length === 1 && rest[0] === 'status') {
          const { readSourceWatch } = await import('../core/sync/journal.ts');
          result = await readSourceWatch(root);
        } else if (!rest.length) {
          const { watchProject } = await import('../core/sync/watch.ts');
          result = await watchProject(root, value => console.log(json ? JSON.stringify(value) : JSON.stringify(value, null, 2)));
          if ((result as { status: string }).status === 'degraded') process.exitCode = 1;
        } else throw new Error('监听只支持 watch 或 watch status');
        break;
      }
      case 'onboard': {
        const { onboard } = await import('../core/onboard.ts');
        const host = option('--host'), language = option('--language');
        if (rest.length > 1 || rest[0] !== undefined && (!rest[0].trim() || rest[0].trim().length > 512) ||
          host !== undefined && host !== 'codex' && host !== 'claude' ||
          language !== undefined && language !== 'zh-CN' && language !== 'en') throw new Error('接入请求的目标、宿主或语言无效');
        result = await onboard(root, { goal: rest[0], host, language, yes: used.has('--yes') });
        break;
      }
      case 'discovery': {
        const { manageDiscovery } = await import('../adapters/hosts/discovery.ts');
        const { currentHost } = await import('../adapters/hosts/index.ts');
        const { projectDirectory } = await import('../core/onboard.ts');
        const host = option('--host') ?? currentHost();
        const [action] = rest;
        const workspace = used.has('--workspace');
        if (rest.length !== 1 || action !== 'install' && action !== 'upgrade' && action !== 'remove' &&
          action !== 'status' && action !== 'recover' || workspace && action !== 'install') throw new Error('用户级发现操作无效');
        if (host !== 'codex' && host !== 'claude') throw new Error('请确定用户级入口适用的宿主');
        if (action !== 'status' && !used.has('--yes')) throw new Error('修改用户级入口需要明确授权');
        const scope = action !== 'install' ? undefined : { root: workspace ? await canonicalPath(root) : (await projectDirectory(root)).root, workspace };
        result = await manageDiscovery(host, action, scope);
        break;
      }
      case 'prepare': case 'context': case 'finish': {
        const { orchestrateTask } = await import('../core/orchestration/task.ts');
        const { projectDirectory } = await import('../core/onboard.ts');
        const maxTokens = option('--max-tokens'), cursor = option('--cursor'), format = option('--format');
        if (maxTokens !== undefined && !/^[1-9]\d*$/.test(maxTokens)) throw new Error('--max-tokens 须为正整数');
        if (format !== undefined && format !== 'conclusions') throw new Error('分题回执的 --format 仅支持 conclusions');
        const budget = maxTokens !== undefined || cursor !== undefined || format !== undefined
          ? { maxTokens: maxTokens === undefined ? undefined : Number(maxTokens), cursor,
            format: format === 'conclusions' ? 'conclusions' as const : undefined } : undefined;
        const project = (await projectDirectory(root)).root;
        const taskId = option('--task-id');
        const requiredMode = option('--require-evidence-mode');
        if (requiredMode !== undefined) {
          const { evidenceCapabilityRequired, evidenceMode } = await import('../core/orchestration/evidence-mode.ts');
          if (requiredMode !== 'strict' || evidenceMode() !== 'strict') {
            result = evidenceCapabilityRequired;
            break;
          }
        }
        const policy = process.env.ONTOWICK_QUERY_POLICY_FILE;
        if (command === 'context' && policy !== undefined) {
          if (!taskId || rest.length !== 1) throw new Error('授权分题查询须提供任务编号及目标');
          const { fileQueryPolicy } = await import('../core/query/policy.ts');
          const { readTaskContext } = await import('../core/orchestration/task-context.ts');
          const { digest } = await import('../schema/knowledge.ts');
          const host = await fileQueryPolicy(project, policy).catch(() => undefined);
          result = host ? await readTaskContext(project, { taskId, goal: rest[0], ...budget }, host)
            : { status: 'blocked', code: 'TASK_AUTHORIZATION_REQUIRED' };
          if (host && digest(host) !== digest(await fileQueryPolicy(project, policy).catch(() => undefined) ?? null)) {
            result = { status: 'blocked', code: 'TASK_AUTHORIZATION_REQUIRED' };
          }
        } else {
          result = await orchestrateTask(project, command, rest, taskId, option('--attempt'), budget, used.has('--read-only'));
        }
        break;
      }
      case 'check-receipt': {
        const { checkTaskReceipt } = await import('../core/orchestration/task-receipt-check.ts');
        result = await checkTaskReceipt(root, rest.length === 1 ? rest[0] : undefined, option('--commit'));
        break;
      }
      case 'review': {
        const taskId = option('--task-id');
        if (taskId !== undefined) {
          const { projectDirectory } = await import('../core/onboard.ts');
          const { taskReviewCommand } = await import('../core/orchestration/task-review.ts');
          result = await taskReviewCommand((await projectDirectory(root)).root, taskId, rest, used.has('--yes'));
          break;
        }
        if (used.has('--yes')) throw new Error('复核确认须指定 --task-id');
        const { reviewCommand } = await import('../core/orchestration/review.ts');
        result = await reviewCommand(root, rest);
        break;
      }
      case 'flow': {
        const { flowCommand } = await import('../core/orchestration/flow.ts');
        const { projectDirectory } = await import('../core/onboard.ts');
        result = await flowCommand((await projectDirectory(root)).root, rest, option('--attempt'), used.has('--artifacts'));
        break;
      }
      case 'select': case 'media': {
        if (command === 'select' ? rest.length > 1 || rest.length === 1 && rest[0] !== 'export' : rest.length !== 1) {
          throw new Error('请使用 select [export] 或 media <素材编号>');
        }
        const { runSelection } = await import('../core/selection/index.ts');
        result = await runSelection(root, command === 'media' ? { media: rest[0] } : { export: rest[0] === 'export' });
        break;
      }
      case 'rag': {
        if (rest[0] === 'cleanup') {
          if (rest.length !== 1 || !used.has('--yes')) throw new Error('请使用 rag cleanup --yes');
          const { cleanupRag } = await import('../core/rag/ragflow.ts');
          result = await cleanupRag(root);
          break;
        }
        if (rest[0] === 'pause' || rest[0] === 'resume' || rest[0] === 'feedback-review') {
          if (rest.length !== 1 || !used.has('--yes')) throw new Error(`请使用 rag ${rest[0]} --yes`);
          if (rest[0] === 'pause') {
            const { pauseRagDistribution } = await import('../core/rag/release-flow.ts');
            result = await pauseRagDistribution(root);
          } else if (rest[0] === 'resume') {
            const { resumeRagDistribution } = await import('../core/rag/release-flow.ts');
            result = await resumeRagDistribution(root);
          } else {
            const { reviewRagFeedback } = await import('../core/rag/feedback.ts');
            result = await reviewRagFeedback(root, await readInput('rag-feedback-review'));
          }
          break;
        }
        if (rest.length !== 1 || !['export', 'publish', 'deploy', 'status', 'release', 'recover', 'impact', 'feedback', 'feedback-list'].includes(rest[0])) {
          throw new Error('请使用 rag export | rag publish | rag release | rag recover | rag impact | rag deploy | rag status | rag pause --yes | rag resume --yes | rag feedback | rag feedback-list | rag feedback-review --yes | rag cleanup --yes');
        }
        if (used.has('--yes')) throw new Error('rag export、publish、release、recover、impact、deploy、status、feedback 和 feedback-list 不接受 --yes');
        if (rest[0] === 'export') {
          const { exportRag } = await import('../core/rag/distribution.ts');
          result = await exportRag(root);
        } else if (rest[0] === 'status') {
          const { ragReleaseStatus } = await import('../core/rag/release-flow.ts');
          result = await ragReleaseStatus(root);
        } else if (rest[0] === 'deploy') {
          const { deployRag } = await import('../core/rag/deployment.ts');
          result = await deployRag(root);
        } else if (rest[0] === 'release') {
          const { releaseRag } = await import('../core/rag/release-flow.ts');
          result = await releaseRag(root);
        } else if (rest[0] === 'recover') {
          const { recoverRagRelease } = await import('../core/rag/release-flow.ts');
          result = await recoverRagRelease(root);
        } else if (rest[0] === 'impact') {
          const { recordRagImpact } = await import('../core/rag/release-flow.ts');
          result = await recordRagImpact(root);
        } else if (rest[0] === 'feedback') {
          const { submitRagFeedback } = await import('../core/rag/feedback.ts');
          result = await submitRagFeedback(root, await readInput('rag-feedback'));
        } else if (rest[0] === 'feedback-list') {
          const { listRagFeedback } = await import('../core/rag/feedback.ts');
          result = await listRagFeedback(root);
        } else {
          const { publishRag } = await import('../core/rag/ragflow.ts');
          result = await publishRag(root);
        }
        break;
      }
      case 'migrate': {
        if (rest.length === 1 && rest[0] === 'plan') {
          assertFlags([]);
          const { planMigration } = await import('../core/migration/plan.ts');
          result = await planMigration(root);
        } else if (rest.length === 2 && rest[0] === 'apply') {
          const { applyMigration } = await import('../core/migration/apply.ts');
          result = await applyMigration(root, rest[1], option('--legacy-writers'));
        } else if (rest.length === 2 && (rest[0] === 'recover' || rest[0] === 'rollback')) {
          const { recoverMigration } = await import('../core/migration/recover.ts');
          result = await recoverMigration(root, rest[1], rest[0], option('--legacy-writers'));
        } else throw new Error('请使用 migrate plan 或 migrate apply|recover|rollback <计划编号>，只读取当前项目位置');
        break;
      }
      case 'inventory': {
        const { saveInventory, readInventory, auditInventory } = await import('../core/inventory.ts');
        if (rest[0] === 'save' && rest.length === 2) result = await saveInventory(root, rest[1], await readInput('inventory'));
        else if (rest[0] === 'read' && (rest.length === 3 || rest.length === 4)) result = await readInventory(root, rest[1], rest[2], rest[3]);
        else if (rest[0] === 'audit' && (rest.length === 2 || rest.length === 3)) result = await auditInventory(root, rest[1], await readInput('knowledge'), rest[2]);
        else throw new Error('请按 --help 指定独立盘点命令、范围和修订');
        break;
      }
      case 'maintenance': {
        const [subject, action, revision] = rest;
        if (subject === 'closeout') {
          const { maintenanceCloseoutCommand } = await import('../core/maintenance/closeout.ts');
          result = await maintenanceCloseoutCommand(root, rest.slice(1), used.has('--yes'), readInput);
          break;
        }
        if (subject === 'verification') {
          const { maintenanceVerificationCommand } = await import('../core/maintenance/verification.ts');
          result = await maintenanceVerificationCommand(root, rest.slice(1), used.has('--yes'));
          break;
        }
        const { readMaintenanceAuthorization, grantMaintenanceAuthorization, changeMaintenanceAuthorization } =
          await import('../core/maintenance/authorization.ts');
        if (subject !== 'authorization') throw new Error('请使用 maintenance authorization 查看管理入口。');
        if (rest.length === 2 && action === 'status' && !used.has('--yes')) {
          result = await readMaintenanceAuthorization(root);
        } else if (rest.length === 2 && action === 'grant') {
          if (!used.has('--yes')) throw new Error('请核对授权请求并使用 --yes 明确确认。');
          result = await grantMaintenanceAuthorization(root, await readInput('maintenance-authorization'));
        } else if (rest.length === 3 && (action === 'pause' || action === 'resume' || action === 'revoke')
          && /^[1-9]\d*$/.test(revision)) {
          if (!used.has('--yes')) throw new Error('请核对当前授权修订并使用 --yes 明确确认。');
          result = await changeMaintenanceAuthorization(root, action, Number(revision));
        } else throw new Error('知识维护授权参数不完整，请查看 --help。');
        break;
      }
      case 'knowledge': {
        if (rest[0] === 'export') {
          if (rest.length !== 1) throw new Error('请使用 knowledge export');
          assertFlags([]);
          const { exportKnowledge } = await import('../core/rag/distribution.ts');
          result = await exportKnowledge(root);
          break;
        }
        const { readKnowledge, saveKnowledge, submitKnowledge, recoverKnowledge, replayKnowledge } = await import('../core/knowledge/store.ts');
        if (rest[0] !== 'replay') assertFlags(rest[0] === 'review-maintenance' ? ['--yes'] : []);
        else assertFlags(['--valid-at', '--known-at', '--conditions']);
        if (rest[0] === 'review-maintenance' && !used.has('--yes')) throw new Error('请由可信审核人核对固定审核输入，并使用 --yes 确认。');
        if (rest[0] === 'evidence-mode' && rest.length === 1) {
          const { evidenceCapabilities } = await import('../core/orchestration/evidence-mode.ts');
          result = evidenceCapabilities();
        } else if (['create', 'prioritize', 'pause', 'resume', 'claim', 'renew', 'investigation', 'check', 'retry', 'publish-scope', 'released',
          'review-maintenance', 'maintenance-status'].includes(rest[0]) || rest[0] === 'submit' && rest.length === 3) {
          const { investigate } = await import('../core/knowledge/investigation.ts');
          result = await investigate(root, rest, readInput);
        } else if (rest[0] === 'replay' && (rest.length === 2 || rest.length === 3)) {
          const now = new Date().toISOString();
          const conditions = option('--conditions');
          const request = {
            valid_at: option('--valid-at', now)!, known_at: option('--known-at', now)!,
            conditions: conditions === undefined ? undefined : JSON.parse(conditions),
          };
          if (rest.length === 2) result = await replayKnowledge(root, rest[1], request);
          else {
            const { replayPhase } = await import('../core/knowledge/phase-replay.ts');
            result = await replayPhase(root, rest[1], rest[2], request);
          }
        } else if (rest[0] === 'save' && rest.length === 1) result = await saveKnowledge(root, await readInput('knowledge'));
        else if (rest[0] === 'quality' && rest.length === 1) {
          const { checkKnowledgeQuality } = await import('../core/knowledge/quality.ts');
          result = await checkKnowledgeQuality(root, await readInput('knowledge'), 'development');
        } else if (rest[0] === 'submit' && rest.length === 1) result = await submitKnowledge(root, await readInput('knowledge'));
        else if (rest[0] === 'publish' && rest.length === 2) result = await recoverKnowledge(root, rest[1], 'publish');
        else if (rest[0] === 'recover' && rest.length === 3 && ['resume', 'discard'].includes(rest[2])) {
          result = await recoverKnowledge(root, rest[1], rest[2] === 'discard' ? 'discard' : 'publish');
        }
        else if (rest[0] === 'read' && rest.length <= 2) result = await readKnowledge(root, rest[1]);
        else if (rest[0] === 'trace' && rest.length === 2) result = await readKnowledge(root, rest[1], { trace: await readInput('knowledge-trace') });
        else if (rest[0] === 'derive' && rest.length === 3) {
          const { deriveKnowledge } = await import('../core/knowledge/inference.ts');
          result = await deriveKnowledge(root, rest[1], rest[2]);
        } else if (rest[0] === 'rebuild-index' && rest.length === 1) {
          const { rebuildQueryIndex } = await import('../core/query/index.ts');
          result = await rebuildQueryIndex(root);
        } else throw new Error('请按 --help 指定知识命令及编号');
        break;
      }
      case 'overview':
      case 'search':
      case 'locate':
      case 'rules':
      case 'roles':
      case 'flows':
      case 'glossary': {
        const count = command === 'overview' ? 0 : 1;
        const text = rest[0]?.trim();
        if (rest.length > count || (command === 'search' || command === 'locate') && !text || rest.length && !text) {
          throw new Error('请使用 --help 查看检索命令和检索词用法');
        }
        const revision = option('--revision');
        if (revision !== undefined && (!/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision)))) {
          throw new Error('--revision 须为正整数知识修订号');
        }
        const validAt = option('--valid-at'), knownAt = option('--known-at'), conditions = option('--conditions');
        const purpose = option('--purpose'), maxTokens = option('--max-tokens'), cursor = option('--cursor');
        const receipt = option('--receipt'), operation = option('--operation');
        if (purpose !== undefined && purpose !== 'development' && purpose !== 'delivery') throw new Error('查询用途须为 development 或 delivery');
        if (maxTokens !== undefined && !/^[1-9]\d*$/.test(maxTokens)) throw new Error('--max-tokens 须为正整数');
        if ((maxTokens || cursor) && Boolean(validAt) !== Boolean(knownAt)) throw new Error('历史续查须同时固定业务时点和记录时点');
        if (revision && (validAt || knownAt || conditions)) throw new Error('请在固定知识修订和双时间查询中选择一种');
        if (conditions && !validAt && !knownAt) throw new Error('--conditions 须与历史时点一起使用');
        const now = new Date().toISOString();
        const { queryLocalKnowledge } = await import('../core/query/index.ts');
        const kinds: Record<string, string> = { rules: 'claim', roles: 'role', flows: 'workflow', glossary: 'term' };
        const scenario = (value?: string) => {
          if (value === undefined) return;
          try { return JSON.parse(value); }
          catch { return null; }
        };
        result = await queryLocalKnowledge(root, {
          text, kind: kinds[command], domain: option('--domain'), overview: command === 'overview', locate: command === 'locate',
          purpose, role: option('--role'), maxTokens: maxTokens === undefined ? undefined : Number(maxTokens), cursor,
          receipt: scenario(receipt), operation: scenario(operation), impactFrom: option('--impact-from'),
          revision: revision === undefined ? undefined : Number(revision),
          time: validAt || knownAt ? { valid_at: validAt ?? now, known_at: knownAt ?? now,
            conditions: conditions === undefined ? undefined : JSON.parse(conditions) } : undefined,
        });
        break;
      }
      case 'checkpoint':
        result = rest[0] === 'resolve' ? await resolveCheckpointReminder(process.cwd(), rest[1], rest[2])
          : rest[0] === 'recover' ? await recoverCheckpoint(process.cwd())
          : !rest[0] || rest[0] === 'show' ? await readCheckpoint(root)
          : await saveCheckpoint(root, await readInput('checkpoint'));
        break;
      case 'init': case 'uninstall': {
        let selection;
        if (used.has('--yes')) selection = command === 'init' ? initRequest(await readInput('init')) : uninstallRequest(await readInput('uninstall'));
        else {
          const prompts = terminalPrompts();
          try { selection = command === 'init' ? await initializePrompt(root, prompts) : await uninstallPrompt(root, prompts); }
          catch (error) { if ((error as Error).name !== 'AbortError') throw error; }
          finally { prompts.close(); }
        }
        result = !selection ? { status: 'cancelled', message: '已取消，项目资产未改动' }
          : command === 'init' ? await initialize(root, selection as import('../core/install.ts').InitializeOptions)
          : await uninstall(root, { hosts: selection as import('../adapters/hosts/index.ts').HostName[] });
        break;
      }
      case 'upgrade': result = await upgrade(root); break;
      case 'doctor': result = { ...await doctor(root), registered_platforms: await registeredPlatforms(root) }; break;
      case 'recover': result = await recoverInstallation(directory); break;
      case 'validate': {
        const validation = await validatePackage(await docsDirectory());
        result = { status: validation.valid ? 'completed' : 'blocked', diagnostics: validation.diagnostics, entities: validation.entities.size, blocks: validation.blocks.size };
        break;
      }
      case 'run':
        if (rest[0] === 'create') {
          const remote = await readInput('remote', true);
          if (remote !== undefined && (!remote || typeof remote !== 'object' || Array.isArray(remote) || Object.keys(remote).some(key => !['remote', 'ref', 'include_directories'].includes(key)) || typeof remote.remote !== 'string' || !remote.remote || typeof remote.ref !== 'string' || !remote.ref)) throw new Error('remote.json 需要明确 remote 地址和 ref 版本');
          result = remote !== undefined ? await createRemoteRun(root, remote.remote, remote.ref, { intent: option('--intent', 'full'),
            includeDirectories: remote.include_directories === undefined ? [] : normalizedDirectories(remote.include_directories) })
            : await createRun(root, await configuredSources(root), { intent: option('--intent', 'full') });
        }
        else if (rest[0] === 'resume' && rest[1]) result = await resumeRun(process.cwd(), rest[1]);
        else if (rest[0] === 'submit' && rest[1]) { const task = await (await import('../core/runs.ts')).readRun(root, rest[1]); result = await submitRun(root, rest[1], task.task.allowed_output); }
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
        else if (rest[0] === 'probe') result = await probeDependencies();
        else if (rest[0] === 'prepare' && rest[1] === 'site') result = await prepareSite(process.cwd());
        else if (rest[0] === 'prepare' && rest[1] === 'video') {
          const licenseUse = option('--license-use');
          if (licenseUse && licenseUse !== 'individual-research' && licenseUse !== 'commercial-licensed') throw new Error('使用情境支持 individual-research 或 commercial-licensed');
          const { prepareRemotion } = await import('../dependencies/remotion.ts');
          result = await prepareRemotion(process.cwd(), { licenseUse: licenseUse as 'individual-research' | 'commercial-licensed' | undefined });
        }
        else if (rest[0] === 'prepare' && rest[1] === 'ego') result = await reuseEgoSkill(process.cwd());
        else if (rest[0] === 'probe-ego') result = await detectEgo();
        else if (rest[0] === 'plan' && rest[1]) result = resolveCapability(rest[1].split(','));
        else throw new Error('支持 deps probe、plan <能力>、prepare site');
        break;
      case 'build':
        if (option('--format', 'html') === 'html') result = await buildSite(process.cwd(), await docsDirectory(), 'html', { audience: option('--audience')?.split(',') });
        else if (option('--format') === 'pdf') {
          const { buildPdf } = await import('../adapters/renderers/pdf.ts');
          result = await buildPdf(process.cwd(), await docsDirectory(), undefined, { audience: option('--audience')?.split(',') });
        }
        else if (option('--format') === 'pptx') {
          const { buildSlides } = await import('../adapters/renderers/slides.ts');
          result = await buildSlides(root, await docsDirectory(), await readInput('course'));
        } else if (option('--format') === 'video') {
          const story = await readInput('storyboard');
          if (option('--renderer', 'playwright') === 'remotion') {
            const { buildRemotionVideo } = await import('../adapters/renderers/remotion.ts');
            result = await buildRemotionVideo(process.cwd(), await docsDirectory(), story);
          } else if (option('--renderer', 'playwright') === 'playwright') {
            const { buildVideo } = await import('../adapters/renderers/video.ts');
            result = await buildVideo(process.cwd(), await docsDirectory(), story);
          }
          else throw new Error('视频渲染器支持 remotion 或 playwright');
        } else throw new Error('当前构建支持 html、pdf、pptx、video');
        {
          const rendered = result as RendererResult;
          const course = rendered.publication.course as { audience?: string[] } | undefined;
          const storyboard = option('--format') === 'video' ? await readInput('storyboard') : undefined;
          const audience = option('--audience')?.split(',') ?? course?.audience ?? storyboard?.audience ?? JSON.parse(await readFile(resolve(await docsDirectory(), 'catalog.json'), 'utf8')).roles.map((role: { id: string }) => role.id);
          result = { ...rendered, audience, registration: await recordPublication(await docsDirectory(), process.cwd(), rendered, audience) };
          if (option('--format', 'html') === 'html') {
            const file = '.product-docs/last-html.json';
            const before = await optionalDependencyFile(root, file);
            const output = await safePublicationPath(root, rendered.output);
            await writeDependencyFile(root, file, JSON.stringify({ output: relative(root, output) }) + '\n', before);
          }
        }
        break;
      case 'pack': {
        const results = await readInput('pack');
        if (!Array.isArray(results) || !results.length) throw new Error('pack.json 必须是已完成构建结果的非空数组');
        for (const value of results) {
          if (!value || typeof value.output !== 'string' || !value.output) throw new Error('离线成品缺少有效输出位置');
          value.output = await safePublicationPath(root, resolve(root, value.output));
        }
        result = await packOffline(results, await canonicalProjectPath(root, `build/product-docs/offline/${randomUUID()}`));
        break;
      }
      case 'serve': {
        const metadata = await optionalDependencyFile(root, '.product-docs/last-html.json');
        if (metadata === null) throw new Error('当前项目尚无网页预览，请先运行 pdocs build --format html');
        const value = JSON.parse(metadata);
        if (typeof value?.output !== 'string' || !value.output) throw new Error('网页预览记录无效，请重新构建');
        const preview = await serveSite(await safePublicationPath(root, resolve(root, value.output)));
        result = { status: 'completed', url: preview.url, message: '按 Ctrl+C 结束预览' };
        break;
      }
      case 'verify': {
        const runner = option('--runner', 'web')!;
        const input = await readInput('verify');
        if (input && Object.hasOwn(input, 'target')) result = await verifyObservation(root, runner, input);
        else if (runner === 'cli') result = await runCliJourney(input);
        else if (runner === 'http') result = await runHttpJourney(input);
        else if (runner === 'web') {
          const { runWebJourney } = await import('../adapters/runners/web.ts');
          result = await runWebJourney(input, await canonicalProjectPath(root, '.product-docs/evidence'));
        }
        else throw new Error('执行器支持 web、cli、http');
        break;
      }
      case 'audit':
        result = await auditPackage(await docsDirectory(), await readInput('audit'));
        break;
      case 'impact': {
        if (used.has('--artifacts')) {
          const { artifactImpact } = await import('../core/artifacts/references.ts');
          result = await artifactImpact(root);
          break;
        }
        const request = await readInput('impact');
        if (!request || typeof request !== 'object' || Array.isArray(request) || Object.entries(request).some(([key, value]) => !['from_run', 'to_run', 'source_id', 'commit', 'from', 'to', 'release_from', 'release_to', 'pr', 'repo'].includes(key) || typeof value !== 'string' || !value.trim())) throw new Error('impact.json 请求字段无效');
        const modes = [!!request.from_run, !!request.commit, request.from !== undefined || request.to !== undefined, request.release_from !== undefined || request.release_to !== undefined, !!request.pr].filter(Boolean).length;
        if (modes !== 1 || (request.from !== undefined) !== (request.to !== undefined) || (request.release_from !== undefined) !== (request.release_to !== undefined)) throw new Error('影响分析需要且只能选择一种完整版本范围');
        if (request.from_run ? Object.keys(request).some(key => !['from_run', 'to_run'].includes(key)) : request.to_run !== undefined) throw new Error('任务比较与Git范围参数不能混用');
        const packageDirectory = await docsDirectory();
        if (request.from_run) result = await createImpact(root, { fromRun: request.from_run, toRun: request.to_run, packageDirectory });
        else {
          const sources = await configuredSources(root);
          let repository = sources[0];
          if (request.repo !== undefined) {
            const identities = await Promise.all(sources.map(async path => ({ path, id: await sourceIdentity(root, path) })));
            const selected = identities.find(item => item.id === request.repo);
            if (!selected) throw new Error('影响分析 repo 必须是当前项目已配置的来源编号');
            repository = selected.path;
          }
          const range = request.pr ? await resolvePullRequest(request.pr, repository)
            : request.commit ? await resolveGitRange(repository, { commit: request.commit })
            : request.release_from && request.release_to ? await resolveGitRange(repository, { releaseFrom: request.release_from, releaseTo: request.release_to })
            : request.from && request.to ? await resolveGitRange(repository, { from: request.from, to: request.to }) : undefined;
          if (!range) throw new Error('请提供 --from-run、--commit、--from/--to、发布范围或 --pr');
          const identity = request.source_id ?? await sourceIdentity(root, repository);
          if (!/^source_[a-f0-9-]{36}$/.test(identity)) throw new Error('来源编号无效');
          const settings = await sourceSettings(root);
          const snapshots = await compareGitRange(repository, range, identity, { excludeDirectories: [packageDirectory],
            includeDirectories: settings.find(item => item.path === repository)?.includeDirectories });
          result = { ...await createSnapshotImpact(process.cwd(), snapshots.before, snapshots.after, packageDirectory, range, snapshots.pr_base), range };
        }
        break;
      }
      case 'update':
        result = await applyUpdate(await docsDirectory(), await readInput('update'));
        break;
      case 'progress':
        result = await recordProgress(await docsDirectory(), await readInput('progress'));
        break;
      case 'recover-update':
        if (!rest[0]) throw new Error('请指定更新事务编号');
        result = await recoverUpdate(await docsDirectory(), rest[0]);
        break;
      case 'status':
        result = await readMaintenance(resolve(await docsDirectory(), 'maintenance.json'));
        break;
      case 'event':
        result = await handleLifecycleEvent(root, await readInput('event'));
        break;
      case 'hooks': {
        result = await manageProjectHooks(root, rest[0] as 'install' | 'remove' | 'recover'); break;
      }
      case 'video-impact':
        if (!option('--changed')) throw new Error('请提供 --changed <变化编号列表>');
        result = { status: 'completed', scenes: videoAffectedScenes(await readInput('storyboard'), option('--changed')!.split(',')) };
        break;
      case 'batch':
        if (rest[0] === 'create') result = await createBatch(root, await readInput('batch'));
        else if (rest[0] === 'resume' && rest[1]) result = await resumeBatch(process.cwd(), rest[1]);
        else if (rest[0] === 'report' && rest[1]) result = await batchReport(process.cwd(), rest[1]);
        else if (rest[0] === 'claim' && rest[1] && rest[2]) result = await claimBatchItem(process.cwd(), rest[1], rest[2]);
        else if (rest[0] === 'finish' && rest[1] && rest[2] && rest[3]) result = await finishBatchItem(root, rest[1], rest[2], rest[3], await readInput('batch-result'));
        else if (rest[0] === 'merge' && rest[1] && /^\d+$/.test(rest[2] ?? '')) result = await mergeBatchProgress(process.cwd(), rest[1], Number(rest[2]));
        else throw new Error('批次参数不完整，请使用 --help');
        break;
      default: throw new Error(`不支持的命令 ${command}，使用 --help 查看已实现入口`);
    }
    if (!json && ['init', 'upgrade', 'uninstall'].includes(command)) {
      const value = result as { message?: string; registered_platforms?: string[]; updated_platforms?: string[]; removed_platforms?: string[]; hooks_review_required?: string[]; retained?: string[] };
      const names = (values: string[]) => values.map(name => name === 'claude' ? 'Claude Code' : 'Codex').join('、');
      console.log(value.message);
      if (value.updated_platforms?.length) console.log(`已更新平台：${names(value.updated_platforms)}`);
      if (value.removed_platforms?.length) console.log(`已卸载平台：${names(value.removed_platforms)}`);
      if (value.registered_platforms) console.log(`当前已登记平台：${names(value.registered_platforms) || '无'}`);
      if (value.hooks_review_required?.length) console.log(`请在 ${names(value.hooks_review_required)} 中按原生规则审核新的 Hook 定义。`);
      if (value.retained?.length) console.log(`已保留用户修改：\n${value.retained.join('\n')}`);
    } else if (command === 'inventory' && rest[0] === 'audit' && !json) {
      console.log(JSON.stringify(result, (key, value: unknown) => key === 'ratio' && value === null ? '未定义' : value, 2));
    } else console.log(json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
    if (['blocked', 'failed', 'conflict'].includes((result as { status?: string }).status ?? '')) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ status: 'blocked', code: 'PDOCS_COMMAND_FAILED', message: (error as Error).message }));
    process.exitCode = 1;
  }
}
