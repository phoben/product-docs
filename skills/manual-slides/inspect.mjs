import { posix } from 'node:path';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import JSZip from 'jszip';
import { ruleChunks, ruleName, textHash } from './deck.mjs';

const presentationML = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const drawingML = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const relationML = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageML = 'http://schemas.openxmlformats.org/package/2006/relationships';
const allowed = /^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/(?:core|app|custom)\.xml|ppt\/(?:presentation|presProps|viewProps|tableStyles)\.xml|ppt\/media\/[\w.-]+\.(?:png|jpe?g)|ppt\/(?:notesSlides\/notesSlide|notesMasters\/notesMaster|slideLayouts\/slideLayout|slideMasters\/slideMaster|slides\/slide|theme\/theme)\d+\.xml|ppt\/(?:[^/]+\/)?_rels\/[\w.-]+\.xml\.rels)$/i;
const internal = /\.product-docs(?:[\\/]|\b)|(?:selection-grants|publication|maintenance|storyboard|receipt|internal-manifest)\.json\b|\b(?:artifact|claim|evidence)_[a-f0-9]{8}-|(?:product-docs|pdocs|ontowick)\s*:\s*(?:owner|begin|end)/iu;
const normalized = text => text.normalize('NFKC').toLowerCase();
const elements = (node, namespace, name) => [...node.getElementsByTagNameNS(namespace, name)];
const paragraphs = node => elements(node, drawingML, 'p').map(part => elements(part, drawingML, 't'));
const paragraphText = group => group.map(run => run.textContent).join('');
const shapeText = shape => paragraphs(shape).map(paragraphText).join('\n');

function parseXml(raw) {
  if (/<!DOCTYPE|<!ENTITY/i.test(raw)) throw new Error('不支持课件 XML 文档类型或实体声明');
  return new DOMParser({ onError: (_level, message) => { throw new Error(message); } }).parseFromString(raw, 'text/xml');
}

async function openDeck(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 20 * 1024 * 1024) throw new Error('课件须为不超过 20 MiB 的 PPTX');
  const zip = await JSZip.loadAsync(bytes);
  const members = Object.values(zip.files).filter(file => !file.dir);
  // 先检查 ZIP 声明的展开大小，避免为异常课件分配大量内存。
  const expandedSize = members.reduce((size, file) => size + file._data.uncompressedSize, 0);
  if (members.length > 2000 || !Number.isSafeInteger(expandedSize) || expandedSize > 64 * 1024 * 1024) {
    throw new Error('课件展开超过检查上限');
  }
  const xml = new Map();
  for (const file of members) {
    if (!allowed.test(file.name) || file.unsafeOriginalName !== file.name) throw new Error('含有未批准的课件部件 ' + file.name);
    if (!file.name.includes('/media/')) {
      const raw = await file.async('string');
      xml.set(file.name, { raw, doc: parseXml(raw) });
    }
  }
  const deck = xml.get('ppt/presentation.xml')?.doc;
  const rel = xml.get('ppt/_rels/presentation.xml.rels')?.doc;
  if (!deck || !rel) throw new Error('缺少课件或页面顺序声明');
  const links = new Map(elements(rel, packageML, 'Relationship').map(item => [item.getAttribute('Id'), item]));
  const slides = elements(deck, presentationML, 'sldId').map(item => {
    const link = links.get(item.getAttributeNS(relationML, 'id'));
    const target = link?.getAttribute('Target');
    const file = target && (target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('ppt', target)));
    if (!file || !/^ppt\/slides\/slide\d+\.xml$/.test(file) || !xml.has(file) ||
        link.getAttribute('Type') !== relationML + '/slide') throw new Error('课件页码关系失效');
    return file;
  });
  if (!slides.length || new Set(slides).size !== slides.length) throw new Error('课件页码重复或为空');
  return { zip, xml, slides };
}

export async function inspectDeck(bytes, restricted = []) {
  try {
    const { zip, xml, slides } = await openDeck(bytes);
    const findings = [];
    const terms = restricted.map(term => normalized(term).trim()).filter(Boolean);
    const check = (part, values) => {
      if (values.some(value => internal.test(value))) findings.push({ code: 'INTERNAL_MANIFEST', reference: part });
      if (values.some(value => terms.some(term => normalized(value).includes(term)))) {
        findings.push({ code: 'RESTRICTED_TERM', reference: part });
      }
    };
    for (const [part, { raw, doc }] of xml) {
      const runs = paragraphs(doc).map(paragraphText);
      const attributes = [...doc.getElementsByTagName('*')].flatMap(node => [...node.attributes].map(attr => attr.value));
      check(part, [raw, doc.documentElement.textContent, ...runs, ...attributes]);
      for (const relation of elements(doc, packageML, 'Relationship')) {
        const value = relation.getAttribute('Target');
        const parent = part === '_rels/.rels' ? '' : posix.dirname(posix.dirname(part));
        const target = value.startsWith('/') ? value.slice(1) : posix.normalize(posix.join(parent, value));
        if (relation.getAttribute('TargetMode') === 'External' || !zip.file(target)) {
          findings.push({ code: 'REFERENCE_INVALID', reference: part });
        }
      }
      if (/^ppt\/slides\/slide\d+\.xml$/.test(part) &&
          (!slides.includes(part) || ['0', 'false'].includes(doc.documentElement.getAttribute('show')))) {
        findings.push({ code: 'HIDDEN_SLIDE', reference: part });
      }
    }
    for (const file of Object.values(zip.files)) {
      if (file.dir || !file.name.startsWith('ppt/media/')) continue;
      const data = await file.async('nodebuffer');
      check(file.name, [data.toString('utf8')]);
    }
    return findings;
  } catch {
    return [{ code: 'INVALID_PPTX' }];
  }
}

export async function reviseDeck(bytes, originalHashes, currentTexts) {
  const { zip, xml, slides } = await openDeck(bytes);
  const pages = [];
  const dirty = new Set();
  const pageAnchors = slides.map(file => elements(xml.get(file).doc, presentationML, 'sp'));
  for (const [section, currentText] of currentTexts.entries()) {
    const previous = originalHashes[section];
    const current = ruleChunks(currentText);
    if (previous.length !== current.length) throw new Error('规则跨页结构已变化，请复核原课件的局部改版');
    for (const [part, text] of current.entries()) {
      const name = ruleName(section, part);
      const matches = pageAnchors.flatMap((shapes, index) => shapes.filter(shape =>
        elements(shape, presentationML, 'cNvPr').some(item => item.getAttribute('name') === name)).map(shape => ({ shape, index })));
      if (matches.length !== 1 || textHash(shapeText(matches[0].shape)) !== previous[part]) {
        throw new Error('课件中待更新的原规则已移动到无法识别的位置或经过改写');
      }
      const { shape, index } = matches[0];
      pages.push({ section, part, page: index + 1 });
      if (previous[part] === textHash(text)) continue;
      const existing = paragraphs(shape);
      const replacement = text.split('\n');
      if (existing.length !== replacement.length) throw new Error('规则段落结构已变化，请复核原课件的局部改版');
      for (const [line, runs] of existing.entries()) {
        let rest = replacement[line];
        if (!runs.length && rest) throw new Error('课件缺少待更新的正文对象');
        for (const [index, run] of runs.entries()) {
          const chars = [...rest];
          const length = index === runs.length - 1 ? chars.length : [...run.textContent].length;
          run.textContent = chars.slice(0, length).join('');
          rest = chars.slice(length).join('');
        }
      }
      dirty.add(slides[index]);
    }
  }
  for (const file of dirty) zip.file(file, new XMLSerializer().serializeToString(xml.get(file).doc));
  return { bytes: dirty.size ? await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : bytes, pages };
}
