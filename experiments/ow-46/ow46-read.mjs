import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [path, firstArg, lastArg] = process.argv.slice(2);
const first = Number(firstArg);
const last = Number(lastArg);
if (!/^erpnext\/[\w./-]+$/.test(path ?? '') || path.split('/').includes('..') ||
    !Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last - first >= 180) {
  throw new Error('请指定 ERPNext 仓库内的相对路径和最多 180 行的有效区间');
}
const revision = '835041c951e2b8e33c6c8c7362a16b704d6232ec';
let content;
try {
  content = execFileSync('git', ['show', revision + ':' + path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
} catch (error) {
  if (error.code !== 'EPERM') throw error;
  // Windows 沙箱禁止 Node 启动 Git 时，由试验入口核对工作树提交和干净状态。
  content = readFileSync(path, 'utf8');
}
const lines = content.split(/\r?\n/).slice(first - 1, last);
if (!lines.length) throw new Error('行区间超出文件');
console.log('OW46_READ ' + path);
console.log(lines.map((line, i) => (first + i) + ': ' + line).join('\n'));
