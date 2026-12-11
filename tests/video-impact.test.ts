import test from 'node:test';
import assert from 'node:assert/strict';
import { videoAffectedScenes } from '../src/core/video-impact.ts';
test('修改一个步骤只定位实际引用该步骤和共享素材的分镜', () => {
  const storyboard = { schema_version: '1.0' as const, title: '提交与审批', audience: ['员工'], scenes: [
    { step_id: '提交', asset_id: '提交截图', text_ref: {file:'a.md',block_id:'填写说明'},duration_seconds:3 },
    { step_id: '审批', asset_id: '审批截图', text_ref: {file:'a.md',block_id:'审批说明'},duration_seconds:3 },
  ] };
  assert.deepEqual(videoAffectedScenes(storyboard, ['填写说明']).map(scene => scene.affected), [true,false]);
  assert.deepEqual(videoAffectedScenes(storyboard, ['审批截图'])[1].reasons, ['审批截图']);
});
