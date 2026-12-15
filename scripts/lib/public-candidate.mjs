import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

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

export async function verifyPublicCandidate(archive, unpacked) {
  const tar = args => execFileSync('tar', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  const files = tar(['-tf', archive]).trimEnd().split(/\r?\n/);
  assert.ok(files.every(file => /^package\/[^\r\n\\]+$/.test(file) &&
    !file.split('/').some(part => part === '..' || part === '.')), '候选包含非随包路径');
  assert.ok(tar(['-tvf', archive]).trimEnd().split(/\r?\n/).every(line => line[0] === '-' || line[0] === 'd'),
    '候选含有链接或特殊文件');
  await mkdir(unpacked);
  tar(['-xf', archive, '-C', unpacked]);

  const machinePath = /(?:[a-z]:\/(?:Develop|ow43-finish-temp)\/|[a-z]:\/Users\/[^/\s]+\/(?:\.cache|\.codex|\.claude)\/|\/home\/ubuntu\/(?:\.cache|\.codex|\.claude|\.local)\/)/i;
  const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{25,}\b/;
  const findings = [];
  for (const entry of await readdir(join(unpacked, 'package'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(unpacked, path).replaceAll('\\', '/');
    if (!/\.(?:md|json|js|mjs|ts|ya?ml|txt|toml|html|svg)$/i.test(file)) continue;
    const text = await readFile(path, 'utf8');
    if (machinePath.test(text.replace(/\\+/g, '/'))) findings.push(`${file}（机器路径）`);
    if (/\/provenance\/publications\/[^/]+\.json$/i.test(file) &&
      /^(?:[a-z]:[/\\]|[/\\])/i.test(JSON.parse(text).browser?.executable ?? '')) findings.push(`${file}（浏览器绝对路径）`);
    if (credential.test(text)) findings.push(`${file}（凭据标记）`);
  }
  assert.ok(!findings.length, '公开候选包含本机专用信息\n' + findings.join('\n'));
  return { files_checked: files.length };
}
