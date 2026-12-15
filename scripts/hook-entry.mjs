if (process.argv.length > 2) {
  process.stderr.write(JSON.stringify({ code: 'PDOCS_HOOK_FAILED', message: '仅支持当前目录，不接受路径参数' }) + '\n');
  process.exitCode = 1;
} else try {
  let input = '';
  for await (const part of process.stdin) {
    input += part;
    if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Hook 输入超过轻量处理预算');
  }
  const { executeCodexHook } = await import('../dist/core/hook.js');
  const result = await executeCodexHook(process.cwd(), JSON.parse(input));
  if (result.stdout) process.stdout.write(result.stdout);
} catch (error) {
  const message = error instanceof SyntaxError ? 'Hook 输入或检查点 JSON 无效' : error.message;
  process.stderr.write(JSON.stringify({ code: 'PDOCS_HOOK_FAILED', message }) + '\n');
}
