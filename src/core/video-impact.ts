import type { Storyboard } from '../adapters/renderers/video.ts';

export function videoAffectedScenes(storyboard: Storyboard, changedIds: string[]) {
  const changed = new Set(changedIds);
  return storyboard.scenes.map((scene, index) => ({ index, step_id: scene.step_id,
    affected: [scene.step_id, scene.asset_id, scene.text_ref.block_id].some(id => changed.has(id)),
    reasons: [scene.step_id, scene.asset_id, scene.text_ref.block_id].filter(id => changed.has(id)),
  }));
}
