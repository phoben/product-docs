import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { object } from '../../schema/knowledge.ts';
import { canonicalProjectPath } from '../paths.ts';
import { readOptional } from '../knowledge/transaction.ts';

const pauseFile = '.product-docs/rag-distribution-pause.json';

export async function writeProjectJson(root: string, path: string, value: unknown) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  await mkdir(await canonicalProjectPath(root, parent), { recursive: true });
  const temporary = await canonicalProjectPath(root, path + '.' + randomUUID() + '.tmp');
  try {
    const file = await open(temporary, 'wx');
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + '\n');
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, await canonicalProjectPath(root, path));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readProjectJson(root: string, path: string) {
  const text = await readOptional(root, path);
  if (text === undefined) return undefined;
  return JSON.parse(text) as unknown;
}

export async function distributionPaused(root: string) {
  try {
    const value = await readProjectJson(root, pauseFile);
    return object(value) && value.paused === true;
  } catch {
    return true;
  }
}

export async function setDistributionPaused(root: string, paused: boolean) {
  await writeProjectJson(root, pauseFile, {
    version: 1, paused, updated_at: new Date().toISOString(),
  });
}
