import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { validatePackage } from '../../schema/index.ts';
import { publicationDirectory } from './common.ts';

export interface VideoScene { step_id: string; text_ref: { file: string; block_id: string }; asset_id: string; duration_seconds: number }
export interface Storyboard { schema_version: '1.0'; title: string; audience: string[]; scenes: VideoScene[] }
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]!));
function timestamp(seconds: number) { return new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23); }
export async function buildVideo(project: string, packageDirectory: string, storyboard: Storyboard) {
  if (storyboard.schema_version !== '1.0' || !storyboard.title || !storyboard.scenes?.length || storyboard.scenes.length > 100 || !storyboard.audience?.length)
    throw new Error('分镜需要版本、标题、受众和最多100个场景');
  const checked = await validatePackage(packageDirectory);
  if (!checked.valid) throw new Error('资料校验未通过，不能制作视频');
  const catalog = JSON.parse(await readFile(join(packageDirectory, 'catalog.json'), 'utf8'));
  if (storyboard.audience.some(id => !catalog.roles.some((role: { id: string }) => role.id === id))) throw new Error('分镜受众不存在');
  const inputs = new Set<string>(), files = new Set<string>();
  const scenes: Array<{ caption: string; image: string; duration: number }> = [];
  for (const scene of storyboard.scenes) {
    const step = checked.entities.get(scene.step_id), asset = checked.entities.get(scene.asset_id), text = checked.blocks.get(scene.text_ref.block_id);
    if (step?.kind !== 'step' || asset?.kind !== 'asset' || !text || text.file !== scene.text_ref.file) throw new Error('场景引用的步骤、正文或素材不存在');
    const journeys = [...checked.entities.values()].filter(entity => entity.kind === 'journey' && (entity.value.steps as Array<{ id: string }>).some(item => item.id === step.id));
    if (storyboard.audience.some(role => !journeys.some(journey => (journey.value.role_ids as string[]).includes(role)))) throw new Error('场景未覆盖所选受众角色');
    if (!Array.isArray(step.value.asset_refs) || !step.value.asset_refs.includes(asset.id) || !Array.isArray(asset.value.step_ids) || !asset.value.step_ids.includes(step.id)) throw new Error('素材没有关联到本场景步骤');
    const ref = step.value.text_ref as { file: string; block_id: string };
    if (ref.file !== scene.text_ref.file || ref.block_id !== scene.text_ref.block_id) throw new Error('场景讲解必须引用对应步骤正文');
    if (asset.value.verification !== 'passed') throw new Error('场景素材尚未通过运行核验');
    if (!Number.isFinite(scene.duration_seconds) || scene.duration_seconds < 1 || scene.duration_seconds > 60) throw new Error('场景时长应为1至60秒');
    const filename = String(asset.value.file);
    if (!/\.(png|jpe?g)$/i.test(filename)) throw new Error('视频素材当前支持PNG和JPEG');
    const bytes = await readFile(join(packageDirectory, filename));
    const image = `data:image/${filename.endsWith('.png') ? 'png' : 'jpeg'};base64,${bytes.toString('base64')}`;
    const caption = text.text.replace(/<!--.*?-->/gs, '').replace(/^#{1,6}\s*/gm, '').trim();
    scenes.push({ caption, image, duration: scene.duration_seconds });
    inputs.add(step.id).add(asset.id).add(text.id);
    files.add(filename).add(text.file);
  }
  if (scenes.reduce((sum, scene) => sum + scene.duration, 0) > 1800) throw new Error('单次视频最长30分钟，请分批制作');
  const output = await publicationDirectory(project, 'video');
  const browser = await chromium.launch();
  let recording: string | null = null;
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: join(output, 'recording'), size: { width: 1280, height: 720 } } });
    const page = await context.newPage();
    const video = page.video()!;
    for (const scene of scenes) {
      await page.setContent(`<html lang="zh-CN"><meta charset="utf-8"><style>body{margin:0;background:#f3f5f8;font:24px 'Microsoft YaHei',sans-serif;color:#172333}h1{font-size:28px;margin:20px 36px}img{display:block;max-width:1160px;height:490px;object-fit:contain;margin:auto}.caption{padding:16px 36px;font-size:22px;line-height:1.5;background:white;white-space:pre-line}</style><h1>${escapeHtml(storyboard.title)}</h1><img src="${scene.image}"><div class="caption">${escapeHtml(scene.caption)}</div></html>`);
      await page.locator('img').evaluate((image: HTMLImageElement) => image.decode());
      await page.waitForTimeout(scene.duration * 1000);
    }
    await context.close();
    recording = await video.path();
    await copyFile(recording, join(output, 'training.webm'));
  } finally { await browser.close(); }
  let elapsed = 0;
  const subtitles = scenes.map(scene => { const start = elapsed; elapsed += scene.duration; return `${timestamp(start)} --> ${timestamp(elapsed)}\n${scene.caption}\n`; });
  await writeFile(join(output, 'captions.vtt'), 'WEBVTT\n\n' + subtitles.join('\n'));
  await writeFile(join(output, 'storyboard.json'), JSON.stringify(storyboard, null, 2));
  const manifest = JSON.parse(await readFile(join(packageDirectory, 'manifest.json'), 'utf8'));
  const input_hashes: Record<string, string> = {};
  for (const file of files) input_hashes[file] = hash(await readFile(join(packageDirectory, file)));
  const publication = { schema_version: '1.0', format: 'video', renderer: 'playwright-recording-1.66.0', template_version: 'subtitle-1.0',
    documentation_version: manifest.documentation_version, input_ids: [...inputs], input_files: [...files], input_hashes,
    output_files: ['training.webm', 'captions.vtt', 'storyboard.json'], output_hashes: { 'training.webm': hash(await readFile(join(output, 'training.webm'))) },
    scenes: storyboard.scenes, audience: storyboard.audience, mode: 'subtitles', nominal_duration_seconds: elapsed, alignment: '录制启动和切换存在额外帧，外部字幕时间轴需要成品复核' };
  await writeFile(join(output, 'publication.json'), JSON.stringify(publication, null, 2));
  return { status: 'completed', output, publication, message: '字幕讲解视频已生成，分镜文字来自已核验步骤。录制时长与外部字幕对齐仍需复核。' };
}
