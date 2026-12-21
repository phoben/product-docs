import JSZip from 'jszip';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import pptxgen from 'pptxgenjs';

const [entryArg, desktopRootArg, externalSkillArg] = process.argv.slice(2);
assert.ok(entryArg && desktopRootArg && externalSkillArg, '请提供构建后的 CLI、OW-45 知识目录和已审核的外部技能目录。');
const entry = resolve(entryArg);
const desktopRoot = resolve(desktopRootArg);
const externalSkill = resolve(externalSkillArg);
const sourceConfigPath = join(desktopRoot, 'product-docs.config.json');
const sourceConfig = JSON.parse(readFileSync(sourceConfigPath));
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
assert.equal(hash(readFileSync(join(externalSkill, 'SKILL.md'))), 'b8009ae690dfa69edc7f08bb8715f32db8817112cfa4388741dbaf876c237df8');
const workspace = mkdtempSync(join(tmpdir(), 'ow48-'));

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function cli(root, ...args) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

const winEntry = entry.replaceAll('\\', '/');
assert.ok(!/["'\r\n%]/u.test(winEntry), 'CLI 路径含有包装脚本无法安全引用的字符。');
write(join(workspace, 'bin/ontowick.cmd'), `@echo off\r\nnode "${winEntry}" %*\r\n`);
write(join(workspace, 'bin/ontowick'), `#!/bin/sh\nexec node '${winEntry}' "$@"\n`);
write(join(workspace, 'claude-settings.json'), { disableAllHooks: true });

const receipt = JSON.parse(readFileSync(new URL('../../docs/validation/OW-45-desktop.json', import.meta.url)));
const observed = [
  '# Token Usage Desktop 用量账本',
  '',
  '适用读者：第一次使用 v1.0.15 的桌面操作员。以下数据来自 pdoc-test 隔离账本。',
  '',
  `打开账本后实际显示「${receipt.initial}」，可以切到「今天」。旧说明写的是默认「今天」，最终默认策略待确认。`,
  '',
  `导出前核对选择范围。在样本项目导出的近 7 天工作簿中合计 ${receipt.project.total}，分组独立导出合计 ${receipt.group.total}；分组切到今天后合计 ${receipt.groupToday.total}。样本数字仅用于练习。`,
  '',
  `「${receipt.share.entry}」打开「${receipt.share.dialog}」。已确认可以关闭预览。原生保存路径、对外发送和接收没有验证。`,
].join('\n') + '\n';

const legacySkills = await JSZip.loadAsync(readFileSync(new URL('../../archive/legacy-ontowick-skills.zip', import.meta.url)), { checkCRC32: true });
for (const host of ['codex', 'claude']) {
  for (const scenario of ['pdf', 'external', 'course', 'auto', 'manual']) {
    const root = join(workspace, `${host}-${scenario}`);
    cpSync(desktopRoot, root, { recursive: true, filter: path => path !== sourceConfigPath });
    const input = join(root, '.product-docs/inputs');
    write(join(input, 'init.json'), {
      hosts: [host], hooks: false, docsDir: sourceConfig.docs_dir,
      sources: sourceConfig.sources.map(source => source.path),
    });
    cli(root, 'init', '--yes');
    write(join(root, '桌面操作观察.md'), observed);
    const skillDirectory = host === 'codex' ? '.agents/skills' : '.claude/skills';
    if (scenario === 'pdf') {
      for (const file of ['SKILL.md', 'package.json', 'package-lock.json', 'print.mjs', 'layout.mjs']) {
        const target = join(root, skillDirectory, 'ontowick-print', file);
        mkdirSync(dirname(target), { recursive: true });
        const archived = legacySkills.file('skills/ontowick-print/' + file);
        if (!archived) throw new Error('旧打印技能备份缺少 ' + file);
        writeFileSync(target, await archived.async('nodebuffer'));
      }
    }
    if (scenario === 'external') cpSync(externalSkill, join(root, skillDirectory, 'frontend-design'), { recursive: true });
    if (scenario === 'auto' || scenario === 'manual') {
      const config = join(root, 'product-docs.config.json');
      write(config, { ...JSON.parse(readFileSync(config)), artifact_registration: scenario });
    }
    if (scenario === 'course') {
      const pptx = new pptxgen();
      pptx.layout = 'LAYOUT_WIDE';
      pptx.title = '新员工账本课件';
      const intro = pptx.addSlide();
      intro.background = { color: 'E4F3EF' };
      intro.addText('讲师设计：先观察，再导出', { x: 1.1, y: 0.7, w: 10, h: 1.2, color: '0C4A40', fontSize: 34 });
      intro.addNotes('开场演练：请学员分别报出项目和分组的筛选条件。');
      const rules = pptx.addSlide();
      rules.background = { color: 'F2E4D8' };
      rules.addText('导出前核对选择范围', { x: 1.1, y: 1.7, w: 10, h: 2, color: '71341C', fontSize: 27 });
      rules.addNotes('请讲师保留现场讨论的留白。');
      await pptx.writeFile({ fileName: join(root, '新员工账本课件.pptx') });
    }
  }
}
console.log(workspace);
