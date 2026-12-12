import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const root = fileURLToPath(new URL('../', import.meta.url));
await mkdir(new URL('../.product-docs/inputs/', import.meta.url), { recursive: true });
await writeFile(new URL('../.product-docs/inputs/init.json', import.meta.url), JSON.stringify({ hosts: ['codex', 'claude'], docsDir: 'examples/generated-web', sources: ['fixtures/node-web'], hooks: false }, null, 2));
// 仅供开发演示/CI 主动执行；仍从当前项目及固定输入进入，不注册原生 Hook。
execFileSync(process.execPath, [fileURLToPath(new URL('../dist/index.js', import.meta.url)), 'init', '--yes', '--json'], { cwd: root, stdio: 'inherit', windowsHide: true });
