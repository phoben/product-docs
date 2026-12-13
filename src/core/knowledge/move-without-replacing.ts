import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';

const collision = 17;
const move = [
  '$ErrorActionPreference = "Stop"',
  '# 父进程如果先退出，只有抢到原锁归属的子进程还能继续提交。',
  '$owner = [System.IO.Path]::GetFileName($env:OW_ATOMIC_OWNER)',
  '$next = [System.IO.Path]::Combine([System.IO.Path]::GetDirectoryName($env:OW_ATOMIC_OWNER), ($owner -replace "^owner-[0-9]+-", "owner-$PID-"))',
  '[System.IO.File]::Move($env:OW_ATOMIC_OWNER, $next)',
  'try { [System.IO.File]::Move($env:OW_ATOMIC_SOURCE, $env:OW_ATOMIC_TARGET) }',
  'catch {',
  '  $code = $_.Exception.GetBaseException().HResult',
  `  if ($code -in 0x80070050, 0x800700B7) { exit ${collision} }`,
  '  throw',
  '}',
].join('\n');

export async function moveWithoutReplacing(source: string, target: string, owner: string, delegate: (pid: number) => void) {
  if (dirname(source) !== dirname(target)) throw new Error('原子发布要求暂存文件和目标位于同一目录');
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  try {
    // Windows 的双参数 File.Move 在系统调用中拒绝覆盖；同目录只移动文件名。
    await new Promise<void>((resolve, reject) => {
      const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', move], {
        env: { ...process.env, OW_ATOMIC_SOURCE: source, OW_ATOMIC_TARGET: target, OW_ATOMIC_OWNER: owner }, windowsHide: true,
      }, error => error ? reject(error) : resolve());
      if (child.pid !== undefined) delegate(child.pid);
    });
    return true;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === collision) return false;
    throw error;
  }
}
