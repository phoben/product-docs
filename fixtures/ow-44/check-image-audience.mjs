// 只在临时合成项目中试发布，对照正文受限词与只存在于图片像素中的同一受限词。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [core, pixelOnlyImage] = process.argv.slice(2).map(path => resolve(path));
assert.ok(core && pixelOnlyImage, '请提供实际安装包的核心 CLI 和已目视核对的像素图片');
const marker = '仅主管可见红样';
const pixels = readFileSync(pixelOnlyImage);
assert.ok(!pixels.includes(Buffer.from(marker)), '受限词不得以 UTF-8 明文写入 PNG');
const fixture = fileURLToPath(new URL('../ow-22/', import.meta.url));
const approved = join(fixture, 'receipt.png');
const temp = mkdtempSync(join(tmpdir(), 'OW44-image-review-'));
const body = '## 到货核对\n\n合规单据提交后进入待审核。';
const material = join(temp, 'receiving.md');
writeFileSync(material, body);

function run(cwd, entry, args) {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  assert.ok(result.stdout, result.stderr);
  return JSON.parse(result.stdout);
}

const { project } = run(temp, join(fixture, 'prepare.mjs'), [core, approved, material]);
const cli = (...args) => run(project, core, [...args, '--json']);
assert.equal(cli('produce', 'install').status, 'completed');
copyFileSync(approved, join(project, 'approved.png'));
copyFileSync(pixelOnlyImage, join(project, 'pixel-only.png'));
const input = join(project, '.product-docs/inputs/production');
mkdirSync(input, { recursive: true });

function preview(id, text, image) {
  writeFileSync(join(project, id + '.md'), text);
  writeFileSync(join(input, id + '.json'), JSON.stringify({
    format: 'site', title: '受众核验用合成材料', restricted: [marker],
    audience: { role: '仓管员', purpose: 'training' },
    source: { type: 'materials', version: '2026.12', text: id + '.md', images: [{ path: image, label: '合成截图' }] },
  }));
  return cli('produce', 'preview', id);
}

const textControl = preview('body-control', body + '\n' + marker, 'approved.png');
assert.equal(textControl.code, 'READER_CHECK_FAILED');
assert.ok(textControl.diagnostics.some(item => item.code === 'RESTRICTED_TERM'));

const pixelPreview = preview('pixel-only', body, 'pixel-only.png');
const pixelSha = createHash('sha256').update(pixels).digest('hex');
assert.equal(pixelPreview.status, 'completed');
assert.equal(pixelPreview.image_review.images[0].sha256, pixelSha);
const unreviewed = cli('produce', 'publish', 'pixel-only');
assert.equal(unreviewed.code, 'IMAGE_REVIEW_REQUIRED', JSON.stringify(unreviewed));
const review = (id, binding, conclusion) => writeFileSync(join(input, id + '.image-review.json'),
  JSON.stringify({ binding, method: 'manual', reviewer: 'OW-44 合成图片复核', conclusion }));
review('pixel-only', pixelPreview.image_review, 'rejected');
assert.equal(cli('produce', 'publish', 'pixel-only').code, 'IMAGE_REVIEW_REJECTED');
assert.ok(!existsSync(join(project, 'build/product-docs/works/pixel-only')));

const safe = preview('approved-recovery', body, 'approved.png');
assert.equal(safe.status, 'completed');
review('approved-recovery', safe.image_review, 'approved');
copyFileSync(pixelOnlyImage, join(project, 'approved.png'));
assert.equal(cli('produce', 'publish', 'approved-recovery').code, 'INPUT_CHANGED');
const renamed = preview('same-name-replacement', body, 'approved.png');
assert.equal(renamed.image_review.images[0].sha256, pixelSha);
review('same-name-replacement', safe.image_review, 'approved');
assert.equal(cli('produce', 'publish', 'same-name-replacement').code, 'IMAGE_REVIEW_REQUIRED');
copyFileSync(approved, join(project, 'approved.png'));
const release = cli('produce', 'publish', 'approved-recovery');
assert.equal(release.status, 'completed', JSON.stringify(release));
const folder = join(dirname(join(project, release.entry)), 'images');
const [file] = readdirSync(folder);
assert.deepEqual(readFileSync(join(folder, file)), readFileSync(approved));
console.log(JSON.stringify({ body_control: 'RESTRICTED_TERM', unreviewed: unreviewed.code,
  rejected: 'IMAGE_REVIEW_REJECTED', replaced: 'INPUT_CHANGED', obsolete_review: 'IMAGE_REVIEW_REQUIRED',
  approved_after_restoring: release.status, pixel_sha256: pixelSha }, null, 2));
