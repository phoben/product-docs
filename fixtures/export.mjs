import { cp, mkdir, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const name = process.argv[2];
const destination = process.argv[3];
if (!['node-web', 'python-cli'].includes(name) || !destination) {
  throw new Error('用法：node fixtures/export.mjs <node-web|python-cli> <新目录>');
}
const target = resolve(destination);
try {
  await stat(target);
  throw new Error('目标目录已存在，请使用新的导出目录');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
await mkdir(target, { recursive: true });
const source = fileURLToPath(new URL(`./${name}/`, import.meta.url));
await cp(source, target, {
  recursive: true,
  filter: (path) => !['state.json', '__pycache__', '.git'].includes(path.split(/[\\/]/).at(-1)),
});
console.log(`已导出普通目录 ${join(target)}`);
