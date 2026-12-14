import { executeCodexHook } from '../core/hook.ts';

export async function runHook(args: string[]) {
  if (args.length !== 2 || args[0] !== '--owner' || args[1] !== 'product-docs') {
    const message = args.length === 2 && args[0] === '--owner' && args[1] && !args[1].startsWith('--')
      ? 'Hook 归属不匹配' : 'Hook 参数无效；仅支持当前目录，请升级旧项目资产以刷新回调定义';
    process.stderr.write(JSON.stringify({ code: 'PDOCS_HOOK_FAILED', message }) + '\n');
    process.exitCode = 1;
    return;
  }
  try {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk.toString();
      if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Hook 输入超过1MiB');
    }
    const output = await executeCodexHook(process.cwd(), JSON.parse(input));
    process.stdout.write(output.stdout);
  } catch (error) {
    const message = error instanceof SyntaxError ? 'Hook 输入或检查点 JSON 无效' : (error as Error).message;
    process.stderr.write(JSON.stringify({ code: 'PDOCS_HOOK_FAILED', message }) + '\n');
  }
}
