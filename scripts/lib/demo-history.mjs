import { cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/** 在生成前确认现有资料可读且正文仍等于工具保存的生成基线。 */
export async function inspectPreviousDemo(root, { validatePackage, readGenerationBaseline }) {
  if (!await exists(root)) return null;
  if ((await lstat(root)).isSymbolicLink()) throw new Error('演示资料目录不能是符号链接。');
  const checked = await validatePackage(root);
  if (!checked.valid) throw new Error(`既有演示资料校验失败，已停止覆盖：${JSON.stringify(checked.diagnostics)}`);
  const baseline = await readGenerationBaseline(root, 'README.md');
  const current = await readFile(join(root, 'README.md'), 'utf8');
  if (baseline === null || current !== baseline) throw new Error('演示正文已有人工修改或缺少可靠基线，已保留原稿。请复制到独立目录继续核验。');
  return checked;
}

async function copyMissing(source, destination, prefix = '') {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const file = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error('既有演示资料不能包含符号链接。');
    if (file === 'provenance/baselines') continue;
    if (entry.name.endsWith('.lock')) throw new Error('演示资料仍有写锁，已停止覆盖。');
    if (entry.name.endsWith('.tmp')) continue;
    const target = join(destination, entry.name);
    if (await exists(target) && (await lstat(target)).isSymbolicLink()) throw new Error('暂存资料不能包含符号链接。');
    if (entry.isDirectory()) {
      await mkdir(target, { recursive: true });
      await copyMissing(join(source, entry.name), target, file);
    } else if (entry.isFile() && !await exists(target)) await cp(join(source, entry.name), target, { force: false, errorOnExist: true });
  }
}

/** 旧成品继续引用自己的素材和环境；新流程只引用本轮真实采集的素材。 */
export async function preserveDemoHistory(previousRoot, stagedRoot, previous, validatePackage) {
  if (!previous) return;
  const fresh = await validatePackage(stagedRoot);
  if (!fresh.valid) throw new Error(`本轮生成资料校验失败：${JSON.stringify(fresh.diagnostics)}`);
  const changed = new Set();
  for (const [id, entity] of previous.entities) {
    const current = fresh.entities.get(id);
    if (!current || !isDeepStrictEqual(current.value, entity.value)) changed.add(id);
  }
  for (const [id, block] of previous.blocks) if (fresh.blocks.get(id)?.text !== block.text) changed.add(id);
  await copyMissing(previousRoot, stagedRoot);
  const oldManifest = JSON.parse(await readFile(join(previousRoot, 'manifest.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(join(stagedRoot, 'manifest.json'), 'utf8'));
  const primarySources = value => value.sources.map(({ source_id, version }) => ({ source_id, version }));
  const sourceChanged = !isDeepStrictEqual(primarySources(oldManifest), primarySources(manifest));
  for (const environment of oldManifest.environments) {
    const current = manifest.environments.find(item => item.id === environment.id);
    if (current && !isDeepStrictEqual(current, environment)) throw new Error('新旧环境使用同一编号但档案不同，请为新环境分配新编号。');
    if (!current) manifest.environments.push(environment);
  }
  for (const source of manifest.sources) {
    const old = oldManifest.sources.find(item => item.source_id === source.source_id);
    if (old) {
      const history = [...new Set([...(source.history_versions ?? []), ...(old.history_versions ?? []), old.version])].filter(version => version !== source.version);
      if (history.length) source.history_versions = history;
    }
  }
  await writeFile(join(stagedRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const assetFile = join(stagedRoot, 'media/assets.json');
  const assets = JSON.parse(await readFile(assetFile, 'utf8'));
  for (const entity of previous.entities.values()) if (entity.kind === 'asset') {
    const current = assets.items.find(item => item.id === entity.id);
    if (current && !isDeepStrictEqual(current, entity.value)) throw new Error('素材编号对应的历史内容已变化，请为新素材使用新编号。');
    if (!current) assets.items.push(entity.value);
    const file = entity.value.file;
    const priorBytes = await readFile(join(previousRoot, file));
    if (digest(priorBytes) !== entity.value.sha256) throw new Error('既有素材与历史哈希不符，已停止覆盖。');
    const stagedBytes = await readFile(join(stagedRoot, file));
    if (digest(stagedBytes) !== entity.value.sha256) throw new Error('新文件覆盖了仍被历史引用的素材，已停止发布。');
  }
  await writeFile(assetFile, JSON.stringify(assets, null, 2) + '\n');
  const publicationFiles = new Set([...previous.entities.values()].filter(entity => entity.kind === 'publication').map(entity => entity.file));
  for (const file of publicationFiles) {
    const data = JSON.parse(await readFile(join(previousRoot, file), 'utf8'));
    async function update(value) {
      if (!value || typeof value !== 'object') return;
      if (value.kind === 'publication') {
        let stale = value.input_ids.some(id => changed.has(id)) || sourceChanged && value.input_ids.some(id => ['feature', 'journey', 'step', 'asset'].includes(previous.entities.get(id)?.kind));
        for (const [path, expected] of Object.entries(value.input_hashes ?? {})) {
          try { if (digest(await readFile(join(stagedRoot, path))) !== expected) stale = true; }
          catch (error) { if (error.code !== 'ENOENT') throw error; stale = true; }
        }
        if (stale) value.freshness = 'stale';
      }
      for (const child of Object.values(value)) {
        if (Array.isArray(child)) for (const item of child) await update(item);
      }
    }
    await update(data);
    await mkdir(dirname(join(stagedRoot, file)), { recursive: true });
    await writeFile(join(stagedRoot, file), JSON.stringify(data, null, 2) + '\n');
  }
  const validation = await validatePackage(stagedRoot);
  if (!validation.valid) throw new Error(`保留历史后资料校验失败：${JSON.stringify(validation.diagnostics)}`);
}
