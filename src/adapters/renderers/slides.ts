import PptxGenJS from 'pptxgenjs';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { validatePackage } from '../../schema/index.ts';
import { publicationDirectory } from './common.ts';

export interface CourseInput {
  title: string;
  audience: string[];
  duration_minutes: number;
  feature_ids: string[];
  learning_goals: string[];
}
function plainMarkdown(text: string) {
  return text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '').replace(/\*\*|__|`/g, '').trim();
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export async function buildSlides(project: string, packageDirectory: string, course: CourseInput) {
  if (!course.title || course.audience.length === 0 || course.feature_ids.length === 0 || course.learning_goals.length === 0
    || !Number.isFinite(course.duration_minutes) || course.duration_minutes <= 0) throw new Error('课程需要标题、受众、功能范围、学习目标和有效时长。');
  const checked = await validatePackage(packageDirectory);
  if (!checked.valid) throw new Error(`资料校验未通过 ${JSON.stringify(checked.diagnostics)}`);
  const root = await realpath(packageDirectory);
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8'));
  const roles = new Set(catalog.roles.map((role: any) => role.id));
  if (course.audience.some(role => !roles.has(role))) throw new Error('课程受众应使用资料包中的角色编号。');
  const selected = new Set<string>();
  const blockIds = new Set<string>();
  const assetIds = new Set<string>();
  function references(value: any) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.block_id === 'string' && typeof value.file === 'string') blockIds.add(value.block_id);
    if (Array.isArray(value.asset_refs)) for (const id of value.asset_refs) assetIds.add(id);
    for (const child of Object.values(value)) references(child);
  }
  for (const id of course.feature_ids) {
    const feature = checked.entities.get(id);
    if (feature?.kind !== 'feature') throw new Error(`课程功能不存在：${id}`);
    if (!(feature.value.role_ids as string[]).some(role => course.audience.includes(role))) throw new Error('课程受众不适用所选功能。');
    selected.add(id); references(feature.value);
  }
  for (const entity of checked.entities.values()) if (entity.kind === 'journey' && selected.has(String(entity.value.feature_id))
    && (entity.value.role_ids as string[]).some(role => course.audience.includes(role))) {
    selected.add(entity.id); references(entity.value);
    for (const step of entity.value.steps as any[]) selected.add(step.id);
  }
  for (const role of course.audience) {
    const supportsFeature = [...selected].some(id => checked.entities.get(id)?.kind === 'feature'
      && (checked.entities.get(id)!.value.role_ids as string[]).includes(role));
    const supportsJourney = [...selected].some(id => checked.entities.get(id)?.kind === 'journey'
      && (checked.entities.get(id)!.value.role_ids as string[]).includes(role));
    if (!supportsFeature || !supportsJourney) throw new Error('所选功能和流程没有覆盖课程的每个受众角色。');
  }
  const output = await publicationDirectory(project, 'slides');
  // 上游类型声明在 NodeNext 下多包了一层 default，运行时导出仍为构造函数。
  const pptx = new (PptxGenJS as unknown as typeof PptxGenJS.default)();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = 'Product Docs';
  pptx.subject = '依据已保存产品资料制作的培训课件';
  pptx.title = course.title;
  pptx.theme = { headFontFace: 'Microsoft YaHei', bodyFontFace: 'Microsoft YaHei' };
  const addPage = (title: string, text: string, notes: string) => {
    const slide = pptx.addSlide();
    slide.addText(title, { x: 0.6, y: 0.4, w: 12, h: 0.65, fontSize: 28, bold: true, color: '17324D' });
    slide.addText(text, { x: 0.7, y: 1.4, w: 11.9, h: 5.4, fontSize: 22, breakLine: false, valign: 'top', color: '202C36', fit: 'shrink' });
    slide.addNotes(notes);
  };
  addPage(course.title, `学习目标\n${course.learning_goals.join('\n')}\n\n建议时长 ${course.duration_minutes} 分钟`, '请按课程目标讲解。业务操作以随后引用的资料正文为准。');
  const files = new Set<string>(['manifest.json', 'catalog.json']);
  for (const id of selected) files.add(checked.entities.get(id)!.file);
  for (const id of blockIds) {
    const block = checked.blocks.get(id)!;
    files.add(block.file);
    const text = plainMarkdown(block.text);
    const lines = text.split('\n');
    const title = lines[0] || course.title;
    const content = lines.slice(1).join('\n').trim() || text;
    for (let start = 0; start < content.length; start += 700) {
      const chunk = content.slice(start, start + 700);
      addPage(start ? `${title}（续）` : title, chunk, text);
    }
  }
  for (const id of assetIds) {
    const asset = checked.entities.get(id)!;
    selected.add(id); files.add(asset.file); files.add(String(asset.value.file));
    const path = join(root, String(asset.value.file));
    const slide = pptx.addSlide();
    slide.addText('操作画面', { x: 0.6, y: 0.4, w: 12, h: 0.6, fontSize: 28, bold: true });
    const bytes = await readFile(path);
    const extension = path.split('.').at(-1)?.toLowerCase();
    if (!['png', 'jpg', 'jpeg'].includes(extension ?? '')) throw new Error('课件当前支持 PNG 或 JPEG 正式素材，请先转换其他图片格式。');
    const data = `image/${extension === 'jpg' ? 'jpeg' : extension};base64,${bytes.toString('base64')}`;
    slide.addImage({ data, x: 0.7, y: 1.25, w: 11.9, h: 5.7, sizing: { type: 'contain', w: 11.9, h: 5.7 } });
    slide.addNotes('请结合对应操作步骤说明画面与结果，保持原资料中的适用条件。');
  }
  await pptx.writeFile({ fileName: join(output, 'training.pptx') });
  const input_hashes: Record<string, string> = {};
  for (const file of files) input_hashes[file] = hash(await readFile(join(root, file)));
  const publication = { schema_version: '1.0', renderer: 'pptxgenjs-4.0.1', template_version: 'training-1.0', format: 'pptx',
    documentation_version: manifest.documentation_version, input_ids: [...selected, ...blockIds], input_files: [...files], input_hashes,
    course, audience: course.audience, output_files: ['training.pptx'], output_hashes: { 'training.pptx': hash(await readFile(join(output, 'training.pptx'))) } };
  await writeFile(join(output, 'publication.json'), JSON.stringify(publication, null, 2));
  return { status: 'completed', output, publication, message: '已生成可编辑课件与讲者备注，请按课程目标复核节奏。' };
}
