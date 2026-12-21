import assert from 'node:assert/strict';
import { reviewImages } from './helpers/image-review.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';

const skill = fileURLToPath(new URL('../renderers/manual-video', import.meta.url));
const screenshot = fileURLToPath(new URL('../fixtures/ow-22/receipt.png', import.meta.url));
const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const skillRun = (cwd: string, executable: string, ...args: string[]) =>
  spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8', timeout: 90_000 });
const scenes = [
  { step: 'open', phase: '入口', kind: 'screenshot', media: 'receipt.png', seconds: 2, caption: '打开到货确认页面。' },
  { step: 'check', phase: '动作', kind: 'screenshot', media: 'receipt.png', seconds: 2, caption: '核对订单和到货信息。' },
  { step: 'result', phase: '结果', kind: 'screenshot', media: 'receipt.png', seconds: 3, caption: '确认订单号和到货数量。' },
];
const plan = { version: 'v1', title: '到货确认', role: '仓管员', scenes };
const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' });
const canRender = ffmpeg.status === 0 && /\bass\s+V->V/.test(ffmpeg.stdout) && spawnSync('ffprobe', ['-version']).status === 0;

function workspace(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'video work '));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  cpSync(skill, join(cwd, 'skill'), { recursive: true });
  cpSync(screenshot, join(cwd, 'receipt.png'));
  const executable = join(cwd, 'skill', 'make-video.mjs');
  const write = (value: object) => writeFileSync(join(cwd, 'storyboard.json'), JSON.stringify(value));
  return { cwd, executable, write };
}

test('独立入口拒绝将截图标为实录，未生成错误版本', t => {
  const { cwd, executable, write } = workspace(t);
  write({ ...plan, scenes: [scenes[0], { ...scenes[1], kind: 'recording' }, scenes[2]] });
  const result = skillRun(cwd, executable);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /实录须提供视频/);
  assert.equal(existsSync(join(cwd, 'video-output/v1')), false);
});

test('独立技能用截图交付静音 WebM，并由实际帧与字幕定位变更的步骤', { skip: !canRender }, t => {
  const { cwd, executable, write } = workspace(t);
  write(plan);
  const result = skillRun(cwd, executable);
  assert.equal(result.status, 0, result.stderr);
  const output = join(cwd, 'video-output', 'v1');
  const vtt = readFileSync(join(output, 'captions.vtt'), 'utf8');
  assert.match(vtt, /00:00:02.000 --> 00:00:04.000\n\[截图讲解 · 动作\] 核对订单和到货信息。/);
  const report = JSON.parse(readFileSync(join(output, 'review.json'), 'utf8'));
  assert.equal(report.frames, 175);
  assert.deepEqual(report.audio, []);
  assert.equal(report.scenes[2].end_ms, 7000);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json',
    join(output, 'training.webm')], { encoding: 'utf8' }));
  assert.deepEqual(probe.streams.map((stream: { codec_type: string }) => stream.codec_type), ['video']);
  const locate = skillRun(cwd, executable, 'locate', 'v1', 'check');
  assert.equal(locate.status, 0, locate.stderr);
  assert.deepEqual(JSON.parse(locate.stdout).map(({ scene, start_ms, end_ms }: any) => [scene, start_ms, end_ms]), [[2, 2000, 4000]]);
  write({ ...plan, version: 'v2', scenes: [scenes[0], { ...scenes[1], caption: '核对采购订单号。' }, scenes[2]] });
  assert.equal(skillRun(cwd, executable).status, 0);
  assert.equal(readFileSync(join(output, 'captions.vtt'), 'utf8'), vtt);
  assert.match(readFileSync(join(cwd, 'video-output/v2/captions.vtt'), 'utf8'), /核对采购订单号/);
});

test('将真实操作片段与截图合成，输入原声不会被静音路线携带', { skip: !canRender }, t => {
  const { cwd, executable } = workspace(t);
  const materials = fileURLToPath(new URL('../fixtures/ow-39', import.meta.url));
  cpSync(materials, cwd, { recursive: true });
  const withAudio = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', 'recording.webm', '-f', 'lavfi',
    '-i', 'sine=frequency=440', '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'libopus',
    '-shortest', 'recording-with-voice.webm'], { cwd, encoding: 'utf8' });
  assert.equal(withAudio.status, 0, withAudio.stderr);
  const planPath = join(cwd, 'storyboard.json');
  const mixed = JSON.parse(readFileSync(planPath, 'utf8'));
  mixed.scenes[1].media = 'recording-with-voice.webm';
  writeFileSync(planPath, JSON.stringify(mixed));
  const result = skillRun(cwd, executable);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.frames, 275);
  assert.equal(report.duration_ms, 11000);
  assert.deepEqual(report.scenes.map(({ kind }: { kind: string }) => kind), ['screenshot', 'recording', 'screenshot']);
  const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0',
    'video-output/v2/training.webm'], { cwd, encoding: 'utf8' }).trim();
  assert.equal(streams, 'video');
  assert.match(readFileSync(join(cwd, 'video-output/v2/captions.vtt'), 'utf8'), /00:00:02.000 --> 00:00:07.000\n\[操作实录 · 动作\]/);
});

test('项目选集交付只用获得授权的截图和角色，发布前复核并保留旧版', { skip: !canRender }, t => {
  const setup = fileURLToPath(new URL('../fixtures/ow-22/prepare.mjs', import.meta.url));
  const { project } = JSON.parse(execFileSync(process.execPath, [setup, cli, screenshot], { encoding: 'utf8' }));
  t.after(() => rmSync(dirname(project), { recursive: true, force: true }));
  const command = (...args: string[]) => {
    const result = skillRun(project, cli, ...args, '--json');
    assert.ok(result.stdout.startsWith('{'), result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const grants = join(project, '.product-docs/selection-grants.json');
  const original = readFileSync(grants, 'utf8');
  const [{ items: [{ target }], records: [{ id: action }] }] = JSON.parse(original).grants;
  const input = join(project, '.product-docs/inputs/production/work.json');
  mkdirSync(dirname(input), { recursive: true });
  const video = { ...plan, scenes: scenes.map(scene => ({ ...scene, step: action, media: 'receipt', target })) };
  const write = (options = video, restricted: string[] = []) => writeFileSync(input, JSON.stringify({
    format: 'video', title: plan.title, source: { type: 'selection' }, video: options, restricted,
  }));
  command('produce', 'install');
  write({ ...video, scenes: [video.scenes[0], { ...video.scenes[1], media: 'other' }, video.scenes[2]] });
  assert.equal(command('produce', 'preview', 'work').code, 'VIDEO_SELECTION_MISMATCH');
  write({ ...video, scenes: [video.scenes[0], { ...video.scenes[1], step: 'unrelated' }, video.scenes[2]] });
  assert.equal(command('produce', 'preview', 'work').code, 'VIDEO_SELECTION_MISMATCH');
  write({ ...video, role: '仓库主管' });
  assert.equal(command('produce', 'preview', 'work').code, 'VIDEO_SELECTION_MISMATCH');
  write(video, ['核对订单']);
  assert.equal(command('produce', 'preview', 'work').code, 'READER_CHECK_FAILED');
  write();
  const preview = command('produce', 'preview', 'work');
  assert.equal(preview.status, 'completed', JSON.stringify(preview));
  assert.equal(command('produce', 'publish', 'work').code, 'VIDEO_REVIEW_REQUIRED');
  const approvalPath = join(project, '.product-docs/inputs/production/work.video-review.json');
  const review = { video_sha256: '0'.repeat(64), captions_sha256: preview.review.captions_sha256,
    checked: ['frame-captions', 'role-and-visuals', 'result-hold', 'audio'] };
  writeFileSync(approvalPath, JSON.stringify(review));
  assert.equal(command('produce', 'publish', 'work').code, 'VIDEO_REVIEW_REQUIRED');
  writeFileSync(approvalPath, JSON.stringify({ ...review, video_sha256: preview.review.video_sha256 }));
  writeFileSync(grants, '{"grants":[]}');
  assert.equal(command('produce', 'publish', 'work').code, 'INPUT_CHANGED');
  writeFileSync(grants, original);
  reviewImages(project, 'work', preview);
  const published = command('produce', 'publish', 'work');
  assert.equal(published.status, 'completed', JSON.stringify(published));
  const receipt = command('artifact', 'decide', 'work', 'approve', 'work').items[0].receipt;
  assert.deepEqual(receipt.references.map(({ scene }: any) => scene), [1, 2, 3]);
  const archive = execFileSync('tar', ['-tzf', '-'], { encoding: 'utf8', input: readFileSync(join(project, published.archive)) });
  assert.deepEqual(archive.trim().split(/\r?\n/).sort(), ['captions.vtt', 'training.webm']);
});
