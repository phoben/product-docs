import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { buildPdf, detectCjkFont } from '../src/adapters/renderers/pdf.ts';
import { buildSlides } from '../src/adapters/renderers/slides.ts';

async function setup(t: any) {
  const project = await mkdtemp(join(tmpdir(), 'pdocs media '));
  t.after(() => rm(project, { recursive: true, force: true }));
  const directory = join(project, 'package');
  await cp(new URL('../examples/generated-web/', import.meta.url), directory, { recursive: true });
  const feature = JSON.parse(await readFile(join(directory, 'features/requests/feature.json'), 'utf8'));
  return { project, directory, course: { title: '员工申请入门', audience: feature.role_ids, duration_minutes: 10,
    feature_ids: [feature.id], learning_goals: ['能够提交申请并找到待审批结果'] } };
}
function unzip(buffer: Buffer) {
  const files = new Map<string, string>();
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--;
  assert.ok(end >= 0, 'ZIP 应有完整中央目录');
  let offset = buffer.readUInt32LE(end + 16);
  const count = buffer.readUInt16LE(end + 10);
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const method = buffer.readUInt16LE(offset + 10), size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28), extra = buffer.readUInt16LE(offset + 30), comment = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const compressed = buffer.subarray(start, start + size);
    files.set(name, (method === 8 ? inflateRawSync(compressed) : compressed).toString('utf8'));
    offset += 46 + nameLength + extra + comment;
  }
  return files;
}

test('PPTX包含可编辑中文、讲者备注和实际图片，并登记范围引用', async t => {
  const { project, directory, course } = await setup(t);
  const result = await buildSlides(project, directory, course);
  const files = unzip(await readFile(join(result.output, 'training.pptx')));
  const texts = [...files].filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).map(([, text]) => text).join('\n');
  const notes = [...files].filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name)).map(([, text]) => text).join('\n');
  assert.match(texts, /<a:t>[^<]*员工申请入门/);
  assert.match(texts, /采购办公用品/);
  assert.match(texts, /待审批/);
  assert.match(notes, /采购办公用品/);
  assert.ok([...files.keys()].some(name => /^ppt\/media\/.*\.png$/.test(name)));
  assert.ok(result.publication.input_ids.includes('submit_result'));
  assert.match(result.publication.input_hashes['README.md'], /^[a-f0-9]{64}$/);
  assert.equal(result.publication.renderer, 'pptxgenjs-4.0.1');
});

test('PDF生成后能实际抽取中文正文，并记录图片加载和分页复核项', async t => {
  const font = await detectCjkFont();
  if (font.status !== 'ready') { t.skip(font.reason); return; }
  const { project, directory } = await setup(t);
  const html = join(project, 'build/product-docs/html/input');
  await mkdir(html, { recursive: true });
  const asset = JSON.parse(await readFile(join(directory, 'media/assets.json'), 'utf8')).items[0];
  await cp(join(directory, asset.file), join(html, 'step.png'));
  await writeFile(join(html, 'index.html'), '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><main><h1>员工申请手册</h1><p>采购办公用品，提交后进入待审批。</p><img src="step.png"></main></body></html>');
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  const hashes: Record<string, string> = {};
  for (const file of ['README.md', asset.file]) hashes[file] = createHash('sha256').update(await readFile(join(directory, file))).digest('hex');
  await writeFile(join(html, 'publication.json'), JSON.stringify({ documentation_version: manifest.documentation_version, input_files: Object.keys(hashes), input_hashes: hashes, input_ids: ['submit_step', asset.id] }));
  const result = await buildPdf(project, directory, html);
  const pdf = await readFile(join(result.output, 'manual.pdf'));
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = getDocument({ data: new Uint8Array(pdf), useSystemFonts: true, disableFontFace: true });
  const document = await loading.promise;
  let text = '';
  for (let i = 1; i <= document.numPages; i++) {
    const content = await (await document.getPage(i)).getTextContent();
    text += content.items.map((item: any) => item.str ?? '').join('');
  }
  await loading.destroy();
  assert.match(text, /员工申请手册/);
  assert.match(text, /采购办公用品/);
  assert.match(text, /待审批/);
  assert.equal(result.publication.checks.images[0].loaded, true);
  assert.ok(result.publication.checks.manual_pagination_review);
  assert.equal(result.publication.font.sha256, font.sha256);
  assert.equal(result.publication.font.family, font.family);
  const previous = process.env.PDOCS_CJK_FONT;
  try {
    process.env.PDOCS_CJK_FONT = font.file;
    const explicit = await buildPdf(project, directory, html);
    const explicitTask = getDocument({ data: new Uint8Array(await readFile(join(explicit.output, 'manual.pdf'))), useSystemFonts: true, disableFontFace: true });
    const explicitDocument = await explicitTask.promise;
    let explicitText = '';
    for (let i = 1; i <= explicitDocument.numPages; i++) explicitText += (await (await explicitDocument.getPage(i)).getTextContent()).items.map((item: any) => item.str ?? '').join('');
    await explicitTask.destroy();
    assert.match(explicitText, /采购办公用品/);
    assert.equal(explicit.publication.font.source, 'explicit');
    assert.equal(explicit.publication.font.sha256, font.sha256);
    if (process.platform === 'linux' && font.source === 'fontconfig') {
      assert.equal(explicit.publication.font.strategy, 'fontconfig');
      assert.equal(explicit.publication.font.family, font.family);
    } else assert.ok(['font-face', 'fontconfig'].includes(explicit.publication.font.strategy));
    const isolatedFonts = join(project, 'unregistered-font');
    await mkdir(isolatedFonts);
    const isolatedFile = join(isolatedFonts, basename(font.file));
    await cp(font.file, isolatedFile);
    process.env.PDOCS_CJK_FONT = isolatedFile;
    const isolated = await detectCjkFont();
    assert.equal(isolated.status, 'ready');
    assert.equal(isolated.strategy, 'font-face', '相同文件名和字节不能冒充系统实际注册的字体路径');
    if (process.platform === 'linux' && font.family === 'WenQuanYi Zen Hei' && /\.ttc$/i.test(font.file)) {
      await assert.rejects(buildPdf(project, directory, html), (error: any) => error.code === 'PDF_CJK_FONT_UNAVAILABLE');
    }
  } finally {
    if (previous === undefined) delete process.env.PDOCS_CJK_FONT;
    else process.env.PDOCS_CJK_FONT = previous;
  }
});

test('显式字体不存在或文件无中文字形时停止中文PDF输出', async t => {
  const { project, directory } = await setup(t);
  const previous = process.env.PDOCS_CJK_FONT;
  try {
    process.env.PDOCS_CJK_FONT = join(project, 'missing.ttf');
    assert.equal((await detectCjkFont()).status, 'missing');
    await assert.rejects(buildPdf(project, directory), (error: any) => error.code === 'PDF_CJK_FONT_UNAVAILABLE' && /中文字体/.test(error.message));
    await writeFile(join(project, 'not-a-font.ttf'), 'font without CJK glyphs');
    process.env.PDOCS_CJK_FONT = join(project, 'not-a-font.ttf');
    assert.equal((await detectCjkFont()).status, 'missing');
  } finally {
    if (previous === undefined) delete process.env.PDOCS_CJK_FONT;
    else process.env.PDOCS_CJK_FONT = previous;
  }
});

test('未知课程角色和带符号链接的成品目录均不能写入', async t => {
  const { project, directory, course } = await setup(t);
  await assert.rejects(buildSlides(project, directory, { ...course, audience: ['missing-role'] }), /受众/);
  const outside = await mkdtemp(join(tmpdir(), 'pdocs outside '));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(join(project, 'build'), { recursive: true });
  await symlink(outside, join(project, 'build/product-docs'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(buildSlides(project, directory, course), /符号链接/);
});
