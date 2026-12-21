import { readRegistry, type Revision } from '../../core/artifacts/store.ts';
import { readOptional, validSubmissionId } from '../../core/knowledge/transaction.ts';
import { digest, object } from '../../schema/knowledge.ts';
import { portablePath, readRegular, sha } from './reader.ts';
import type { Maker, Material, Work } from './types.ts';

const filename = 'training.pptx';
const archivePath = /^build\/product-docs\/works\/([a-z0-9_-]+)\/reader\.tar\.gz$/;

export type SlideOptions = { businessName: string; previousRevision?: number; design?: string; teaching?: unknown };
export type SlideRecord = { business_name: string; scope: string[]; sections: { target: string; hashes: string[]; images: string[] }[] };
export type SlideUpdate = { bytes: Buffer; originalHashes: string[][] };

export function slideOptions(raw: unknown, update: boolean): SlideOptions | undefined {
  if (raw === undefined && !update) return;
  if (!object(raw) || typeof raw.business_name !== 'string' || !raw.business_name.trim() || raw.business_name.length > 120 ||
      /[\x00-\x1f\x7f]/.test(raw.business_name) ||
      Object.keys(raw).some(key => !['business_name', 'previous_revision', 'design', 'teaching'].includes(key)) ||
      (update ? typeof raw.previous_revision !== 'number' || !Number.isSafeInteger(raw.previous_revision) || raw.previous_revision < 1 :
        raw.previous_revision !== undefined || raw.design !== undefined) ||
      update && raw.teaching !== undefined ||
      raw.design !== undefined && (!portablePath(raw.design) || !/\.pptx$/i.test(raw.design) || /^build\//i.test(raw.design))) {
    throw new Error('课件需要有效业务名称。更新时须指定原登记修订，设计稿请另存为项目内 PPTX');
  }
  return { businessName: raw.business_name.trim(),
    ...(typeof raw.previous_revision === 'number' ? { previousRevision: raw.previous_revision } : {}),
    ...(typeof raw.design === 'string' ? { design: raw.design } : {}),
    ...(raw.teaching === undefined ? {} : { teaching: raw.teaching }) };
}

async function storedSlides(root: string, receipt: Revision) {
  const id = archivePath.exec(receipt.path)?.[1];
  if (!validSubmissionId(id)) return;
  const raw = await readOptional(root, `.product-docs/production/previews/${id}/check.json`);
  const check = raw && JSON.parse(raw);
  if (!check || check.format !== 'pptx' || !check.slides || check.entry !== filename) return;
  return { record: check.slides as SlideRecord, files: check.files as string[][],
    entry: `build/product-docs/works/${id}/reader/${filename}` };
}

export async function findSlides(root: string, title?: string, business?: string) {
  const state = await readRegistry(root);
  const choices = [];
  for (const revisions of state.artifacts.values()) {
    const latest = revisions.at(-1)!;
    if (title && latest.title !== title) continue;
    const saved = await storedSlides(root, latest);
    if (!saved || business && saved.record.business_name !== business) continue;
    choices.push({ id: latest.id, title: latest.title, revision: latest.revision, entry: saved.entry,
      business_name: saved.record.business_name, references: latest.references });
  }
  if (choices.length === 1) return { status: 'completed', work: choices[0] };
  if (!title) return { status: 'completed', works: choices };
  return { status: 'blocked', code: choices.length ? 'SLIDES_TITLE_AMBIGUOUS' : 'SLIDES_NOT_FOUND', choices };
}

export async function prepareSlides(root: string, id: string | undefined, title: string, options: SlideOptions,
  material: Material, source: object) {
  const { ruleChunks, textHash } = await import('../../../renderers/manual-slides/deck.mjs');
  if (!object(source)) throw new Error('课件选集信息不可用');
  const targets = Array.isArray(source.items) ? source.items.map(item => String(item.target)) : [];
  const scope = [source.scope, source.role, source.purpose, source.language].filter((item): item is string => typeof item === 'string');
  const record: SlideRecord = { business_name: options.businessName, scope,
    sections: (material.sections ?? []).map((section, index) => ({
      target: targets[index], hashes: ruleChunks(section.text).map(textHash),
      images: section.images.map(({ path }) => digest([path, material.images.find(image => image.path === path)?.label])),
    })) };
  if (!id) return { record };

  const { artifacts } = await readRegistry(root);
  const receipt = artifacts.get(id)?.find(item => item.revision === options.previousRevision);
  if (!receipt || receipt.title !== title || !material.sections) throw new Error('请先定位同一项已登记课件及其选集');
  if (typeof source.revision !== 'number' || receipt.references.some(reference => reference.knowledge_revision > Number(source.revision))) {
    throw new Error('当前选集早于原课件引用的知识修订');
  }
  const saved = await storedSlides(root, receipt);
  if (!saved || saved.record.business_name !== record.business_name ||
      digest(saved.record.scope) !== digest(record.scope) ||
      digest(saved.record.sections.map(({ target, images }) => [target, images])) !==
        digest(record.sections.map(({ target, images }) => [target, images]))) {
    throw new Error('原课件的业务范围、规则顺序或授权图片已变化，请复核设计稿后重新制作');
  }
  if (sha(await readRegular(root, receipt.path)) !== receipt.sha256) throw new Error('原登记归档已变化，请恢复后重试');
  const bytes = await readRegular(root, options.design ?? saved.entry);
  if (!options.design && saved.files.find(([path]) => path === filename)?.[1] !== sha(bytes)) {
    throw new Error('原交付课件已变化，请恢复旧文件并另存讲师设计稿后重试');
  }
  return { record, update: { bytes, originalHashes: saved.record.sections.map(section => section.hashes) },
    pin: [receipt.id, receipt.revision, receipt.sha256, sha(bytes)] };
}

export async function renderSlides(title: string, material: Material, update?: SlideUpdate, teaching?: unknown): Promise<Work> {
  const { makeDeck, teachingOptions } = await import('../../../renderers/manual-slides/deck.mjs');
  const images = new Map(material.images.map(image => [image.path, image]));
  const sections = material.sections?.map(section => ({
    text: section.text,
    images: section.images.map(({ path }) => images.get(path)!),
  })) ?? [{ text: material.text, images: material.images }];
  const { bytes, pages } = update
    ? await (await import('../../../renderers/manual-slides/inspect.mjs')).reviseDeck(update.bytes, update.originalHashes, sections.map(section => section.text))
    : await makeDeck(title, sections, teachingOptions(teaching));
  return { entry: filename, files: [{ path: filename, bytes }], sectionPages: pages };
}

export const slidesMaker: Maker = {
  format: 'pptx',
  version: 'pptxgenjs-4.0.1-lesson-1',
  allow: path => path === filename,
  selectionSections: true,
  render: (title, material) => renderSlides(title, material),
  async inspect(file, _paths, restricted) {
    const { inspectDeck } = await import('../../../renderers/manual-slides/inspect.mjs');
    return (await inspectDeck(file.bytes, restricted)).map(item => ({ file: file.path, ...item }));
  },
};
