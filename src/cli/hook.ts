import { resolve } from 'node:path';
import { executeCodexHook } from '../core/hook.ts';

export async function runHook(args: string[]) {
  try {
    const values = new Map<string, string>();
    for (let index = 0; index < args.length; index += 2) {
      const name = args[index], value = args[index + 1];
      if (!['--root', '--owner'].includes(name) || !value || value.startsWith('--') || values.has(name)) throw new Error('Hook 参数无效');
      values.set(name, value);
    }
    if (values.get('--owner') !== 'product-docs') throw new Error('Hook 归属不匹配');
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk.toString();
      if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Hook 输入超过1MiB');
    }
    const output = await executeCodexHook(resolve(values.get('--root') ?? '.'), JSON.parse(input));
    process.stdout.write(output.stdout);
  } catch (error) {
    process.stderr.write(JSON.stringify({ code: 'PDOCS_HOOK_FAILED', message: (error as Error).message }) + '\n');
    process.exitCode = 1;
  }
}
