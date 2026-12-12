import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { readSnapshotText } from './text.ts';

const execute = promisify(execFile);

export async function gitOutput(root: string, args: string[], signal?: AbortSignal) {
  return (await execute('git', ['--no-optional-locks', '-C', root, ...args],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120000, signal, env: { ...process.env, LC_ALL: 'C' } })).stdout;
}

export async function gitWorkingScope(root: string, signal?: AbortSignal) {
  let top: string;
  try { top = (await gitOutput(root, ['rev-parse', '--show-toplevel'], signal)).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || /not a git repository/i.test(String((error as { stderr?: string }).stderr))) return;
    throw error;
  }
  return relative(await realpath(top), root).split(sep).join('/') || '.';
}

export async function readGitText(root: string, object: string, path: string, signal?: AbortSignal) {
  const child = spawn('git', ['-C', root, 'cat-file', 'blob', object], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 120000, signal });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  try {
    const file = await readSnapshotText(path, child.stdout);
    if (await closed !== 0 || spawnError) throw new Error('Git 对象无法读取');
    return file;
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}
