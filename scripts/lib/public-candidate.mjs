import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export async function preparePublicCandidate(stage) {
  // 本机登录交接只服务原验收环境。指南与项目接管记录仍保留，替换其中的本机启动目录。
  await unlink(join(stage, 'docs/validation/KU-10-Codex独立配置登录交接.md'));
  const guide = join(stage, 'docs/原生Hook审核与验收.md');
  const guideText = await readFile(guide, 'utf8');
  await writeFile(guide, guideText.replace(/^Set-Location [^\r\n]*native-hook-acceptance[\\/]project'([ \t]*;[ \t]*claude)?[ \t]*$/gm,
    (_line, claude) => "Set-Location -LiteralPath (Join-Path (Get-Location) '.product-docs/native-hook-acceptance/project')" +
      (claude ? '\nclaude' : '')));
  const handoff = join(stage, 'docs/validation/OW-43-原生信任接管.md');
  await writeFile(handoff, (await readFile(handoff, 'utf8')).replace(/[a-z]:[\\/]ow43-finish-temp[\\/]原生信任验收/gi, '<Windows 验收父目录>'));

  // 历史示例只保留浏览器名，其他来源、版本和产物校验字段沿用原回执。
  const publications = join(stage, 'examples/generated-web/provenance/publications');
  for (const name of await readdir(publications)) {
    if (!name.endsWith('.json')) continue;
    const path = join(publications, name);
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    const executable = receipt.browser?.executable;
    if (typeof executable === 'string' && /^(?:[a-z]:[/\\]|[/\\])/i.test(executable)) {
      receipt.browser.executable = executable.split(/[/\\]/).at(-1);
      await writeFile(path, JSON.stringify(receipt, null, 2) + '\n');
    }
  }
}

export async function verifyPublicCandidate(archive, npm, expectedFiles) {
  // 复用当前 npm 的归档读取器。PAX 路径和文件正文直接从归档字节读取，不经过系统命令编码。
  const { list } = createRequire(npm)('tar');
  const machinePath = /(?:[a-z]:\/(?:Develop|ow43-finish-temp)\/|[a-z]:\/Users\/[^/\s]+\/(?:\.cache|\.codex|\.claude)\/|\/home\/ubuntu\/(?:\.cache|\.codex|\.claude|\.local)\/)/i;
  const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{25,}\b/;
  const seen = new Set();
  const files = [];
  const findings = [];
  const archiveBytes = await readFile(archive);
  const parser = list({ strict: true, onReadEntry(entry) {
    const directory = entry.type === 'Directory';
    const originalPath = entry.extended?.path ?? entry.header.path;
    const file = directory ? originalPath.replace(/\/$/, '') : originalPath;
    const parts = file.split('/');
    if (parts[0] !== 'package' || (!directory && parts.length < 2) ||
      /[\x00-\x1f\\:]/.test(file) || parts.some(part => !part || part === '.' || part === '..')) {
      findings.push('候选包含非随包路径');
      return;
    }
    if ((!directory && entry.type !== 'File' && entry.type !== 'OldFile') || entry.linkpath) {
      findings.push('候选含有链接或特殊文件');
      return;
    }
    const key = file.toLowerCase();
    if (seen.has(key)) {
      findings.push('候选包含重复成员');
      return;
    }
    seen.add(key);
    if (directory) return;
    files.push(parts.slice(1).join('/'));
    if (!/\.(?:md|json|js|mjs|ts|ya?ml|txt|toml|html|svg)$/i.test(file)) return;
    const chunks = [];
    entry.on('data', chunk => chunks.push(chunk));
    entry.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (machinePath.test(text.replace(/\\+/g, '/'))) findings.push(`${file}（机器路径）`);
      if (/\/provenance\/publications\/[^/]+\.json$/i.test(file)) {
        try {
          if (/^(?:[a-z]:[/\\]|[/\\])/i.test(JSON.parse(text).browser?.executable ?? '')) {
            findings.push(`${file}（浏览器绝对路径）`);
          }
        } catch {
          findings.push(`${file}（回执 JSON 无效）`);
        }
      }
      if (credential.test(text)) findings.push(`${file}（凭据标记）`);
    });
  } });
  parser.on('ignoredEntry', () => findings.push('候选含有无法检查的成员'));
  const completed = once(parser, 'end');
  parser.end(archiveBytes);
  await completed;
  assert.ok(!findings.length, '公开候选包含本机专用信息\n' + findings.join('\n'));
  files.sort();
  assert.deepEqual(files, expectedFiles.toSorted(), '候选实际文件与 npm 清单不一致');
  return { files_checked: files.length, files };
}
