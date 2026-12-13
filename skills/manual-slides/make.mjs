import { readFile, lstat, realpath, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep, isAbsolute } from 'node:path';
import { inspectDeck } from './inspect.mjs';
import { makeDeck, teachingOptions } from './deck.mjs';

async function material(root, path) {
  if (typeof path !== 'string' || isAbsolute(path)) throw new Error('材料路径应相对于课程文件');
  const file = await realpath(resolve(root, path));
  const location = relative(root, file);
  if (isAbsolute(location) || location === '..' || location.startsWith('..' + sep)) throw new Error('材料须位于课程目录内');
  const info = await lstat(file);
  if (!info.isFile() || info.size > 10 * 1024 * 1024) throw new Error('材料须为不超过 10 MiB 的普通文件');
  return readFile(file);
}

try {
  const [input, output, ...extra] = process.argv.slice(2);
  if (!input || !output || !/\.pptx$/i.test(output) || extra.length) throw new Error('用法：node make.mjs <课程.json> <课件.pptx>');
  const file = await realpath(input);
  const root = dirname(file);
  const { title, text, images = [], restricted = [], teaching } = JSON.parse(await readFile(file, 'utf8'));
  const label = value => typeof value === 'string' && value.trim() && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value);
  if (!label(title) || !Array.isArray(images) || images.length > 20 || !images.every(item => item && label(item.label)) ||
      !Array.isArray(restricted) || !restricted.every(label)) throw new Error('请填写标题、图片说明及可选受限词');
  const content = new TextDecoder('utf-8', { fatal: true }).decode(await material(root, text)).trim();
  if (!content || content.length > 16000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(content)) throw new Error('请提供有效的 UTF-8 教学材料');
  const pictures = await Promise.all(images.map(async image => ({
    ...image, path: image.path.toLowerCase(), bytes: await material(root, image.path),
  })));
  const deck = await makeDeck(title, [{ text: content, images: pictures }], teachingOptions(teaching));
  const problems = await inspectDeck(deck.bytes, restricted);
  if (problems.length) throw new Error('课件检查未通过 ' + JSON.stringify(problems));
  await writeFile(output, deck.bytes, { flag: 'wx' });
  console.log(JSON.stringify({ status: 'completed', file: output }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
