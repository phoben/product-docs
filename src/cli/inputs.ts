import { readFile } from 'node:fs/promises';
import { canonicalProjectPath } from '../core/paths.ts';

export const inputNames = ['init', 'uninstall', 'remote', 'impact', 'update', 'progress', 'verify', 'audit', 'course', 'storyboard', 'batch', 'batch-result', 'checkpoint', 'event', 'pack', 'knowledge', 'knowledge-trace', 'inventory', 'investigation', 'maintenance-authorization', 'maintenance-closeout', 'maintenance-closeout-review', 'maintenance-decisions', 'maintenance-scope-review', 'rag-feedback', 'rag-feedback-review'] as const;
export type InputName = typeof inputNames[number];
/** 输入位置由命令决定，不能通过参数或链接将输入入口改到另一个项目。 */
export async function readInput(name: InputName, optional = false, root = process.cwd()): Promise<any> {
  const file = `.product-docs/inputs/${name}.json`;
  try { return JSON.parse(await readFile(await canonicalProjectPath(root, file), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (optional) return undefined;
      throw new Error(`请先准备当前项目的 ${file}，格式见 .product-docs/inputs/README.md`);
    }
    if (error instanceof SyntaxError) throw new Error(`${file} 不是有效 JSON，未执行请求`);
    throw error;
  }
}
