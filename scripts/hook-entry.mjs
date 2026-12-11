import { resolve } from 'node:path';
import { executeCodexHook } from '../dist/core/hook.js';

try {
  const at = process.argv.indexOf('--root');
  if (at < 0 || !process.argv[at + 1]) throw new Error('Hook 缺少明确的项目根目录');
  let input = '';
  for await (const part of process.stdin) {
    input += part;
    if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Hook 输入超过轻量处理预算');
  }
  const result = await executeCodexHook(resolve(process.argv[at + 1]), JSON.parse(input));
  if (result.stdout) process.stdout.write(result.stdout);
} catch (error) {
  process.stderr.write(JSON.stringify({ code: 'PDOCS_HOOK_FAILED', message: error.message }) + '\n');
  process.exitCode = 1;
}
