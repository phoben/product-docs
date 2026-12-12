import type { Maker } from './types.ts';

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, char => entities[char]);

export const sampleMaker: Maker = {
  format: 'html',
  version: '1',
  allow: path => path === 'index.html' || /^images\/[a-f0-9]{64}\.(?:png|jpg|webp)$/.test(path),
  render(title, material) {
    const imageLines = new Set(material.images.map(image => `${image.label}（${image.path}）`));
    const text = material.text.split('\n').filter(line => !imageLines.has(line)).join('\n').trim();
    const pictures = material.images.map(({ path, label }) =>
      `<figure><img src="${escape(path)}" alt="${escape(label)}"><figcaption>${escape(label)}</figcaption></figure>`);
    const html = ['<!doctype html>', `<html lang="${escape(material.language ?? 'zh-CN')}">`, '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<title>${escape(title)}</title>`,
      '<style>body{font:1.125rem/1.7 system-ui,sans-serif;max-width:48rem;margin:auto;padding:2rem;color:#172734}h1{line-height:1.25}img{max-width:100%;height:auto}figure{margin:1rem 0}figcaption{color:#40556a}.content{white-space:pre-wrap}</style>',
      `<main><h1>${escape(title)}</h1>`, `<div class="content">${escape(text)}</div>`, ...pictures, '</main>', '</html>'].join('\n');
    return { entry: 'index.html', materialPage: 1,
      files: [{ path: 'index.html', bytes: Buffer.from(html) }, ...material.images.map(({ path, bytes }) => ({ path, bytes }))] };
  },
};
