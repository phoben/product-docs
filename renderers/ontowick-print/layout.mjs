import MarkdownIt from 'markdown-it';

const escape = text => String(text).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const styles = String.raw`
@page {
  size: A4;
  margin: 17mm 17mm 19mm;
  @bottom-center { content: counter(page) " / " counter(pages); color: #333; font: 9pt sans-serif; }
}
* { box-sizing: border-box; }
body { margin: 0; color: #111; font: 11pt/1.55 "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "WenQuanYi Zen Hei", sans-serif; }
header { border-top: 2pt solid #222; border-bottom: 0.7pt solid #555; padding: 6mm 0 3mm; margin-bottom: 5mm; break-inside: avoid; }
h1, h2, h3, h4, h5, h6 { line-height: 1.3; overflow-wrap: anywhere; break-after: avoid; break-inside: avoid; }
h1 { font-size: 22pt; margin: 0 0 2mm; }
article h2, nav h2 { font-size: 15pt; margin: 5mm 0 1.5mm; }
h3, h4, h5, h6 { font-size: 12pt; margin: 4mm 0 1.5mm; }
p, ul, ol { margin: 0 0 2.5mm; overflow-wrap: anywhere; orphans: 2; widows: 2; }
article p:has(+ figure) { break-after: avoid; }
li { margin-bottom: 1mm; }
a { color: inherit; text-decoration: underline; }
.version, figcaption { font-size: 9.5pt; color: #333; }
figure { margin: 4mm auto; break-inside: avoid; text-align: center; }
figure img { display: block; margin: auto; max-width: 100%; max-height: 145mm; object-fit: contain; filter: grayscale(1); }
figcaption { margin-top: 1.5mm; overflow-wrap: anywhere; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; margin: 2mm 0 4mm; font-size: 10pt; }
thead { display: table-header-group; break-inside: avoid; }
tr { break-inside: avoid; }
th, td { border: 0.6pt solid #555; padding: 1.5mm 2mm; text-align: left; overflow-wrap: anywhere; vertical-align: top; }
th { background: #ededed; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
blockquote { margin: 2mm 0; padding-left: 3mm; border-left: 1pt solid #555; }
nav { padding: 2mm 0 4mm; }
`;

function imageType(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  throw Object.assign(new Error('配图须为可读取的 PNG、JPEG 或 WebP'), { code: 'INVALID_IMAGE' });
}

export function layout(title, material, version) {
  const markdown = new MarkdownIt().disable(['link', 'image', 'autolink']);
  const headings = [];
  markdown.core.ruler.after('inline', 'print_heading', state => {
    for (const [index, token] of state.tokens.entries()) {
      if (token.type !== 'heading_open') continue;
      const line = state.tokens[index + 1];
      const text = line.children.filter(part => ['text', 'code_inline'].includes(part.type)).map(part => part.content).join('');
      const id = 'section-' + (headings.length + 1);
      headings.push({ id, text, toc: Number(token.tag[1]) <= 2 });
      token.attrSet('id', id);
      if (token.tag === 'h1') {
        token.tag = 'h2';
        state.tokens[index + 2].tag = 'h2';
      }
    }
  });
  const imageMarkers = new Map();
  for (const image of material.images) {
    imageMarkers.set('[图片：' + image.label + ']', image);
    imageMarkers.set(image.label + '（' + image.path + '）', image);
  }
  const placed = new Set();
  const figure = ({ bytes, label }) => '<figure><img src="data:image/' + imageType(bytes) + ';base64,' +
    bytes.toString('base64') + '" alt="' + escape(label) + '"><figcaption>' + escape(label) + '</figcaption></figure>';
  const chunks = [];
  let paragraph = [];
  for (const line of material.text.split(/\r?\n/)) {
    const image = imageMarkers.get(line.trim());
    if (!image) { paragraph.push(line); continue; }
    chunks.push(markdown.render(paragraph.join('\n')), figure(image));
    paragraph = [];
    placed.add(image);
  }
  chunks.push(markdown.render(paragraph.join('\n')), ...material.images.filter(image => !placed.has(image)).map(figure));
  const sections = headings.filter(heading => heading.toc);
  const contents = sections.length >= 4 && material.text.length >= 650
    ? '<nav aria-label="目录"><h2>目录</h2><ol>' + sections.map(({ id, text }) =>
      '<li><a href="#' + id + '">' + escape(text) + '</a></li>').join('') + '</ol></nav>' : '';
  const html = '<!doctype html><html lang="' + escape(material.language || 'zh-CN') +
    '"><meta charset="utf-8"><title>' + escape(title) + '</title><style>' + styles +
    '</style><header><h1>' + escape(title) + '</h1><div class="version">版本 ' + escape(version) +
    '</div></header>' + contents + '<article>' + chunks.join('\n') + '</article></html>';
  return { html, headings: headings.map(heading => heading.text).filter(Boolean), contents: !!contents };
}
