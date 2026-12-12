import { executeCodexHook } from '../core/hook.ts';

export async function runHook(args: string[]) {
  try {
    const values = new Map<string, string>();
    for (let index = 0; index < args.length; index += 2) {
      const name = args[index], value = args[index + 1];
      if (name !== '--owner' || !value || value.startsWith('--') || values.has(name)) throw new Error('Hook 参数无效；仅支持当前目录，请升级旧项目资产以刷新回调定义');
      values.set(name, value);
    }
    if (values.get('--owner') !== 'product-docs') throw new Error('Hook 归属不匹配');
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk.toString();
      if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Hook 输入超过1MiB');
    }
    const output = await executeCodexHook(process.cwd(), JSON.parse(input));
    process.stdout.write(output.stdout);
  } catch (error) {
    process.stderr.write(JSON.stringify({ code: 'PDOCS_HOOK_FAILED', message: (error as Error).message }) + '\n');
    process.exitCode = 1;
  }
}
