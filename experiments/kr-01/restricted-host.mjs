import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, resolve } from 'node:path';

// 历史宿主用 EPERM 表示 Git 启动受限，Node 权限模型用 ERR_ACCESS_DENIED。
// 转译实际拒绝的错误码，旧版才能走已存在的只读降级分支。
const execFile = childProcess.execFile;
childProcess.execFile = function (file, ...args) {
  try {
    return execFile(file, ...args);
  } catch (error) {
    if (file === 'git' && error.code === 'ERR_ACCESS_DENIED') error.code = 'EPERM';
    throw error;
  }
};

// 父进程已展开临时目录的物理路径。仅提供祖先目录的链接判断，文件读取仍受限。
const ancestors = new Set();
for (let dir = dirname(process.cwd()); dirname(dir) !== dir; dir = dirname(dir)) ancestors.add(dir);
const lstat = fs.lstat;
fs.lstat = async function (file, ...args) {
  try {
    return await lstat(file, ...args);
  } catch (error) {
    if (error.code === 'ERR_ACCESS_DENIED' && typeof file === 'string' && ancestors.has(resolve(file))) {
      return { isSymbolicLink: () => false };
    }
    throw error;
  }
};
syncBuiltinESMExports();
