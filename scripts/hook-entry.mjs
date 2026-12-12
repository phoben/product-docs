import { executeCodexHook } from '../dist/core/hook.js';

try {
  if (process.argv.length > 2) throw new Error('仅支持当前目录，不接受路径参数');
  let input = '';
  for await (const part of process.stdin) {
    input += part;
    if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Hook 输入超过轻量处理预算');
  }
  const result = await executeCodexHook(process.cwd(), JSON.parse(input));
  if (result.stdout) process.stdout.write(result.stdout);
} catch (error) {
  process.stderr.write(JSON.stringify({ code: 'PDOCS_HOOK_FAILED', message: error.message }) + '\n');
  process.exitCode = 1;
}
