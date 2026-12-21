import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import MarkdownIt from 'markdown-it';
import JSZip from 'jszip';

const repo = fileURLToPath(new URL('../', import.meta.url));
const commit = process.env.OW44_COMMIT ?? 'c2408f6aba7cfc3dc315a9e80de3eda55730c8d2';
assert.match(commit, /^[a-f0-9]{40}$/i, 'OW44_COMMIT 必须是完整提交 SHA');
const [mode, directory] = process.argv.slice(2);
assert.ok(!mode || mode === '--confirm-video-review' && directory,
  '用 --confirm-video-review <运行目录> 提交实际画面、声音和字幕复核');
const root = mode ? resolve(directory) : mkdtempSync(join(process.env.OW44_TEMP_ROOT ?? tmpdir(), 'OW44 中文 '));
const media = readFileSync(join(repo, 'fixtures/ow-22/receipt.png'));
const term = '仅主管可见红样';
const financeTerm = '仅财务可见蓝样';
const rule = '普通 A 仓允许超收时，按订单累计数量验收，最多超收 5%，按件向下取整。超出上限时，暂缓确认并联系仓库主管。';
const state = '入库单提交后进入待审核。审核通过后，才会增加库存。';
const facts = `${rule}\n\n${state}\n`;
const workflow = `## 核对采购单\n核对订单号、已收数量和本次到货数量。\n\n## 确认入库\n${facts}`;
const write = (path, data) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
};
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const command = (cwd, name, args, { acceptFailure = false } = {}) => {
  const result = spawnSync(name, args, { cwd, encoding: 'utf8', timeout: 120_000 });
  if (!acceptFailure && result.status !== 0) throw new Error(`${name} 退出 ${result.status} ${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  return result;
};
const node = (cwd, script, ...args) => command(cwd, process.execPath, [script, ...args]).stdout.trim();
const npmLocator = process.platform === 'win32'
  ? command(repo, 'where.exe', ['npm.cmd']).stdout.trim().split(/\r?\n/)[0]
  : command(repo, 'sh', ['-c', 'command -v npm']).stdout.trim();
const npmScript = process.platform === 'win32'
  ? join(dirname(npmLocator), 'node_modules/npm/bin/npm-cli.js') : npmLocator;
const npm = (cwd, ...args) => node(cwd, npmScript, ...args);
const archives = process.env.OW44_ARCHIVES ? resolve(process.env.OW44_ARCHIVES) : join(root, 'archives');
mkdirSync(archives, { recursive: true });
const results = mode ? JSON.parse(readFileSync(join(root, 'result.json'))) :
  { commit, platform: process.platform, node: process.version, npm: npm(root, '--version'), packages: {}, connector: {} };
const paths = mode ? JSON.parse(readFileSync(join(root, 'paths.json'))) : {};
assert.equal(results.commit, commit, '运行目录必须与 OW44_COMMIT 一致');
const save = () => {
  write(join(root, 'result.json'), JSON.stringify(results, null, 2));
  write(join(root, 'paths.json'), JSON.stringify(paths, null, 2));
};
console.log(root);
const configs = [
  ['ontowick-markdown', 'build.mjs', 'bbf9018', 'markdown'],
  ['manual-site', 'site.mjs', '51203e6', 'site'],
  ['ontowick-print', 'print.mjs', null, 'pdf'],
  ['manual-slides', 'make.mjs', '51203e6', 'pptx'],
  ['manual-video', 'make-video.mjs', '51203e6', 'video'],
];
async function archive(skill, rev, label) {
  const file = join(archives, `${skill}-${label}.zip`);
  if (process.env.OW44_ARCHIVES || existsSync(file)) return file;
  const tree = rev + ':skills/' + skill;
  const exists = command(repo, 'git', ['cat-file', '-e', tree], { acceptFailure: true }).status === 0;
  if (exists) {
    command(repo, 'git', ['archive', '--format=zip', '--prefix=' + skill + '/', '-o', file, tree]);
  } else {
    assert.equal(label, 'candidate', '无法找到历史技能的固定来源');
    const saved = await JSZip.loadAsync(readFileSync(join(repo, 'archive/legacy-ontowick-skills.zip')), { checkCRC32: true });
    const zip = new JSZip();
    const prefix = 'skills/' + skill + '/';
    const files = Object.values(saved.files).filter(item => !item.dir && item.name.startsWith(prefix));
    assert.ok(files.some(item => item.name === prefix + 'SKILL.md'), '备份缺少独立技能');
    for (const member of files) zip.file(member.name.slice('skills/'.length), await member.async('nodebuffer'));
    write(file, await zip.generateAsync({ type: 'nodebuffer' }));
  }
  return file;
}
async function installArchive(file, target, skill) {
  const zip = await JSZip.loadAsync(readFileSync(file), { checkCRC32: true });
  for (const member of Object.values(zip.files)) {
    if (member.dir) continue;
    assert.ok(member.name.startsWith(skill + '/') && member.name === member.unsafeOriginalName);
    write(join(target, member.name), await member.async('nodebuffer'));
  }
}
function standaloneInputs(cwd) {
  write(join(cwd, '采购入库.png'), media);
  write(join(cwd, '操作.md'), workflow);
  write(join(cwd, '系统.md'), `## 岗位交接\n仓管员核对和提交，审核人复核入库单。\n\n${facts}`);
  write(join(cwd, '讲稿.md'), `## 判断练习\n订单 100 件，已收 60 件，本次到货 46 件。能确认吗？何时增加库存？\n\n${facts}`);
  write(join(cwd, '规则.txt'), facts);
}
const images = [{ path: '采购入库.png', label: '订单和到货信息' }];
const teaching = {
  goals: '能核对实收、完成提交并说明库存何时增加。',
  practice: '订单 100 件，已收 60 件，本次到货 46 件。可以确认吗？什么状态下库存才增加？',
  speaker_notes: '学员先判断，再请他说出负责异常处理的岗位并核对入库单状态。',
};
const scenes = [
  { step: 'open', phase: '入口', seconds: 3, caption: '仓管员打开采购入库单，核对订单号与已收数量。' },
  { step: 'submit', phase: '动作', seconds: 6, caption: '订单100件，已收60件，再到46件超过累计上限105件。暂缓确认，联系主管。' },
  { step: 'result', phase: '结果', seconds: 5, caption: state },
];
function video(title, version, mediaRef, action, target) {
  return { title, role: '仓管员', version, scenes: scenes.map(scene => ({
    ...scene, kind: 'screenshot', media: mediaRef, ...(target ? { target, step: action } : {}),
  })) };
}

function pngMetadata(bytes) {
  // 在 IEND 前插入合规的 UTF-8 文本块。像素不变，能单独验证附件文字扫描。
  const data = Buffer.from('iTXtComment\0\0\0\0\0' + term);
  const size = Buffer.alloc(4);
  const crc = Buffer.alloc(4);
  size.writeUInt32BE(data.length - 4);
  crc.writeUInt32BE(crc32(data));
  return Buffer.concat([bytes.subarray(0, -12), size, data, crc, bytes.subarray(-12)]);
}

function reviewSyntheticImages(project, id, binding) {
  // 这张合成单据已目视检查。新图片不能复用本轮的自动复跑记录。
  assert.ok(binding?.images.length && binding.images.every(image => image.sha256 === sha(join(repo, 'fixtures/ow-22/receipt.png'))));
  write(join(project, '.product-docs/inputs/production', id + '.image-review.json'), {
    binding, method: 'manual', reviewer: 'OW-44 合成单据复核', conclusion: 'approved',
  });
}

async function build(cwd, entry, format, version) {
  const title = '普通 A 仓采购入库';
  const req = { title, version, text: '操作.md', images, restricted: [term] };
  const request = (data, name = 'work.json') => write(join(cwd, name), data);
  if (format === 'markdown') {
    for (const [text, variant] of [['操作.md', '操作手册'], ['系统.md', '系统说明'], ['讲稿.md', '培训讲稿']]) {
      request({ ...req, title: title + variant, text, output: version + variant });
      node(cwd, entry, 'work.json');
      const dir = join(cwd, version + variant);
      const md = readFileSync(join(dir, 'README.md'), 'utf8');
      assert.ok(md.includes(state));
      const reader = join(cwd, '验收预览', version + variant);
      cpSync(dir, reader, { recursive: true });
      write(join(reader, 'index.html'), '<meta charset="utf-8">' + new MarkdownIt().render(md));
    }
    return join(cwd, version + '操作手册/README.md');
  }
  if (format === 'site') {
    request({ ...req, language: 'zh-CN' });
    node(cwd, entry, 'build', 'work.json', version);
    return join(cwd, version, 'index.html');
  }
  if (format === 'pdf') {
    request(req);
    node(cwd, entry, 'make', 'work.json', version + '.pdf');
    const detail = node(cwd, entry, 'inspect', version + '.pdf', version + '-pages');
    write(join(cwd, version + '-inspect.json'), detail);
    assert.match(detail, /审核|5%/);
    return join(cwd, version + '.pdf');
  }
  if (format === 'pptx') {
    request({ ...req, text: '规则.txt', teaching });
    node(cwd, entry, 'work.json', version + '.pptx');
    const file = join(cwd, version + '.pptx');
    const deck = await JSZip.loadAsync(readFileSync(file), { checkCRC32: true });
    assert.ok(deck.file('ppt/notesSlides/notesSlide4.xml'));
    return file;
  }
  request(video(title, version, '采购入库.png'), 'storyboard.json');
  node(cwd, entry);
  const file = join(cwd, 'video-output', version, 'training.webm');
  command(cwd, 'ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', file, '-f', 'null', '-']);
  return file;
}

async function standalone([skill, name, previous, format]) {
  const cwd = join(root, 'independent', skill);
  const host = join(cwd, '.agents/skills');
  mkdirSync(host, { recursive: true });
  const installed = join(host, skill);
  const entry = join(installed, name);
  const item = results.packages[skill] = { previous, status: 'incomplete' };
  try {
    const current = await archive(skill, commit, 'candidate');
    item.sha256 = sha(current);
    standaloneInputs(cwd);
    const coreProbe = command(cwd, process.platform === 'win32' ? 'where.exe' : 'sh',
      process.platform === 'win32' ? ['ontowick', 'pdocs'] : ['-c', 'command -v ontowick || command -v pdocs || exit 1'],
      { acceptFailure: true });
    assert.equal(coreProbe.status, 1, coreProbe.stdout);
    assert.ok(!existsSync(join(cwd, '.product-docs')));
    if (previous) {
      const old = await archive(skill, previous, 'previous');
      item.previous_sha256 = sha(old);
      await installArchive(old, host, skill);
      item.previous_has_entry = existsSync(entry);
      if (skill === 'ontowick-markdown') {
        const oldOutput = await build(cwd, entry, format, 'v1');
        item.before_sha256 = sha(oldOutput);
      }
      renameSync(installed, join(cwd, 'previous-package'));
    }
    await installArchive(current, host, skill);
    if (format === 'pptx') assert.ok(existsSync(join(installed, '制作检查.md')));
    assert.deepEqual(readdirSync(host), [skill]);
    if (existsSync(join(installed, 'package-lock.json'))) npm(installed, 'ci', '--omit=dev', '--ignore-scripts');
    if (format === 'pdf') {
      const ready = command(cwd, process.execPath, [entry, 'prepare'], { acceptFailure: true });
      item.prepare = JSON.parse(ready.stdout);
      assert.equal(ready.status, 0, ready.stdout);
    }
    const file = await build(cwd, entry, format, 'v2');
    paths[format] = { file, cwd, entry };
    item.output_sha256 = sha(file);
    if (item.before_sha256) assert.equal(sha(join(cwd, 'v1操作手册/README.md')), item.before_sha256);
    assert.ok(!existsSync(join(cwd, '.product-docs')));
    const held = join(cwd, 'uninstalled-package');
    renameSync(installed, held);
    assert.deepEqual(readdirSync(host), []);
    assert.equal(command(cwd, process.execPath, [entry], { acceptFailure: true }).status, 1);
    assert.equal(sha(file), item.output_sha256);
    paths[format].uninstalledEntry = join(held, name);
    item.status = 'passed';
  } catch (error) {
    item.error = error.message;
  }
  save();
}

async function connected() {
  const consumer = join(root, 'connected');
  mkdirSync(consumer);
  let coreArchive = process.env.OW44_CORE_ARCHIVE;
  if (coreArchive) {
    coreArchive = resolve(coreArchive);
    assert.match(process.env.OW44_CORE_SHA256 ?? '', /^[a-f0-9]{64}$/i, '复用核心包时请给出 OW44_CORE_SHA256');
    assert.equal(sha(coreArchive), process.env.OW44_CORE_SHA256.toLowerCase(), '复用核心包的 SHA-256 不符');
  } else {
    // 验收脚本和报告可更新，打包时使用固定基线的产品实现。
    command(repo, 'git', ['diff', '--exit-code', commit, '--', 'src', 'skills', 'schemas', 'package.json',
      'package-lock.json', 'tsconfig.json', 'tsconfig.sdk.json']);
    const packDir = join(root, 'core-package');
    mkdirSync(packDir);
    const pack = JSON.parse(npm(repo, 'pack', '--ignore-scripts', '--pack-destination', packDir, '--json'));
    const packageInfo = Array.isArray(pack) ? pack[0] : Object.values(pack)[0];
    coreArchive = join(packDir, packageInfo.filename);
  }
  results.connector.core_sha256 = sha(coreArchive);
  write(join(consumer, 'package.json'), { name: 'ow44-consumer', private: true });
  npm(consumer, 'install', '--ignore-scripts', coreArchive);
  const coreRoot = join(consumer, 'node_modules/product-docs-workspace');
  const core = join(coreRoot, 'dist/index.js');
  const connector = results.connector;
  for (const skill of ['ontowick-print', 'manual-slides']) {
    try {
      const installed = join(coreRoot, 'skills', skill);
      const lock = join(installed, 'package-lock.json');
      // npm 主包省略子包开发锁。已校验过的同批独立 ZIP 提供相同技能的锁。
      if (!existsSync(lock)) {
        const zip = await JSZip.loadAsync(readFileSync(await archive(skill, commit, 'candidate')), { checkCRC32: true });
        write(lock, await zip.file(skill + '/package-lock.json').async('nodebuffer'));
      }
      npm(installed, 'ci', '--omit=dev', '--ignore-scripts');
    } catch (error) {
      (connector.dependencies ??= {})[skill] = error.message;
    }
  }
  const source = join(consumer, 'receiving.md');
  write(source, facts);
  const demo = JSON.parse(node(consumer, join(repo, 'fixtures/ow-22/prepare.mjs'), core, join(repo, 'fixtures/ow-22/receipt.png'), source));
  const { project } = demo;
  paths.project = { cwd: project, core };
  const cli = (...args) => {
    const result = command(project, process.execPath, [core, ...args, '--json'], { acceptFailure: true });
    try { return JSON.parse(result.stdout); }
    catch { throw new Error(`${args.join(' ')}：${result.stdout}\n${result.stderr}`); }
  };
  const grants = join(project, '.product-docs/selection-grants.json');
  const original = readFileSync(grants);
  const [{ items: [{ target }], records: [{ id: action }] }] = JSON.parse(original).grants;
  const jobs = join(project, '.product-docs/inputs/production');
  const output = id => join(jobs, id + '.json');
  const before = cli('produce', 'preview', 'training');
  assert.equal(before.code, 'CONNECTOR_NOT_INSTALLED');
  assert.equal(cli('produce', 'install').status, 'completed');
  const title = '新仓管员采购入库培训';
  const job = format => ({
    format, title: format === 'pptx' ? title : title + ' ' + format, source: { type: 'selection' }, restricted: [term, financeTerm],
    ...(format === 'pptx' ? { slides: { business_name: '普通 A 仓采购收货', teaching } } : {}),
    ...(format === 'video' ? { video: video(title + ' video', 'v2', 'receipt', action, target) } : {}),
  });
  const selectionInput = join(project, '.product-docs/inputs/select.json');
  const selected = readFileSync(selectionInput);
  const authorization = connector.audience = {};
  const audienceId = 'receiving-audience';
  write(output(audienceId), job('markdown'));
  try {
    for (const role of ['主管', '财务']) {
      write(selectionInput, { ...JSON.parse(selected), role });
      const denied = cli('produce', 'preview', audienceId);
      assert.equal(denied.code, 'SELECTION_UNAVAILABLE_FOR_PRODUCTION', JSON.stringify(denied));
      assert.equal(denied.reason, 'SELECTION_NOT_AUTHORIZED', JSON.stringify(denied));
      assert.ok(!denied.entry && !denied.preview);
      authorization[role] = denied.reason;
    }
  } finally {
    write(selectionInput, selected);
  }
  assert.equal(cli('produce', 'preview', audienceId).status, 'completed');
  authorization['仓管员'] = 'completed';

  function expectBlock(reply, code, diagnostic) {
    assert.equal(reply.code, code, JSON.stringify(reply));
    if (diagnostic) assert.ok(reply.diagnostics?.some(item => item.code === diagnostic), JSON.stringify(reply));
    return diagnostic ?? code;
  }
  async function tamper(id, path, replacement, code, diagnostic) {
    const saved = readFileSync(path);
    try {
      write(path, await replacement(saved));
      return expectBlock(cli('produce', 'publish', id), code, diagnostic);
    } finally {
      write(path, saved);
    }
  }
  for (const [, , , format] of configs) {
    const id = 'receiving-' + format;
    const evidence = connector[format] = { status: 'incomplete', blocked: {} };
    try {
      write(output(id), job(format));
      const preview = cli('produce', 'preview', id);
      assert.equal(preview.status, 'completed', JSON.stringify(preview));
      const path = join(project, preview.entry);
      const folder = dirname(path);
      if (format === 'markdown') {
        evidence.blocked.body = await tamper(id, path, bytes => Buffer.concat([bytes, Buffer.from('\n' + term)]),
          'READER_CHECK_FAILED', 'RESTRICTED_TERM');
      } else if (format === 'site') {
        const index = join(folder, 'search-index.json');
        evidence.blocked.index = await tamper(id, index, bytes => {
          const entries = JSON.parse(bytes);
          entries[0].title += ' ' + term;
          return JSON.stringify(entries);
        },
          'READER_CHECK_FAILED', 'RESTRICTED_TERM');
        const pictures = join(folder, 'images');
        const image = join(pictures, readdirSync(pictures)[0]);
        evidence.blocked.image = await tamper(id, image, pngMetadata,
          'READER_CHECK_FAILED', 'RESTRICTED_TERM');
      } else if (format === 'pptx') {
        const patchXml = async (bytes, part, replace) => {
          const zip = await JSZip.loadAsync(bytes);
          zip.file(part, replace(await zip.file(part).async('string')));
          return zip.generateAsync({ type: 'nodebuffer' });
        };
        evidence.blocked.hidden = await tamper(id, path,
          bytes => patchXml(bytes, 'ppt/slides/slide1.xml', xml => xml.replace('<p:sld ', '<p:sld show="0" ')
            .replace('</a:t>', term + '</a:t>')),
          'READER_CHECK_FAILED', 'HIDDEN_SLIDE');
        evidence.blocked.notes = await tamper(id, path,
          bytes => patchXml(bytes, 'ppt/notesSlides/notesSlide1.xml', xml => xml.replace('</a:t>', financeTerm + '</a:t>')),
          'READER_CHECK_FAILED', 'RESTRICTED_TERM');
      } else if (format === 'video') {
        evidence.blocked.captions = await tamper(id, join(folder, 'captions.vtt'),
          bytes => Buffer.concat([bytes, Buffer.from('\n' + term)]), 'READER_CHECK_FAILED', 'RESTRICTED_TERM');
        evidence.blocked.review = expectBlock(cli('produce', 'publish', id), 'VIDEO_REVIEW_REQUIRED');
        // 解码证据与播放器复核分别记录。只有实际打开本批预览后才可填写授权复核。
        command(project, 'ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', path, '-f', 'null', '-']);
        paths.project.video = { id, path, review: preview.review, imageReview: preview.image_review };
        evidence.status = 'needs-playback-review';
        save();
        continue;
      }
      try {
        write(grants, { grants: [] });
        evidence.blocked.authorization = expectBlock(cli('produce', 'publish', id), 'INPUT_CHANGED');
      } finally {
        write(grants, original);
      }
      if (preview.image_review) {
        evidence.blocked.image_review = expectBlock(cli('produce', 'publish', id), 'IMAGE_REVIEW_REQUIRED');
        reviewSyntheticImages(project, id, preview.image_review);
      }
      const release = cli('produce', 'publish', id);
      assert.equal(release.status, 'completed', JSON.stringify(release));
      assert.ok(release.registration.question);
      assert.ok(!cli('artifact', 'plan', id).question);
      const packaged = join(project, release.archive);
      evidence.archive_sha256 = sha(packaged);
      evidence.files = command(project, 'tar', ['-tzf', packaged]).stdout.trim().split(/\r?\n/);
      if (format === 'site') {
        const contaminated = join(consumer, 'contaminated');
        mkdirSync(contaminated);
        command(consumer, 'tar', ['-xzf', packaged, '-C', contaminated]);
        write(join(contaminated, 'internal-manifest.json'), { term });
        const alternate = join(consumer, 'contaminated.tar.gz');
        command(contaminated, 'tar', ['-czf', alternate, '.']);
        evidence.blocked.archive = await tamper(id, packaged, () => readFileSync(alternate), 'DELIVERY_CHANGED');
        assert.equal(sha(packaged), evidence.archive_sha256);
        assert.equal(cli('produce', 'publish', id).status, 'completed');
      }
      const decision = format === 'site' ? 'skip' : 'approve';
      const record = cli('artifact', 'decide', id, decision, 'work');
      assert.equal(record.status, 'completed', JSON.stringify(record));
      const receipt = record.items[0].receipt;
      if (decision === 'approve') {
        assert.ok(receipt.references.some(ref => ref.chapter || ref.page), JSON.stringify(receipt));
        evidence.references = receipt.references.map(({ chapter, page, knowledge_revision }) => ({ chapter, page, knowledge_revision }));
      } else {
        assert.equal(receipt, undefined);
      }
      evidence.decision = decision;
      evidence.status = 'passed';
      paths.project[format] = { file: join(project, release.entry), archive: packaged, id };
    } catch (error) {
      evidence.error = error.message;
    }
    save();
  }
  connector.selection = { revision: demo.revision, digest: demo.digest };
}

function finishVideo() {
  const playbackFile = process.platform === 'linux' ? 'linux-reader.json' : 'ego-result.json';
  const playback = JSON.parse(readFileSync(join(root, playbackFile))).connected;
  assert.ok(playback?.ended && playback.duration === 14, '此批还缺实际播放器完整播放结果');
  const { cwd, core, video: { id, path, review, imageReview } } = paths.project;
  const cli = (...args) => JSON.parse(command(cwd, process.execPath, [core, ...args, '--json'], { acceptFailure: true }).stdout);
  assert.equal(sha(path), review.video_sha256);
  assert.equal(sha(join(dirname(path), 'captions.vtt')), review.captions_sha256);
  const jobDir = join(cwd, '.product-docs/inputs/production');
  write(join(jobDir, id + '.video-review.json'), {
    video_sha256: review.video_sha256, captions_sha256: review.captions_sha256,
    checked: ['frame-captions', 'role-and-visuals', 'result-hold', 'audio'],
  });
  const grants = join(cwd, '.product-docs/selection-grants.json');
  const saved = readFileSync(grants);
  const result = results.connector.video;
  try {
    write(grants, { grants: [] });
    const blocked = cli('produce', 'publish', id);
    assert.equal(blocked.code, 'INPUT_CHANGED', JSON.stringify(blocked));
    result.blocked.authorization = blocked.code;
  } finally {
    write(grants, saved);
  }
  if (imageReview) {
    assert.equal(cli('produce', 'publish', id).code, 'IMAGE_REVIEW_REQUIRED');
    result.blocked.image_review = 'IMAGE_REVIEW_REQUIRED';
    reviewSyntheticImages(cwd, id, imageReview);
  }
  const release = cli('produce', 'publish', id);
  assert.equal(release.status, 'completed', JSON.stringify(release));
  assert.ok(release.registration.question && !cli('artifact', 'plan', id).question);
  const record = cli('artifact', 'decide', id, 'approve', 'work');
  const refs = record.items[0].receipt.references;
  assert.deepEqual(refs.map(ref => ref.scene), [1, 2, 3]);
  const archive = join(cwd, release.archive);
  result.files = command(cwd, 'tar', ['-tzf', archive]).stdout.trim().split(/\r?\n/);
  assert.deepEqual(result.files.toSorted(), ['captions.vtt', 'training.webm']);
  result.archive_sha256 = sha(archive);
  result.references = refs.map(({ scene, knowledge_revision }) => ({ scene, knowledge_revision }));
  result.decision = 'approve';
  result.status = 'passed';
  const stop = cli('produce', 'uninstall');
  const checks = [stop, cli('select'), cli('select', 'export'), cli('artifact', 'read', id)];
  assert.deepEqual(checks.map(result => result.status), Array(4).fill('completed'));
  results.connector.after_uninstall = { select: true, export: true, read: true };
}

if (mode) {
  try { finishVideo(); } catch (error) { results.connector.error = error.message; }
} else {
  for (const config of configs) await standalone(config);
  if (!process.env.OW44_STANDALONE_ONLY) {
    try { await connected(); } catch (error) { results.connector.error = error.message; }
  }
}
save();
if (Object.values(results.packages).some(item => item.status !== 'passed') || results.connector.error ||
    Object.values(results.connector).some(item => item?.error)) process.exitCode = 1;
