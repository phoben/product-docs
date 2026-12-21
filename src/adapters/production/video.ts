import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderVideo, videoPlan, type VideoPlan } from '../../../renderers/manual-video/make-video.mjs';
import { object } from '../../schema/knowledge.ts';
import { checkReader, sha } from './reader.ts';
import { MakerBlocked, type Maker } from './types.ts';

export const videoMaker: Maker = {
  format: 'video',
  version: 'video-webm-1',
  allow: path => path === 'training.webm' || path === 'captions.vtt',
  checkRelease(work, record) {
    const video = work.files.find(file => file.path === 'training.webm');
    const captions = work.files.find(file => file.path === 'captions.vtt');
    const checked = object(record) && record.checked;
    if (!video || !captions || !object(record) || record.video_sha256 !== sha(video.bytes) ||
        record.captions_sha256 !== sha(captions.bytes) || !Array.isArray(checked) ||
        !['frame-captions', 'role-and-visuals', 'result-hold', 'audio'].every(item => checked.includes(item))) {
      throw new MakerBlocked('VIDEO_REVIEW_REQUIRED', '请逐幕复核当前视频和字幕，再保存对应哈希的播放检查。');
    }
  },
  async render(title, material, { settings, restricted }) {
    let plan: VideoPlan;
    try { plan = videoPlan(settings); }
    catch (error) { throw new MakerBlocked('VIDEO_PLAN_INVALID', (error as Error).message); }
    const selection = material.selection;
    if (!selection || plan.role !== selection.role || title !== plan.title) {
      throw new MakerBlocked('VIDEO_SELECTION_MISMATCH', '视频需要当前获准选集中的岗位和一致的作品标题。');
    }
    const boundScenes = plan.scenes.map((scene, index) => {
      const item = selection.items.find(item => item.target === scene.target && item.action === scene.step);
      const pin = item?.images.find(image => image.id === scene.media);
      const asset = material.images.find(image => image.path === pin?.path);
      if (scene.kind !== 'screenshot' || !item?.target.startsWith('claim_') || !pin || !asset || sha(asset.bytes) !== pin.sha256) {
        throw new MakerBlocked('VIDEO_SELECTION_MISMATCH', '镜头只能使用对应步骤和业务依据获准的截图。', [
          { code: 'SCENE_SOURCE_UNAVAILABLE', file: 'storyboard', line: index + 1 },
        ]);
      }
      return { item, pin, asset, scene, index };
    });
    // 把将要印在画面上的文字先过读者检查。视觉内容另按实际画面复核。
    const captions = { path: 'captions.vtt', bytes: Buffer.from([plan.title, plan.role, ...plan.scenes.map(scene => scene.caption)].join('\n')) };
    const diagnostics = await checkReader(videoMaker, { entry: captions.path, files: [captions] }, restricted);
    if (diagnostics.length) throw new MakerBlocked('READER_CHECK_FAILED', '镜头文字未通过读者检查。', diagnostics);
    const byScene = new Map(boundScenes.map(({ scene, asset }) => [scene, asset]));
    const scratch = await mkdtemp(join(tmpdir(), 'ontowick-video-'));
    try {
      const result = await renderVideo(plan, async scene => {
        const asset = byScene.get(scene)!;
        return { name: asset.path, bytes: asset.bytes };
      }, scratch);
      return { entry: 'training.webm',
        files: [{ path: 'training.webm', bytes: result.video }, { path: 'captions.vtt', bytes: result.captions }],
        references: boundScenes.map(({ item, index }) => ({ id: item.target, knowledge_revision: selection.revision, scene: index + 1 })),
        review: { ...result.report, captions_sha256: sha(result.captions), scenes: result.report.scenes.map((scene, index) => ({
          ...scene, media_id: boundScenes[index].pin.id, knowledge_id: boundScenes[index].item.target,
        })) },
      };
    } catch (error) {
      throw new MakerBlocked('VIDEO_RENDER_FAILED', (error as Error).message);
    } finally { await rm(scratch, { recursive: true, force: true }); }
  },
};
