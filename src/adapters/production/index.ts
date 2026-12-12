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
import { findSlides, prepareSlides, slideOptions, slidesMaker, type SlideOptions, type SlideRecord, type SlideUpdate } from './slides.ts';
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
type Request = { format: string; title: string; source: Source; restricted: string[]; artifactId?: string; slides?: SlideOptions };
type Frozen = { fingerprint: string; source: object; material: Material; references: ReferenceInput[];
  sectionReferences?: (ReferenceInput | undefined)[]; slides?: SlideRecord; slideUpdate?: SlideUpdate; notices?: Diagnostic[] };
type Lock = { version: 1; input: string; format: string; maker: string; source: object; references: ReferenceInput[]; slides?: SlideRecord };
type Preview = Lock & { entry: string; files: string[][]; notices?: Diagnostic[] };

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
    ...(typeof raw.artifact_id === 'string' ? { artifactId: raw.artifact_id } : {}) };
  if (source.type === 'selection') return { ...common, source: { type: 'selection' } };
  const images = source.images ?? [];
  if (source.type !== 'materials' || !noControls(source.version) || !portablePath(source.text) ||
      !Array.isArray(images) || images.length > 50 || !images.every(item => object(item) && portablePath(item.path) && noControls(item.label))) {
    throw new Error('独立材料需要固定版本、项目相对文本路径及图片白名单');
  }
  return { ...common, source: { type: 'materials', version: source.version, text: source.text, images: images.map(({ path, label }) => ({ path, label })) } };
}

async function freezeMaterial(root: string, job: Request, maker: Maker): Promise<Frozen | ReturnType<typeof blocked>> {
  if (job.source.type === 'selection') {
    const selection = await runSelection(root, { export: false, ...(maker.selectionSections ? { sections: true } : {}) });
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
    const sections = 'sections' in selection ? selection.sections : undefined;
    const material = { text: reader.text, language: internal.language, images, ...(sections ? { sections } : {}) };
    const sectionReferences = internal.items.map(item => item.target.startsWith('claim_')
      ? { id: item.target, knowledge_revision: internal.revision } : undefined);
    const references = sectionReferences.filter(ref => ref !== undefined);
    const source = { type: 'selection', ...internal, latest_knowledge_digest: head.snapshots[0].digest };
    const notices = withoutImages ? internal.diagnostics.map(item => ({ code: item.code, file: item.location ?? 'selection' })) : undefined;
    return { fingerprint: digest(sections ? [job, reader, source, sections] : [job, reader, source]),
      source, material, references, sectionReferences, notices };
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
      images.set(location, { path: location, label, bytes });
    }
  }
  if (diagnostics.length) return blocked('MATERIAL_UNAVAILABLE', { diagnostics });
  const pins = { ...source, text: { path: source.text, sha256: sha(text) }, images: imagePins };
  return { fingerprint: digest([job, pins]), source: pins, references: [], material: { text: decoded, images: [...images.values()] } };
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
    if (!('fingerprint' in frozen)) return prior ? blocked('INPUT_CHANGED', { preview: previousEntry, cause: frozen }) : frozen;
    if (prior && (prior.input !== frozen.fingerprint || prior.maker !== maker.version)) return blocked('INPUT_CHANGED', { preview: previousEntry });
    const stageParent = await canonicalProjectPath(root, area);
    const unchanged = async () => {
      const again = await current().catch(() => undefined);
      return again && 'fingerprint' in again && again.fingerprint === frozen.fingerprint &&
        (await json(root, installed))?.version === 1;
    };
    if (action === 'preview') {
      if (previousEntry) return { status: 'completed', entry: previousEntry, ...(prior?.notices?.length ? { diagnostics: prior.notices } : {}) };
      const target = await canonicalProjectPath(root, preview(id));
      await mkdir(await canonicalProjectPath(root, area + '/previews'), { recursive: true });
      const stage = await mkdtemp(join(stageParent, '.preview-'));
      try {
        const lock: Lock = { version: 1, input: frozen.fingerprint, format: maker.format,
          maker: maker.version, source: frozen.source, references: frozen.references, ...(frozen.slides ? { slides: frozen.slides } : {}) };
        await writeJsonOnce(stage, 'input.json', lock);
        let work: Work;
        try {
          const material = structuredCloneMaterial(frozen.material);
          work = maker === slidesMaker ? await slidesMaker.render(job.title, material, frozen.slideUpdate, job.slides?.teaching) :
            await maker.render(job.title, material);
        } catch (error) {
          if (!job.slides) throw error;
          return blocked('SLIDES_RENDER_FAILED', { message: error instanceof Error ? error.message : String(error) });
        }
        const diagnostics = await checkReader(maker, work, job.restricted);
        if (diagnostics.length) return blocked('READER_CHECK_FAILED', { diagnostics });
        const refs = work.materialPages ? work.materialPages.flatMap(({ section, page }) => {
          const ref = frozen.sectionReferences?.[section];
          return ref ? [{ ...ref, page }] : [];
        }) : work.materialPage === undefined ? [] : frozen.references.map(ref => ({ ...ref, page: work.materialPage }));
        await pinReferences(root, refs);
        await mkdir(join(stage, 'reader'));
        await writeReader(join(stage, 'reader'), work.files);
        await writeJsonOnce(stage, 'check.json', { ...lock, references: refs, entry: work.entry, files: pinFiles(work.files),
          ...(frozen.notices?.length ? { notices: frozen.notices } : {}) });
        await promote(stage, target);
        const saved: Preview = await json(root, preview(id) + '/check.json');
        if (saved.input !== lock.input || saved.maker !== lock.maker) return blocked('INPUT_CHANGED', { preview: preview(id) + '/reader/' + saved.entry });
        return { status: 'completed', entry: preview(id) + '/reader/' + saved.entry,
          ...(saved.notices?.length ? { diagnostics: saved.notices } : {}) };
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
    const refs = await pinReferences(root, prior.references);
    const referencesCurrent = () => referencesStillCurrent(root, refs.references, refs.references.map(ref => ref.digest));
    if (!await referencesCurrent()) return blocked('REFERENCE_INVALID', {
      preview: previousEntry, diagnostics: prior.references.map(ref => ({ file: prior.entry, page: ref.page, reference: ref.id })),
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
        if (!await referencesCurrent() || !await unchanged()) return blocked('INPUT_CHANGED', { preview: previousEntry });
        await promote(stage, target);
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    const [released, saved] = await Promise.all([
      readExpanded(join(target, 'reader')).catch(() => undefined),
      readRegular(root, archive).then(bytes => json(root, seal(sha(bytes)))).catch(() => undefined),
    ]);
    if (!released || saved?.input !== prior.input || digest(saved?.files ?? []) !== digest(prior.files) ||
        digest(pinFiles(released)) !== digest(prior.files)) return blocked('DELIVERY_CHANGED', { preview: previousEntry });
    if (!await referencesCurrent() || !await unchanged()) return blocked('INPUT_CHANGED', { preview: previousEntry });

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
  return { ...material, images: material.images.map(image => ({ ...image, bytes: Buffer.from(image.bytes) })) };
}

export const productionCommand = production([sampleMaker, slidesMaker]);
