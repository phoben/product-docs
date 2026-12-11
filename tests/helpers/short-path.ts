import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** 使用 Windows 实际 8.3 别名，不通过伪造字符串模拟路径。 */
export async function windowsShortPath(path: string): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  try {
    const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$fso=New-Object -ComObject Scripting.FileSystemObject;$fso.GetFolder($env:PDOCS_SHORT_PATH_INPUT).ShortPath'], {
      encoding: 'utf8', windowsHide: true, timeout: 10000, env: { ...process.env, PDOCS_SHORT_PATH_INPUT: path },
    });
    const value = result.stdout.trim();
    return /~[0-9]/.test(value) ? value : null;
  } catch { return null; }
}
