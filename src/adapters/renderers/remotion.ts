import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validatePackage } from '../../schema/index.ts';
import { rawRemotionRuntimePath, resolveRemotionLicenseUse, probeInstalledRemotionEnvironment } from '../../dependencies/remotion.ts';
import { resolveRuntimeProject } from '../../dependencies/runtime.ts';
import { plainMarkdown, publicationDirectory, webVttText } from './common.ts';
import { canonicalProjectPath } from '../../core/paths.ts';
import type { Storyboard } from './video.ts';

const execute = promisify(execFile);
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const frameRate = 30;
const composition = `import React from 'react';
import {AbsoluteFill,Composition,Img,Series,getInputProps,registerRoot} from 'remotion';
const Film=({title,scenes})=><AbsoluteFill style={{backgroundColor:'#f3f5f8',fontFamily:'Microsoft YaHei, sans-serif',color:'#172333'}}><Series>{scenes.map((scene,index)=><Series.Sequence key={index} name={'步骤'+(index+1)} durationInFrames={scene.frames}><AbsoluteFill><h1 style={{fontSize:30,margin:'22px 40px'}}>{title}</h1><Img src={scene.image} style={{position:'absolute',top:90,left:40,width:1200,height:470,objectFit:'contain'}}/><div style={{position:'absolute',bottom:0,left:0,right:0,minHeight:100,padding:'18px 40px',fontSize:24,whiteSpace:'pre-line',backgroundColor:'white'}}>{scene.caption}</div></AbsoluteFill></Series.Sequence>)}</Series></AbsoluteFill>;
const Root=()=>{const props=getInputProps();return <Composition id="ProductDocs" component={Film} fps={30} width={1280} height={720} durationInFrames={props.scenes.reduce((sum,scene)=>sum+scene.frames,0)} defaultProps={props}/>;};
registerRoot(Root);
`;
const renderer = `import {createRequire} from 'node:module';
import {join,dirname} from 'node:path';
import {readFile} from 'node:fs/promises';
const [runtime,entry,propsFile,output,browserExecutable,licenseUse]=process.argv.slice(2);
const sdk=createRequire(join(runtime,'package.json'));
const {bundle}=sdk('@remotion/bundler');
const {selectComposition,renderMedia}=sdk('@remotion/renderer');
const inputProps=JSON.parse(await readFile(propsFile,'utf8'));
const job=dirname(entry);
const aliases=Object.fromEntries(['react','react-dom','remotion'].map(name=>[name,join(runtime,'node_modules',name)]));
const serveUrl=await bundle({entryPoint:entry,rootDir:job,outDir:join(job,'bundle'),enableCaching:false,webpackOverride:config=>({...config,cache:false,resolve:{...config.resolve,alias:{...config.resolve?.alias,...aliases}}})});
const browserOptions={browserExecutable};
const composition=await selectComposition({serveUrl,id:'ProductDocs',inputProps,...browserOptions});
const licenseOptions=licenseUse==='individual-research'?{licenseKey:'free-license'}:{};
await renderMedia({serveUrl,composition,inputProps,codec:'h264',outputLocation:output,concurrency:1,logLevel:'error',isProduction:false,...licenseOptions,...browserOptions});
console.log(JSON.stringify({frames:composition.durationInFrames,fps:composition.fps,width:composition.width,height:composition.height}));
`;
function vttTime(frame: number) { return new Date(frame / frameRate * 1000).toISOString().slice(11, 23); }

export async function buildRemotionVideo(project: string, packageDirectory: string, storyboard: Storyboard, options: { browserExecutable?: string } = {}) {
  if (storyboard.schema_version !== '1.0' || !storyboard.title || !storyboard.audience?.length || !storyboard.scenes?.length || storyboard.scenes.length > 100) throw new Error('Remotion 分镜需要版本、标题、受众和1至100个场景');
  const checked = await validatePackage(packageDirectory);
  if (!checked.valid) throw new Error('资料校验失败，不能制作 Remotion 视频');
  const { root: runtimeProject, recovery } = await resolveRuntimeProject(project, 'remotion');
  const runtime = await rawRemotionRuntimePath(runtimeProject);
  let prepared;
  try { prepared = JSON.parse(await readFile(join(runtime, 'prepared.json'), 'utf8')); }
  catch { throw new Error('Remotion 尚未准备，请先执行 pdocs deps prepare video'); }
  const licenseUse = resolveRemotionLicenseUse(undefined, prepared);
  if (licenseUse === 'unconfirmed') throw new Error('尚未声明 Remotion 使用情境，请执行 deps prepare video --license-use individual-research 或 commercial-licensed；程序不会代为确认商业许可');
  const selectedRuntime = await probeInstalledRemotionEnvironment(runtimeProject);
  if (selectedRuntime.status !== 'ready') throw new Error(`Remotion 运行时未通过组合探测：${JSON.stringify(selectedRuntime.details)}`);
  const browserExecutable = options.browserExecutable ?? prepared.browser?.executable;
  if (!browserExecutable) throw new Error('Remotion 缺少明确的浏览器路径，请先准备 Playwright 浏览器并重新准备视频环境，或指定已有浏览器');
  try { if (!(await stat(browserExecutable)).isFile()) throw new Error('不是浏览器文件'); }
  catch { throw new Error('Remotion 声明的浏览器不存在，请先准备 Playwright 浏览器；不会在借用环境自动下载'); }
  const catalog = JSON.parse(await readFile(join(packageDirectory, 'catalog.json'), 'utf8'));
  if (storyboard.audience.some(role => !catalog.roles.some((item: { id: string }) => item.id === role))) throw new Error('分镜受众不存在');
  const scenes: Array<{ caption: string; image: string; frames: number }> = [];
  const inputIds = new Set<string>(), inputFiles = new Set<string>();
  const inputHashes: Record<string, string> = {};
  for (const scene of storyboard.scenes) {
    const step = checked.entities.get(scene.step_id), asset = checked.entities.get(scene.asset_id), text = checked.blocks.get(scene.text_ref.block_id);
    if (step?.kind !== 'step' || asset?.kind !== 'asset' || !text || text.file !== scene.text_ref.file) throw new Error('场景引用的步骤、素材或正文不存在');
    const stepRef = step.value.text_ref as { file: string; block_id: string };
    if (stepRef.file !== text.file || stepRef.block_id !== text.id || !(step.value.asset_refs as string[]).includes(asset.id) || !(asset.value.step_ids as string[]).includes(step.id)) throw new Error('场景正文和素材必须关联到当前步骤');
    const journeys = [...checked.entities.values()].filter(entity => entity.kind === 'journey' && (entity.value.steps as Array<{ id: string }>).some(item => item.id === step.id));
    if (storyboard.audience.some(role => !journeys.some(journey => (journey.value.role_ids as string[]).includes(role)))) throw new Error('步骤未覆盖分镜受众');
    if (asset.value.verification !== 'passed') throw new Error('场景素材未经实际运行核验');
    if (!Number.isFinite(scene.duration_seconds) || scene.duration_seconds < 1 || scene.duration_seconds > 60) throw new Error('场景时长应为1至60秒');
    const filename = String(asset.value.file);
    if (!/\.(png|jpe?g)$/i.test(filename)) throw new Error('Remotion 场景素材支持 PNG 和 JPEG');
    const bytes = await readFile(join(packageDirectory, filename));
    scenes.push({ caption: plainMarkdown(text.text), image: `data:image/${/\.png$/i.test(filename) ? 'png' : 'jpeg'};base64,${bytes.toString('base64')}`, frames: Math.round(scene.duration_seconds * frameRate) });
    inputIds.add(step.id).add(asset.id).add(text.id);
    inputFiles.add(filename).add(text.file);
    inputHashes[filename] = hash(bytes);
    inputHashes[text.file] = hash(await readFile(join(packageDirectory, text.file)));
  }
  const totalFrames = scenes.reduce((sum, scene) => sum + scene.frames, 0);
  if (totalFrames > frameRate * 1800) throw new Error('单次 Remotion 视频最长30分钟');
  // 作业和打包缓存属于当前项目，借用的 SDK 环境始终只读。
  const job = await canonicalProjectPath(project, `.product-docs/render-jobs/remotion/${randomUUID()}`);
  await mkdir(job, { recursive: true });
  const entry = join(job, 'composition.tsx'), script = join(job, 'render.mjs'), props = join(job, 'props.json');
  await writeFile(entry, composition, { flag: 'wx' });
  await writeFile(script, renderer, { flag: 'wx' });
  await writeFile(props, JSON.stringify({ title: storyboard.title, scenes }), { flag: 'wx' });
  const output = await publicationDirectory(project, 'remotion');
  const rendered = await execute(process.execPath, [script, runtime, entry, props, join(output, 'training.mp4'), browserExecutable, licenseUse], { cwd: job, timeout: 900000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  const metadata = JSON.parse(rendered.stdout.trim().split(/\r?\n/).at(-1)!);
  if (metadata.frames !== totalFrames || metadata.fps !== frameRate) throw new Error('Remotion 实际渲染时间轴与分镜不一致');
  let frame = 0;
  const captions = scenes.map(scene => { const start = frame; frame += scene.frames; return `${vttTime(start)} --> ${vttTime(frame)}\n${webVttText(scene.caption)}\n`; });
  await writeFile(join(output, 'captions.vtt'), 'WEBVTT\n\n' + captions.join('\n'));
  await writeFile(join(output, 'storyboard.json'), JSON.stringify(storyboard, null, 2));
  const manifest = JSON.parse(await readFile(join(packageDirectory, 'manifest.json'), 'utf8'));
  const publication = { schema_version: '1.0', format: 'video', renderer: `remotion-${selectedRuntime.version}`, template_version: 'frame-caption-1.2',
    documentation_version: manifest.documentation_version, input_ids: [...inputIds], input_files: [...inputFiles], input_hashes: inputHashes,
    output_files: ['training.mp4', 'captions.vtt', 'storyboard.json'], output_hashes: { 'training.mp4': hash(await readFile(join(output, 'training.mp4'))) },
    runtime_lock_sha256: prepared.package_lock_sha256,
    ...(prepared.official_skill?.commit ? { official_skill_commit: prepared.official_skill.commit } : {}),
    scenes: storyboard.scenes, audience: storyboard.audience,
    fps: frameRate, duration_in_frames: totalFrames, mode: 'subtitles', license_use: licenseUse, browser: { executable: browserExecutable ?? 'remotion-managed', version: options.browserExecutable ? 'explicit_path' : prepared.browser?.version ?? null, compatibility: 'rendered' } };
  await writeFile(join(output, 'publication.json'), JSON.stringify(publication, null, 2));
  return { status: 'completed', output, publication, ...(recovery ? { recovery } : {}),
    message: 'Remotion 按固定帧时间轴生成 MP4 和同步字幕，业务依据来自已核验资料。' };
}
