import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, object } from '../../schema/knowledge.ts';
import { artifactCommand } from '../../core/artifacts/registration.ts';
import { pinReferences, referencesStillCurrent, type ReferenceInput } from '../../core/artifacts/references.ts';
import { queryRevisions } from '../../core/knowledge/store.ts';
import { readOptional, validSubmissionId, writeJsonOnce } from '../../core/knowledge/transaction.ts';
import { canonicalProjectPath } from '../../core/paths.ts';
import { runSelection } from '../../core/selection/index.ts';
import { checkReader, imageExtension, packReader, portablePath, readExpanded, readRegular, sha, writeReader } from './reader.ts';
import { sampleMaker } from './sample.ts';
import { markdownMaker } from './markdown.ts';
import { siteMaker } from './site.ts';
import { pdfMaker } from './pdf.ts';
import { videoMaker } from './video.ts';
import { findSlides, renderSlides, prepareSlides, slideOptions, slidesMaker, type SlideOptions, type SlideRecord, type SlideUpdate } from './slides.ts';
import { MakerBlocked } from './types.ts';
import type { Diagnostic, Maker, Material, ReaderFile, Work } from './types.ts';

const area = '.product-docs/production';
const installed = area + '/installed.json';
const input = (id: string) => '.product-docs/inputs/production/' + id + '.json';
const preview = (id: string) => area + '/previews/' + id;
const delivery = (id: string) => 'build/product-docs/works/' + id;
const blocked = (code: string, detail = {}) => ({ status: 'blocked', code, ...detail });
const pinFiles = (files: ReaderFile[]) => files.map(file => [file.path, sha(file.bytes)]).sort((a, b) => a[0].localeCompare(b[0]));
const noControls = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= 240 && !/[\x00-\x1f\x7f]/.test(value);
const terms = (words: string[]) => words.map(word => word.normalize('NFKC').toLowerCase().trim());

type Source = { type: 'selection' } | { type: 'materials'; version: string; text: string; images: { path: string; label: string }[] };
type Audience = { role: string; purpose: string };
type Request = { format: string; title: string; source: Source; restricted: string[]; artifactId?: string; settings?: unknown; slides?: SlideOptions;
  audience?: Audience };
type Frozen = { fingerprint: string; source: object; material: Material; references: ReferenceInput[]; version: string; referenceTexts: string[]; sectionTargets?: string[];
  slides?: SlideRecord; slideUpdate?: SlideUpdate; notices?: Diagnostic[]; audience?: Audience; authorizationSeal?: string };
type Lock = { version: 1; input: string; format: string; maker: string; source: object; references: ReferenceInput[]; slides?: SlideRecord };
type Preview = Lock & { entry: string; files: string[][]; review?: object; notices?: Diagnostic[] };

function request(raw: unknown): Request {
  if (!object(raw) || !validSubmissionId(raw.format) || !noControls(raw.title) || !object(raw.source) ||
      raw.restricted !== undefined && (!Array.isArray(raw.restricted) || !raw.restricted.every(noControls)) ||
      raw.artifact_id !== undefined && (typeof raw.artifact_id !== 'string' || !/^artifact_[a-f0-9-]{36}$/.test(raw.artifact_id))) {
    throw new Error('制品请求需要格式、标题和材料来源，受限词及作品编号须有效');
  }
  const { source } = raw;
  if (raw.format === 'pptx' && raw.title.length > 120) throw new Error('课件标题最多 120 字');
  const slides = raw.format === 'pptx'
    ? slideOptions(raw.slides, raw.artifact_id !== undefined) ?? { businessName: raw.title }
    : undefined;
  const common = { format: raw.format, title: raw.title, restricted: terms((raw.restricted ?? []) as string[]),
    ...(slides ? { slides } : {}),
    ...(raw.format === 'pptx' || raw[raw.format] === undefined ? {} : { settings: raw[raw.format] }),
    ...(typeof raw.artifact_id === 'string' ? { artifactId: raw.artifact_id } : {}) };
  if (source.type === 'selection') return { ...common, source: { type: 'selection' } };
  const images = source.images ?? [];
  if (source.type !== 'materials' || !noControls(source.version) || !portablePath(source.text) ||
      !Array.isArray(images) || images.length > 50 || !images.every(item => object(item) && portablePath(item.path) && noControls(item.label))) {
    throw new Error('独立材料需要固定版本、项目相对文本路径及图片白名单');
  }
  let audience: Audience | undefined;
  if (raw.audience !== undefined) {
    const value = raw.audience;
    if (!object(value) || !noControls(value.role) || !noControls(value.purpose)) throw new Error('请指定交付受众的岗位和用途');
    audience = { role: value.role, purpose: value.purpose };
  }
  return { ...common, ...(audience && { audience }),
    source: { type: 'materials', version: source.version, text: source.text, images: images.map(({ path, label }) => ({ path, label })) } };
}

async function freezeMaterial(root: string, job: Request, maker: Maker): Promise<Frozen | ReturnType<typeof blocked>> {
  if (job.source.type === 'selection') {
    const selection = await runSelection(root, { export: false, sections: job.format === 'markdown' || maker.selectionSections, production: job.format === 'pdf', allowMissingImages: maker.selectionSections });
    const withoutImages = maker.selectionSections && 'internal' in selection && selection.internal?.diagnostics.every(item => item.code === 'IMAGE_UNAVAILABLE');
    if (selection.status !== 'completed' && !(selection.status === 'partial' && withoutImages) ||
        !('reader' in selection) || !selection.reader || !('internal' in selection) || !selection.internal) {
      return blocked('SELECTION_UNAVAILABLE_FOR_PRODUCTION', {
        reason: 'code' in selection ? selection.code : selection.status,
        diagnostics: 'internal' in selection ? selection.internal?.diagnostics : 'diagnostics' in selection ? selection.diagnostics : undefined,
      });
    }
    const head = await queryRevisions(root, false);
    if (!head.snapshots?.length) return blocked('KNOWLEDGE_VERSION_UNAVAILABLE');
    const { reader, internal } = selection;
    if (reader.images.length > 50) return blocked('TOO_MANY_IMAGES');
    const images = reader.images.map(image => ({ path: image.path, label: image.label, bytes: Buffer.from(image.data_base64, 'base64') }));
    const material: Material = { text: reader.text, language: internal.language, images, sections: reader.sections,
      selection: { role: internal.role, revision: internal.revision, items: internal.items } };
    const references = internal.items.filter(item => item.target.startsWith('claim_'))
      .map(item => ({ id: item.target, knowledge_revision: internal.revision }));
    const items = job.format === 'video' ? internal.items : internal.items.map(({ action, ...item }) => item);
    const source = { type: 'selection', ...internal, items, latest_knowledge_digest: head.snapshots[0].digest };
    const notices = withoutImages ? internal.diagnostics.map(item => ({ code: item.code, file: item.location ?? 'selection' })) : undefined;
    return { fingerprint: digest([job, reader, source]), source, material, references,
      audience: { role: internal.role, purpose: internal.purpose }, authorizationSeal: selection.authorizationSeal,
      version: internal.product_version, referenceTexts: selection.referenceTexts ?? [], sectionTargets: internal.items.map(item => item.target), notices };
  }
  const { source } = job;
  const text = await readRegular(root, source.text).catch(() => undefined);
  if (!text?.length) return blocked('MATERIAL_UNAVAILABLE', { diagnostics: [{ code: 'TEXT_MISSING', file: source.text }] });
  let decoded: string;
  try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(text); }
  catch { return blocked('MATERIAL_UNAVAILABLE', { diagnostics: [{ code: 'TEXT_ENCODING_INVALID', file: source.text }] }); }
  if (!decoded.trim()) return blocked('MATERIAL_UNAVAILABLE', { diagnostics: [{ code: 'TEXT_MISSING', file: source.text }] });
  const images = new Map<string, Material['images'][number]>();
  const diagnostics = [];
  const imagePins = [];
  for (const { path, label } of source.images) {
    const bytes = await readRegular(root, path).catch(() => undefined);
    const extension = bytes && imageExtension(path, bytes);
    if (!bytes || !extension) diagnostics.push({ code: bytes ? 'INVALID_IMAGE' : 'IMAGE_MISSING', file: path });
    else {
      const sha256 = sha(bytes);
      const location = 'images/' + sha256 + '.' + extension;
      imagePins.push({ path, sha256 });
      images.set(job.format === 'markdown' ? path : location, { path: location, label, bytes, sourcePath: path });
    }
  }
  if (diagnostics.length) return blocked('MATERIAL_UNAVAILABLE', { diagnostics });
  const pins = { ...source, text: { path: source.text, sha256: sha(text) }, images: imagePins };
  return { fingerprint: digest([job, pins]), source: pins, references: [], version: source.version, referenceTexts: [],
    audience: job.audience, material: { text: decoded, images: [...images.values()] } };
}

async function freeze(root: string, job: Request, maker: Maker) {
  const material = await freezeMaterial(root, job, maker);
  if (!job.slides || !('fingerprint' in material)) return material;
  try {
    const { record, update, pin } = await prepareSlides(root, job.artifactId, job.title, job.slides, material.material, material.source);
    return { ...material, slides: record, slideUpdate: update, fingerprint: digest([material.fingerprint, record, pin ?? null]) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return blocked(message.includes('Cannot find package') ? 'SLIDES_DEPENDENCIES_MISSING' : 'SLIDES_DESIGN_REVIEW_REQUIRED', { message });
  }
}

async function json(root: string, path: string) {
  const text = await readOptional(root, path);
  return text === undefined ? undefined : JSON.parse(text);
}

function imageReviewBinding(id: string, frozen: Frozen, files: string[][]) {
  const images = frozen.material.images.map(image => ({ path: image.path, sha256: sha(image.bytes) }));
  if (!images.length && !frozen.slideUpdate) return;
  return { batch: id,
    role: frozen.audience?.role ?? null, purpose: frozen.audience?.purpose ?? null,
    input_sha256: frozen.fingerprint, reader_sha256: digest(files), images,
    ...(frozen.authorizationSeal && { authorization_sha256: frozen.authorizationSeal }),
    ...(frozen.slideUpdate && { design_sha256: sha(frozen.slideUpdate.bytes) }) };
}

async function directoryExists(path: string) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && !info.isDirectory()) throw new Error('制品位置已被其他文件占用');
  return !!info;
}

async function promote(stage: string, target: string) {
  try { await rename(stage, target); }
  catch (error) {
    if (!await directoryExists(target)) throw error;
  }
}

// 受管制作器由显式目录注册。知识入口与通用登记不加载制作器。
export function production(makers: readonly Maker[]) {
  const catalog = new Map(makers.map(maker => [maker.format, maker]));
  if (catalog.size !== makers.length) throw new Error('制作器格式不可重复登记');
  return async (root: string, args: string[]) => {
    const [action, id] = args;
    if (action === 'slides-find' && catalog.has('pptx') && args.length <= 3 && args.slice(1).every(noControls)) {
      return findSlides(root, id, args[2]);
    }
    if (args.length === 1 && action === 'install') {
      await writeJsonOnce(root, installed, { version: 1 });
      return { status: 'completed', formats: [...catalog.keys()] };
    }
    if (args.length === 1 && action === 'uninstall') {
      await rm(await canonicalProjectPath(root, installed), { force: true });
      return { status: 'completed' };
    }
    if (args.length !== 2 || !validSubmissionId(id) || action !== 'preview' && action !== 'publish') {
      throw new Error('请使用 produce install、uninstall、preview <批次> 或 publish <批次>');
    }
    if ((await json(root, installed))?.version !== 1) return blocked('CONNECTOR_NOT_INSTALLED');
    const prior: Preview | undefined = await json(root, preview(id) + '/check.json');
    if (action === 'publish' && !prior) return blocked('PREVIEW_REQUIRED');
    const previousEntry = prior && preview(id) + '/reader/' + prior.entry;
    const loadRequest = async () => request(await json(root, input(id)));
    const job = await loadRequest().catch(() => undefined);
    if (!job) return prior ? blocked('INPUT_CHANGED', { preview: previousEntry }) : blocked('PRODUCTION_REQUEST_INVALID');
    const maker = catalog.get(job.format);
    if (!maker) return prior ? blocked('INPUT_CHANGED', { preview: previousEntry, cause: 'MAKER_NOT_REGISTERED' }) : blocked('MAKER_NOT_REGISTERED');
    const current = async () => freeze(root, await loadRequest(), maker);
    const frozen = await freeze(root, job, maker);
    const controlledPreview = object(prior?.source) && 'decision_seal' in prior.source;
    if (!('fingerprint' in frozen)) {
      const withholdPreview = controlledPreview && frozen.code === 'SELECTION_UNAVAILABLE_FOR_PRODUCTION';
      return prior ? blocked('INPUT_CHANGED', { ...(withholdPreview ? {} : { preview: previousEntry }), cause: frozen }) : frozen;
    }
    if (prior && (prior.input !== frozen.fingerprint || prior.maker !== maker.version)) return blocked('INPUT_CHANGED', { preview: previousEntry });
    const previousImageReview = prior && imageReviewBinding(id, frozen, prior.files);
    const stageParent = await canonicalProjectPath(root, area);
    const unchanged = async () => {
      const again = await current().catch(() => undefined);
      return again && 'fingerprint' in again && again.fingerprint === frozen.fingerprint &&
        again.authorizationSeal === frozen.authorizationSeal &&
        (await json(root, installed))?.version === 1;
    };
    if (action === 'preview') {
      if (previousEntry) return { status: 'completed', entry: previousEntry, ...(prior?.review && { review: prior.review }),
        image_review: previousImageReview,
        ...(prior?.notices?.length ? { diagnostics: prior.notices } : {}) };
      const target = await canonicalProjectPath(root, preview(id));
      await mkdir(await canonicalProjectPath(root, area + '/previews'), { recursive: true });
      const stage = await mkdtemp(join(stageParent, '.preview-'));
      try {
        const lock: Lock = { version: 1, input: frozen.fingerprint, format: maker.format,
          maker: maker.version, source: frozen.source, references: frozen.references, ...(frozen.slides ? { slides: frozen.slides } : {}) };
        await writeJsonOnce(stage, 'input.json', lock);
        const material = structuredCloneMaterial(frozen.material);
        const work = job.slides ? await renderSlides(job.title, material, frozen.slideUpdate, job.slides.teaching) :
          await maker.render(job.title, material, {
          settings: job.settings, version: frozen.version, referenceTexts: [...frozen.referenceTexts], restricted: [...job.restricted],
        });
        if ('code' in work) return { status: 'blocked', ...work };
        const diagnostics = work.diagnostics?.length ? work.diagnostics : await checkReader(maker, work, job.restricted);
        if (diagnostics.length) return blocked('READER_CHECK_FAILED', { diagnostics });
        const sectionRefs = work.sectionPages?.flatMap(({ section, page }) => {
          const target = frozen.sectionTargets?.[section];
          const ref = frozen.references.find(item => item.id === target);
          return ref ? [{ ...ref, page }] : [];
        });
        const refs = work.references ?? sectionRefs ?? frozen.references.flatMap<ReferenceInput>((ref, index) => {
          if (work.chapterByMaterial) {
            const chapter = work.chapterByMaterial[frozen.sectionTargets?.indexOf(ref.id) ?? -1];
            return chapter ? [{ ...ref, chapter }] : [];
          }
          const page = work.materialPages?.[index] ?? work.materialPage;
          return page === undefined ? [] : [{ ...ref, page }];
        });
        await pinReferences(root, refs);
        await mkdir(join(stage, 'reader'));
        await writeReader(join(stage, 'reader'), work.files);
        await writeJsonOnce(stage, 'check.json', { ...lock, references: refs, entry: work.entry, files: pinFiles(work.files),
          ...(work.review && { review: work.review }), ...(frozen.notices?.length ? { notices: frozen.notices } : {}) });
        if ('decision_seal' in frozen.source && !await unchanged()) return blocked('INPUT_CHANGED');
        await promote(stage, target);
        const saved: Preview = await json(root, preview(id) + '/check.json');
        if (saved.input !== lock.input || saved.maker !== lock.maker) return blocked('INPUT_CHANGED', { preview: preview(id) + '/reader/' + saved.entry });
        return { status: 'completed', entry: preview(id) + '/reader/' + saved.entry, ...(saved.review && { review: saved.review }),
          image_review: imageReviewBinding(id, frozen, saved.files),
          ...(saved.notices?.length ? { diagnostics: saved.notices } : {}) };
      } catch (error) {
        if (error instanceof MakerBlocked) return blocked(error.code, { message: error.message, diagnostics: error.diagnostics });
        if (job.slides) return blocked('SLIDES_RENDER_FAILED', { message: error instanceof Error ? error.message : String(error) });
        throw error;
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    if (!prior) return blocked('PREVIEW_REQUIRED');
    const source = await canonicalProjectPath(root, preview(id) + '/reader');
    const previewFiles = await readExpanded(source).catch(() => undefined);
    if (!previewFiles) return blocked('PREVIEW_CHANGED', { preview: previousEntry });
    const work: Work = { entry: prior.entry, files: previewFiles };
    const diagnostics = await checkReader(maker, work, job.restricted);
    if (diagnostics.length) return blocked('READER_CHECK_FAILED', { preview: previousEntry, diagnostics });
    if (digest(pinFiles(work.files)) !== digest(prior.files)) return blocked('PREVIEW_CHANGED', { preview: previousEntry });
    const checkRelease = async () => {
      if (maker.checkRelease) {
        try { maker.checkRelease(work, await json(root, input(id).replace(/\.json$/, '.' + maker.format + '-review.json')).catch(() => undefined)); }
        catch (error) {
          if (error instanceof MakerBlocked) return blocked(error.code, { preview: previousEntry, message: error.message });
          throw error;
        }
      }
      const binding = previousImageReview;
      if (!binding) return;
      const record = await json(root, input(id).replace(/\.json$/, '.image-review.json')).catch(() => undefined);
      const detail = { preview: previousEntry, image_review: binding };
      if (!binding.role || !binding.purpose || !object(record) || record.method !== 'manual' || !noControls(record.reviewer) ||
          !object(record.binding) || digest(record.binding) !== digest(binding) ||
          record.conclusion !== 'approved' && record.conclusion !== 'rejected') {
        return blocked('IMAGE_REVIEW_REQUIRED', { ...detail, message: '请明确读者岗位和用途，并复核当前成品实际呈现的图片与文字。' });
      }
      if (record.conclusion === 'rejected') return blocked('IMAGE_REVIEW_REJECTED', detail);
    };
    const reviewBlock = await checkRelease();
    if (reviewBlock) return reviewBlock;
    const refs = await pinReferences(root, prior.references);
    const referencesCurrent = () => referencesStillCurrent(root, refs.references, refs.references.map(ref => ref.digest));
    if (!await referencesCurrent()) return blocked('REFERENCE_INVALID', {
      preview: previousEntry, diagnostics: prior.references.map(ref => ({ file: prior.entry, page: ref.page, chapter: ref.chapter, scene: ref.scene, reference: ref.id })),
    });

    const target = await canonicalProjectPath(root, delivery(id));
    await mkdir(await canonicalProjectPath(root, 'build/product-docs/works'), { recursive: true });
    const entry = delivery(id) + '/reader/' + work.entry;
    const archive = delivery(id) + '/reader.tar.gz';
    const seal = (hash: string) => area + '/packages/' + id + '-' + hash + '.json';
    if (!await directoryExists(target)) {
      const stage = await mkdtemp(join(stageParent, '.delivery-'));
      try {
        const unpacked = await packReader(stage, work.files).catch(() => undefined);
        if (!unpacked) return blocked('PACKAGE_UNAVAILABLE', { preview: previousEntry, message: '无法创建或展开读者归档，请检查本机 tar 和可写空间后原批次重试' });
        const diagnostics = await checkReader(maker, { ...work, files: unpacked.files }, job.restricted);
        if (diagnostics.length || digest(pinFiles(unpacked.files)) !== digest(prior.files)) {
          return blocked('PACKAGE_CHECK_FAILED', { preview: previousEntry, diagnostics });
        }
        await rm(unpacked.copy, { recursive: true, force: true });
        await writeJsonOnce(root, seal(unpacked.archiveHash), { input: prior.input, files: prior.files });
        if (!await referencesCurrent() || !await unchanged()) return blocked('INPUT_CHANGED', controlledPreview ? {} : { preview: previousEntry });
        const reviewBlock = await checkRelease();
        if (reviewBlock) return reviewBlock;
        await promote(stage, target);
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    const [released, saved] = await Promise.all([
      readExpanded(join(target, 'reader')).catch(() => undefined),
      readRegular(root, archive).then(bytes => json(root, seal(sha(bytes)))).catch(() => undefined),
    ]);
    if (!released || saved?.input !== prior.input || digest(saved?.files ?? []) !== digest(prior.files) ||
        digest(pinFiles(released)) !== digest(prior.files)) return blocked('DELIVERY_CHANGED', { preview: previousEntry });
    if (!await referencesCurrent() || !await unchanged()) return blocked('INPUT_CHANGED', controlledPreview ? {} : { preview: previousEntry });
    const finalReviewBlock = await checkRelease();
    if (finalReviewBlock) return finalReviewBlock;

    try {
      const candidate = { items: [{ key: 'work', title: job.title, path: archive, stage: 'formal',
        ...(job.artifactId ? { artifact_id: job.artifactId } : job.slides ? { independent: true } : {}),
        ...(job.slides?.previousRevision ? { expected_revision: job.slides.previousRevision } : {}), references: prior.references }] };
      const path = '.product-docs/inputs/artifacts/' + id + '.json';
      await writeJsonOnce(root, path, candidate);
      if (digest(await json(root, path)) !== digest(candidate)) throw new Error('登记批次已由其他作品占用');
      return { status: 'completed', entry, archive, registration: await artifactCommand(root, ['plan', id]),
        ...(prior.notices?.length ? { diagnostics: prior.notices } : {}) };
    } catch (error) {
      return { status: 'completed', entry, archive,
        registration: blocked('REGISTRATION_PENDING', { message: error instanceof Error ? error.message : String(error) }) };
    }
  };
}

function structuredCloneMaterial(material: Material): Material {
  return { ...material, selection: structuredClone(material.selection), images: material.images.map(image => ({ ...image, bytes: Buffer.from(image.bytes) })) };
}

export const productionCommand = production([sampleMaker, markdownMaker, siteMaker, pdfMaker, videoMaker, slidesMaker]);
