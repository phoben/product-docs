import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { buildMarkdown } from './markdown.mjs';

const root = await realpath(process.cwd());
const withinRoot = path => {
  if (typeof path !== 'string' || isAbsolute(path) || path.split(/[\\/]/).some(part => !part || part === '..' || part === '.') || /[:\x00-\x1f]/.test(path)) {
    throw new Error('使用当前目录下的相对路径');
  }
  return resolve(root, path);
};

const contained = async path => {
  const board = relative(root, await realpath(path));
  if (isAbsolute(board) || board === '..' || board.startsWith('..' + sep)) throw new Error('材料或输出位置超出当前目录');
};

async function read(path) {
  const file = withinRoot(path);
  await contained(file);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error('材料须为不超过 20 MiB 的普通文件');
  return readFile(file);
}

const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const label = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 240 && !/[\x00-\x1f]/.test(value);

async function run() {
  if (process.argv.length !== 3) throw new Error('运行 node <技能目录>/build.mjs 制作.json');
  const job = JSON.parse(decode(await read(process.argv[2])));
  if (!label(job.version) || job.title !== undefined && !label(job.title) ||
      !Array.isArray(job.images ?? []) || (job.images?.length ?? 0) > 50 ||
      !Array.isArray(job.restricted ?? []) || !(job.restricted ?? []).every(label)) {
    throw new Error('请指定材料版本、图像及适用的读者范围');
  }
  const output = withinRoot(job.output);
  await contained(dirname(output));
  const text = decode(await read(job.text));
  const images = await Promise.all((job.images ?? []).map(async item => {
    if (!label(item.label)) throw new Error('请为图片指定读者能理解的说明');
    return { ...item, bytes: await read(item.path) };
  }));
  const restricted = (job.restricted ?? []).map(term => term.normalize('NFKC').toLowerCase().trim());
  const work = buildMarkdown(job.title ?? '操作手册', { text, images }, restricted);
  if (work.diagnostics.length) return { status: 'blocked', code: 'READER_CHECK_FAILED', diagnostics: work.diagnostics };
  if (await lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
    return { status: 'blocked', code: 'OUTPUT_EXISTS' };
  }

  const stage = await mkdtemp(join(dirname(output), '.markdown-'));
  try {
    for (const file of work.files) {
      const target = join(stage, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.bytes, { flag: 'wx' });
    }
    await rename(stage, output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return { status: 'completed', entry: relative(root, join(output, work.entry)).split(sep).join('/'), version: job.version };
}

try {
  const result = await run();
  process.exitCode = result.status === 'completed' ? 0 : 1;
  console.log(JSON.stringify(result));
} catch (error) {
  process.exitCode = 1;
  console.log(JSON.stringify({ status: 'blocked', code: 'REQUEST_FAILED', message: error.message }));
}
