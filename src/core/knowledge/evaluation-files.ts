import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import { canonicalPath, canonicalProjectPath } from '../paths.ts';
import { readOptional } from './transaction.ts';
import { withWriteOnceLock } from './write-once-lock.ts';

async function external(root: string, setting: string) {
  const file = process.env[setting];
  if (!file || !isAbsolute(file)) throw new Error('需要独立评测发布方配置的项目外授权和受限台账');
  const target = await canonicalPath(file);
  const rel = relative(root, target);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('评测文件必须位于项目之外');
  return target;
}

async function replace(path: string, raw: string | undefined, next: unknown) {
  const dir = dirname(path), name = basename(path);
  const temporary = await canonicalProjectPath(dir, name + '.' + randomUUID() + '.tmp');
  const contents = JSON.stringify(next, null, 2) + '\n';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally { await handle.close(); }
    if (await readOptional(dir, name) !== raw) throw new Error('评测文件已更新，请按原输入重试');
    await rename(temporary, await canonicalProjectPath(dir, name));
    return contents;
  } finally { await rm(temporary, { force: true }); }
}

export async function withEvaluationFiles<T>(root: string, action: (files: {
  trustPath: string; trust: unknown; ledger: unknown; saveTrust: (next: unknown) => Promise<void>;
  saveLedger: (next: unknown) => Promise<void>;
}) => Promise<T>): Promise<T> {
  const trustPath = await external(root, 'ONTOWICK_EVALUATION_TRUST');
  const ledgerPath = await external(root, 'ONTOWICK_EVALUATION_LEDGER');
  if (relative(trustPath, ledgerPath) === '') throw new Error('公开授权和受限台账须使用独立文件');
  const dir = dirname(trustPath), file = basename(trustPath);
  const id = randomUUID();
  const staging = file + '.' + id + '.claim';
  await mkdir(await canonicalProjectPath(dir, staging));
  try {
    return await withWriteOnceLock(dir, file, staging, 'owner-' + process.pid + '-' + id, async () => {
      const trust = await readOptional(dir, file);
      let ledger = await readOptional(dirname(ledgerPath), basename(ledgerPath));
      return action({
        trustPath, trust: trust === undefined ? undefined : JSON.parse(trust),
        ledger: ledger === undefined ? undefined : JSON.parse(ledger),
        saveTrust: async next => { await replace(trustPath, trust, next); },
        saveLedger: async next => { ledger = await replace(ledgerPath, ledger, next); },
      });
    });
  } finally { await rm(await canonicalProjectPath(dir, staging), { recursive: true, force: true }); }
}
