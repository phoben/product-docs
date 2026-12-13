import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const fps = 25;
const frameMs = 1000 / fps;
const maxBytes = 20 * 1024 * 1024;
const phases = ['入口', '动作', '结果'];
const still = { png: 'png_pipe', jpg: 'jpeg_pipe', jpeg: 'jpeg_pipe', webp: 'webp_pipe' };
const recordings = { webm: 'matroska', mkv: 'matroska', mp4: 'mov', mov: 'mov' };
const id = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
const line = (value, limit) => typeof value === 'string' && !!value.trim() && [...value].length <= limit &&
  !/[\x00-\x1f\x7f{}\\\u202a-\u202e\u2066-\u2069]/u.test(value);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const ext = path => path.split('.').at(-1).toLowerCase();
const timestamp = ms => new Date(ms).toISOString().slice(11, 23);
const assTime = ms => timestamp(ms).slice(1, -1);
const vttText = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function videoPlan(raw) {
  if (!raw || !id(raw.version) || !line(raw.title, 28) || !line(raw.role, 16) ||
      !Array.isArray(raw.scenes) || raw.scenes.length < 3 || raw.scenes.length > 30) {
    throw new Error('分镜需要版本、标题、岗位和 3 至 30 个镜头。');
  }
  const scenes = raw.scenes.map((item, index) => {
    if (!item || !id(item.step) || !phases.includes(item.phase) || !['screenshot', 'recording'].includes(item.kind) ||
        typeof item.media !== 'string' || !item.media.trim() || !line(item.caption, 56) ||
        !Number.isInteger(item.seconds) || item.seconds < 2 || item.seconds > 30 ||
        (item.start_seconds !== undefined && (item.kind !== 'recording' || !Number.isInteger(item.start_seconds) ||
          item.start_seconds < 0 || item.start_seconds > 1800))) {
      throw new Error('第 ' + (index + 1) + ' 幕的步骤、画面、时长或字幕无效。');
    }
    return item;
  });
  if (scenes[0].phase !== '入口' || !scenes.some(item => item.phase === '动作') ||
      scenes.at(-1).phase !== '结果' || scenes.at(-1).seconds < 3 ||
      scenes.reduce((total, item) => total + item.seconds, 0) > 180) {
    throw new Error('全片须从入口开始，演示操作，最后在结果停留至少 3 秒，全片最多 180 秒。');
  }
  return { version: raw.version, title: raw.title, role: raw.role, scenes };
}

function mediaFormat(scene, name) {
  const extension = ext(name);
  const formats = scene.kind === 'recording' ? recordings : still;
  if (!Object.hasOwn(formats, extension)) {
    throw new Error(scene.kind === 'recording' ? '实录须提供视频（WebM、MKV、MP4 或 MOV）。' : '截图须提供 PNG、JPEG 或 WebP。');
  }
  return formats[extension];
}

async function safeFile(root, name) {
  if (typeof name !== 'string' || isAbsolute(name) || name.includes('\\') ||
      name.split('/').some(part => !part || part === '.' || part === '..' || /[:\x00-\x1f]/.test(part))) {
    throw new Error('素材须使用材料目录内的相对路径。');
  }
  const path = resolve(root, name);
  const resolved = await realpath(path);
  const contained = relative(root, resolved);
  if (!contained || contained === '..' || contained.startsWith('..' + sep) || isAbsolute(contained)) {
    throw new Error('素材位于材料目录之外。');
  }
  const stat = await lstat(resolved);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('素材须为不超过 20 MiB 的普通文件。');
  const bytes = await readFile(resolved);
  if (!bytes.length || bytes.length > maxBytes) throw new Error('素材为空或超过 20 MiB。');
  return bytes;
}

function dialogue(style, duration, text) {
  return 'Dialogue: 0,0:00:00.00,' + assTime(duration) + ',' + style + ',,0,0,0,,' + text;
}

function subtitleScript(title, label, caption, duration) {
  const font = process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';
  const characters = [...caption];
  const captionLines = [characters.slice(0, 29).join(''), characters.slice(29).join('')].filter(Boolean).join('\\N');
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
WrapStyle: 0
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Header,${font},20,&H00FFFFFF,&H00FFFFFF,&H0017202A,&H0017202A,0,0,0,0,100,100,0,0,1,0,0,8,24,24,11,1
Style: Caption,${font},26,&H00FFFFFF,&H00FFFFFF,&H0017202A,&H0017202A,0,0,0,0,100,100,0,0,1,0,0,2,68,68,12,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${dialogue('Header', duration, title + '　｜　' + label)}
${dialogue('Caption', duration, captionLines)}
`;
}

async function tool(name, args, cwd) {
  try {
    return (await execute(name, args, { cwd, windowsHide: true, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('本机缺少 ' + name + '。');
    throw new Error(name + ' 执行失败，请核对素材解码、可用空间和本机编码能力。', { cause: error });
  }
}

const encode = (args, cwd) => tool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', ...args], cwd);
const probe = async (args, cwd) => JSON.parse(await tool('ffprobe', ['-v', 'error', ...args, '-of', 'json'], cwd));

export async function renderVideo(raw, loadMedia, directory) {
  const plan = videoPlan(raw);
  const materials = [];
  let totalBytes = 0;
  for (const scene of plan.scenes) {
    const material = await loadMedia(scene);
    const format = mediaFormat(scene, material.name);
    totalBytes += material.bytes.length;
    if (totalBytes > 120 * 1024 * 1024) throw new Error('分镜引用的素材累计超过 120 MiB。');
    materials.push({ ...material, format });
  }
  const version = (await tool('ffmpeg', ['-version'], directory)).split(/\r?\n/, 1)[0];
  const segments = [];
  const captions = ['WEBVTT\n', 'NOTE\n' + vttText(plan.title) + '\n' + vttText(plan.role) + '\n'];
  const scenes = [];
  let start = 0;
  for (const [index, scene] of plan.scenes.entries()) {
    const { name, bytes, format } = materials[index];
    const input = 'input.' + ext(name);
    const file = 'scene-' + (index + 1) + '.webm';
    const duration = scene.seconds * 1000;
    const kind = scene.kind === 'recording' ? '操作实录' : '截图讲解';
    const label = kind + ' · ' + scene.phase;
    const caption = '[' + label + '] ' + scene.caption;
    await writeFile(join(directory, input), bytes);
    const inputArgs = ['-protocol_whitelist', 'file,pipe', '-f', format, '-i', input];
    const source = await probe(['-show_entries', 'stream=codec_type:format=duration', ...inputArgs], directory);
    const offset = scene.start_seconds ?? 0;
    if (!source.streams?.some(stream => stream.codec_type === 'video') ||
        (scene.kind === 'recording' && !(Number(source.format.duration) >= offset + scene.seconds))) {
      throw new Error('第 ' + (index + 1) + ' 幕的视频不足以覆盖分镜。');
    }
    await writeFile(join(directory, 'scene.ass'), subtitleScript(plan.title, plan.role + ' · ' + label, scene.caption, duration));
    const filter = [
      ...(scene.kind === 'recording' ? ['trim=start=' + offset, 'setpts=PTS-STARTPTS'] : []),
      'fps=' + fps,
      "scale='max(2,trunc(min(1280,560*dar)/2)*2)':'max(2,trunc(min(560,1280/dar)/2)*2)'",
      'setsar=1',
      'pad=1280:560:(ow-iw)/2:(oh-ih)/2:color=0x17202a', 'pad=1280:720:0:52:color=0x17202a',
      ...(scene.kind === 'screenshot' ? ['tpad=stop_mode=clone:stop=' + (scene.seconds * fps - 1)] : []),
      'ass=scene.ass',
    ].join(',');
    await encode([...inputArgs, '-map', '0:v:0', '-map_metadata', '-1', '-map_chapters', '-1', '-an', '-sn', '-dn',
      '-vf', filter, '-frames:v', String(scene.seconds * fps), '-pix_fmt', 'yuv420p',
      '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '28', '-deadline', 'realtime', '-cpu-used', '5', '-threads', '2', file], directory);
    await rm(join(directory, input));
    segments.push("file '" + file + "'\nduration " + scene.seconds);
    captions.push(timestamp(start) + ' --> ' + timestamp(start + duration) + '\n' + vttText(caption) + '\n');
    scenes.push({ scene: index + 1, step: scene.step, phase: scene.phase, kind: scene.kind,
      start_ms: start, end_ms: start + duration, media_sha256: sha(bytes) });
    start += duration;
  }
  await writeFile(join(directory, 'segments.txt'), segments.join('\n') + '\n');
  await encode(['-f', 'concat', '-safe', '1', '-i', 'segments.txt', '-map_metadata', '-1', '-c', 'copy', 'training.webm'], directory);
  const video = await safeFile(await realpath(directory), 'training.webm');
  await encode(['-i', 'training.webm', '-map', '0:v:0', '-f', 'null', '-'], directory);
  const final = await probe(['-show_frames', '-show_streams', '-show_format',
    '-show_entries', 'stream=codec_type:frame=best_effort_timestamp_time:format=duration', 'training.webm'], directory);
  if (final.streams.length !== 1 || final.streams[0].codec_type !== 'video' || final.frames.length !== start / frameMs ||
      final.frames.some((frame, index) => Math.round(Number(frame.best_effort_timestamp_time) * 1000) !== index * frameMs) ||
      Math.round(Number(final.format.duration) * 1000) !== start) {
    throw new Error('成片帧、时长或声音轨与分镜不符。');
  }
  return { video, captions: Buffer.from(captions.join('\n')), report: {
    version: plan.version, renderer: version, fps, frames: final.frames.length, duration_ms: start,
    audio: [], audio_policy: '纯字幕，实录原声未纳入成片', video_sha256: sha(video),
    decoded: true, playback_review: 'pending', mp4: '未执行', scenes,
  } };
}

async function standalone(root, args) {
  if (args[0] === 'locate' && args.length === 3 && id(args[1]) && id(args[2])) {
    const report = JSON.parse((await safeFile(root, 'video-output/' + args[1] + '/review.json')).toString('utf8'));
    console.log(JSON.stringify(report.scenes.filter(scene => scene.step === args[2]), null, 2));
    return;
  }
  if (args.length) throw new Error('请运行无参制作，或 locate <版本> <步骤编号>。');
  const plan = videoPlan(JSON.parse((await safeFile(root, 'storyboard.json')).toString('utf8')));
  const out = join(root, 'video-output');
  await mkdir(out, { recursive: true });
  if ((await lstat(out)).isSymbolicLink()) throw new Error('输出目录不能是符号链接。');
  const target = join(out, plan.version);
  if (await lstat(target).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; })) {
    throw new Error('此版本已存在。请使用新版本保留旧成片。');
  }
  const scratch = await mkdtemp(join(tmpdir(), 'ontowick-video-'));
  try {
    const loadMedia = async scene => {
      mediaFormat(scene, scene.media);
      return { name: scene.media, bytes: await safeFile(root, scene.media) };
    };
    const result = await renderVideo(plan, loadMedia, scratch);
    const stage = await mkdtemp(join(out, '.video-'));
    try {
      await writeFile(join(stage, 'training.webm'), result.video);
      await writeFile(join(stage, 'captions.vtt'), result.captions);
      await writeFile(join(stage, 'review.json'), JSON.stringify(result.report, null, 2));
      await rename(stage, target);
    } finally { await rm(stage, { recursive: true, force: true }); }
    console.log(JSON.stringify({ video: 'video-output/' + plan.version + '/training.webm', ...result.report }));
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

const entryFile = process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => undefined);
if (entryFile && relative(entryFile, await realpath(fileURLToPath(import.meta.url))) === '') {
  try { await standalone(await realpath(process.cwd()), process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
