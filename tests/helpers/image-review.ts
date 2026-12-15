import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 合成测试图片已逐一核对，用发布前的独立复核记录模拟项目复核员。
export function reviewImages(project: string, id: string, preview: { image_review?: object }, conclusion = 'approved') {
  assert.ok(preview.image_review, '带图预览需要提供复核绑定');
  writeFileSync(join(project, '.product-docs/inputs/production', id + '.image-review.json'),
    JSON.stringify({ binding: preview.image_review, method: 'manual', reviewer: '合成样例复核员', conclusion }));
}
