import { resolve } from 'node:path';
import { initialize, doctor, recoverInstallation } from '../core/install.ts';
import { validatePackage } from '../schema/index.ts';
import { createRun, resumeRun, submitRun } from '../core/runs.ts';
import { prepareSite, buildSite } from '../adapters/renderers/site.ts';
import { serveSite } from '../adapters/renderers/serve.ts';
import { readFile } from 'node:fs/promises';
import { createImpact } from '../core/impact.ts';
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

export async function run(args: string[]) {
  const [command, ...rest] = args;
  const json = rest.includes('--json');
  const option = (name: string, fallback?: string) => {
    const at = rest.indexOf(name);
    if (at < 0) return fallback;
    const value = rest[at + 1];
    if (!value || value.startsWith('--')) throw new Error(`参数缺少值 ${name}`);
    return value;
  };
  if (!command || command === '--help' || command === 'help') {
    console.log('Product Docs\n用法：pdocs init [目录] | doctor [目录] | recover [目录] | validate <资料目录>\npdocs run create --source <目录> | run resume <编号> | run submit <编号> --package <资料目录>\npdocs deps prepare site | build --package <资料目录> --format html');
    return;
  }
  try {
    let result: unknown;
    const directory = resolve(rest[0] && !rest[0].startsWith('-') ? rest[0] : '.');
    switch (command) {
      case 'init': {
        const host = option('--host', 'codex');
        if (host !== 'codex' && host !== 'claude') throw new Error('宿主支持 codex 或 claude');
        result = await initialize(directory, { host }); break;
      }
      case 'doctor': {
        const host = option('--host');
        if (host && host !== 'codex' && host !== 'claude') throw new Error('宿主支持 codex 或 claude');
        result = await doctor(directory, { host: host as 'codex' | 'claude' | undefined }); break;
      }
      case 'recover': result = await recoverInstallation(directory); break;
      case 'validate': {
        const validation = await validatePackage(directory);
        result = { status: validation.valid ? 'completed' : 'blocked', diagnostics: validation.diagnostics, entities: validation.entities.size, blocks: validation.blocks.size };
        break;
      }
      case 'run':
        if (rest[0] === 'create') result = await createRun(process.cwd(), resolve(option('--source', '.')!));
        else if (rest[0] === 'resume' && rest[1]) result = await resumeRun(process.cwd(), rest[1]);
        else if (rest[0] === 'submit' && rest[1] && option('--package')) result = await submitRun(process.cwd(), rest[1], resolve(option('--package')!));
        else throw new Error('请指定 run create、resume 或 submit 及其参数');
        break;
      case 'deps':
        if (rest[0] === 'probe') result = await probeDependencies({ python: option('--python') });
        else if (rest[0] === 'prepare' && rest[1] === 'site') result = await prepareSite(process.cwd());
        else if (rest[0] === 'plan' && rest[1]) result = resolveCapability(rest[1].split(','));
        else throw new Error('支持 deps probe、plan <能力>、prepare site');
        break;
      case 'build':
        if (option('--format', 'html') === 'html') result = await buildSite(process.cwd(), resolve(option('--package', 'docs/product')!));
        else if (option('--format') === 'pdf') result = await buildPdf(process.cwd(), resolve(option('--package', 'docs/product')!));
        else if (option('--format') === 'pptx') {
          if (!option('--course')) throw new Error('课件需要 --course <课程JSON>');
          result = await buildSlides(process.cwd(), resolve(option('--package', 'docs/product')!), JSON.parse(await readFile(resolve(option('--course')!), 'utf8')));
        } else if (option('--format') === 'video') {
          if (!option('--storyboard')) throw new Error('视频需要 --storyboard <分镜JSON>');
          result = await buildVideo(process.cwd(), resolve(option('--package', 'docs/product')!), JSON.parse(await readFile(resolve(option('--storyboard')!), 'utf8')));
        } else throw new Error('当前构建支持 html、pdf、pptx、video');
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
        result = await auditPackage(resolve(option('--package', 'docs/product')!), JSON.parse(await readFile(resolve(option('--expectations')!), 'utf8')));
        break;
      case 'impact':
        if (!option('--from-run')) throw new Error('当前本地比较需要 --from-run <基线任务>');
        result = await createImpact(process.cwd(), { fromRun: option('--from-run')!, toRun: option('--to-run'), source: option('--source'), packageDirectory: option('--package') ? resolve(option('--package')!) : undefined });
        break;
      case 'update':
        if (!rest[0]) throw new Error('请指定更新请求 JSON 文件');
        result = await applyUpdate(resolve(option('--package', 'docs/product')!), JSON.parse(await readFile(directory, 'utf8')));
        break;
      case 'recover-update':
        if (!rest[0]) throw new Error('请指定更新事务编号');
        result = await recoverUpdate(resolve(option('--package', 'docs/product')!), rest[0]);
        break;
      case 'status':
        result = await readMaintenance(resolve(option('--package', 'docs/product')!, 'maintenance.json'));
        break;
      default: throw new Error(`不支持的命令 ${command}，使用 --help 查看已实现入口`);
    }
    console.log(json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
    if ((result as { status?: string }).status === 'blocked') process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ status: 'blocked', code: 'PDOCS_COMMAND_FAILED', message: (error as Error).message }));
    process.exitCode = 1;
  }
}
