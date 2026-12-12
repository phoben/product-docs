import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalProjectPath } from '../paths.ts';
import type { ImagePin } from './request.ts';

export type ReaderImage = { path: string; label: string; data_base64: string };
const maxImageBytes = 20 * 1024 * 1024;
const signatures: Record<string, (data: Buffer) => boolean> = {
  png: data => data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  jpg: data => data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')),
  webp: data => data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP',
};

export function readerText(markdown: string) {
  const content = markdown.replace(/^[ \t]*<!-- product-docs:(?:begin|end) [a-zA-Z0-9_-]+ -->[ \t]*$/gm, '').trim();
  // 读者材料使用纯文本。图片由授权清单添加，正文不得另带链接、标签或引用定义。
  if (!content || /[\x00-\x08\x0b\x0c\x0e-\x1f\[\]]|<[a-z!?/]|\b(?:https?|file|data):\/|(?:^|\s)www\./i.test(content)) return;
  return content;
}

export async function readImage(root: string, pin: ImagePin): Promise<ReaderImage | undefined> {
  try {
    const path = await canonicalProjectPath(root, pin.path);
    const info = await lstat(path);
    if (!info.isFile() || info.size > maxImageBytes) return;
    const data = await readFile(path);
    const extension = pin.path.split('.').at(-1)!.toLowerCase().replace('jpeg', 'jpg');
    if (data.length > maxImageBytes || !signatures[extension]?.(data) ||
        createHash('sha256').update(data).digest('hex') !== pin.sha256) return;
    return { path: 'images/' + pin.sha256 + '.' + extension, label: pin.label, data_base64: data.toString('base64') };
  } catch {
    return undefined;
  }
}

export async function exportReader(root: string, text: string, images: ReaderImage[]) {
  const directory = '.product-docs/exports';
  const parent = await canonicalProjectPath(root, directory);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.selection-'));
  try {
    const filename = 'selection-' + randomUUID();
    await writeFile(join(staging, '材料.txt'), text, { flag: 'wx' });
    if (images.length) await mkdir(join(staging, 'images'));
    for (const image of images) await writeFile(join(staging, image.path), Buffer.from(image.data_base64, 'base64'), { flag: 'wx' });
    await rename(staging, join(parent, filename));
    return directory + '/' + filename;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}
