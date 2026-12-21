import PptxGenJS from 'pptxgenjs';
import { createHash } from 'node:crypto';

const canvas = { w: 40 / 3, h: 7.5 };
const ink = '143149';
const blue = '175A82';
const font = 'Microsoft YaHei';

function page(pptx, title, label) {
  const slide = pptx.addSlide();
  slide.background = { color: 'F6F8FA' };
  slide.addText(label, {
    x: 0.72, y: 0.35, w: 11.9, h: 0.35, fontFace: font, fontSize: 14, color: blue, margin: 0,
  });
  slide.addText(title, {
    x: 0.72, y: 0.83, w: 11.9, h: 1.52, fontFace: font, fontSize: title.length > 62 ? 23 : 29, bold: true,
    color: ink, valign: 'mid', margin: 0, fit: 'shrink',
  });
  return slide;
}

function body(slide, content, options = {}) {
  slide.addText(content, {
    x: 0.75, y: 2.65, w: 11.8, h: 4.1, fontFace: font, fontSize: 23,
    color: ink, margin: 0, valign: 'top', fit: 'shrink', ...options,
  });
}

export function imageGeometry(bytes, path) {
  if (path.endsWith('.png') && bytes.length >= 33 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.toString('ascii', 12, 16) === 'IHDR') {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width && height) return { width, height, mime: 'png' };
  }
  if (/\.jpe?g$/i.test(path) && bytes[0] === 255 && bytes[1] === 216) {
    for (let at = 2; at + 8 < bytes.length;) {
      if (bytes[at++] !== 255) break;
      while (bytes[at] === 255) at++;
      const marker = bytes[at++];
      if (marker === 217 || marker === 218 || at + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(at);
      if (length < 2 || at + length > bytes.length) break;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && length >= 8) {
        const height = bytes.readUInt16BE(at + 3);
        const width = bytes.readUInt16BE(at + 5);
        if (width && height) return { width, height, mime: 'jpeg' };
      }
      at += length;
    }
  }
  throw new Error('课件图片应为可读取尺寸的 PNG 或 JPEG');
}

export function ruleChunks(text) {
  const chars = [...text.trim().replace(/\r\n?/g, '\n')];
  const chunks = [];
  while (chars.length) {
    let end = Math.min(320, chars.length);
    if (chars.length > end) {
      const stop = chars.slice(160, end).findLastIndex(char => /[。！？；\n]/u.test(char));
      if (stop >= 0) end = 161 + stop;
    }
    chunks.push(chars.splice(0, end).join('').trim());
  }
  return chunks.filter(Boolean);
}

export const ruleName = (section, part) => `课堂规则 ${section + 1}.${part + 1}`;
export const textHash = text => createHash('sha256').update(text).digest('hex');

export function teachingOptions(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.entries(input).some(([key, value]) =>
    !['goals', 'practice', 'speaker_notes'].includes(key) || typeof value !== 'string' ||
    !value.trim() || value.length > 250 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))) {
    throw new Error('教学内容支持目标、练习情境和讲者提示，每项最多 250 字');
  }
  return input;
}

export async function makeDeck(title, sections, teaching = {}) {
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = title;
  pptx.author = '';
  pptx.company = '';
  pptx.theme = { headFontFace: font, bodyFontFace: font };
  const cover = page(pptx, title, '岗位实操课');
  body(cover, teaching.goals ?? '学完后，能说出操作前要核对什么、从哪里判断结果，以及遇到异常时怎样处理。');
  cover.addNotes('请学员先说说做过哪些相关操作，再沿着本课的示例和练习核对关键判断。');

  const pages = [];
  let number = 1;
  for (const [sectionIndex, section] of sections.entries()) {
    for (const [part, chunk] of ruleChunks(section.text).entries()) {
      const slide = page(pptx, part === 0 ? '操作前先判断' : '继续核对适用条件', '操作要点');
      body(slide, chunk, { objectName: ruleName(sectionIndex, part) });
      slide.addNotes('请学员指出适用条件、操作后的状态和需要暂停的情形，再用自己的话说明原因。');
      pages.push({ section: sectionIndex, part, page: ++number });
    }
    for (const image of section.images) {
      const slide = page(pptx, image.label, '画面演示');
      const { width, height, mime } = imageGeometry(image.bytes, image.path);
      const scale = Math.min(11.8 / width, 4.6 / height);
      const w = width * scale;
      const h = height * scale;
      slide.addImage({ data: `image/${mime};base64,${image.bytes.toString('base64')}`,
        x: (canvas.w - w) / 2, y: 2.45 + (4.6 - h) / 2, w, h, altText: image.label });
      slide.addNotes('按画面指出入口、核对项和结果位置。请学员先找，再讲解。');
      number++;
    }
  }

  const practice = page(pptx, '轮到你做判断', '判断练习');
  body(practice, teaching.practice ?? '拿到一张新的单据。你会先核对什么？\n\n请说出可以继续和应该暂停的条件，并指出到哪里核对操作结果。');
  practice.addNotes(teaching.speaker_notes ?? '等学员回答后，再请大家回看操作要点。追问适用条件、处理人和结果位置，要求指出依据。');
  return { bytes: await pptx.write({ outputType: 'nodebuffer', compression: true }), pages };
}
