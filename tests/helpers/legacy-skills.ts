import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// 在新 CLI 初始化后的临时项目构造旧版本已登记的技能，供接续与卸载测试。
export async function seedLegacySkills(root: string, files: Record<string, string>) {
  const path = join(root, '.product-docs/install-manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')) as { files: { path: string; hash: string }[] };
  for (const [relative, contents] of Object.entries(files)) {
    const target = join(root, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents, { flag: 'wx' });
    manifest.files.push({ path: relative, hash: createHash('sha256').update(contents).digest('hex') });
  }
  await writeFile(path, JSON.stringify(manifest));
}
