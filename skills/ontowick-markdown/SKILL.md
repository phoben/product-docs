---
name: ontowick-markdown
description: 用业务原稿和截图制作可复制目录的 Markdown 操作手册、系统说明或培训讲稿。有 OntoWick 时可按授权岗位和版本取材并登记章节。
---

# 制作可移交的 Markdown 手册

先核对读者、要完成的任务、适用版本和截图可见范围。操作手册按入口、动作、结果和异常组织。系统说明交代交接和数据生效时点。讲稿用同一事实安排提问、跟做和答案。可参照 [收货编排样例](references/receiving.md)。

## 用普通材料制作

只需此技能目录和 Node.js 24。准备 UTF-8 文字或 Markdown，图片使用 PNG、JPEG 或 WebP。在材料所在目录创建制作请求，输出目录要使用新名称，父目录应已存在。

```json
{
  "title": "仓管员收货手册",
  "version": "v1",
  "text": "收货原稿.md",
  "images": [{"path": "图片/订单.png", "label": "订单号和实收数量"}],
  "restricted": ["主管专属处理口令"],
  "output": "仓管员手册-v1"
}
```

运行 `node "<技能目录>/build.mjs" 制作.json`。原稿可在对应步骤放置 `![订单号和实收数量](图片/订单.png)`，路径含空格时用 `<图片/订单 截图.png>`。普通材料未在正文引用的清单图片会放到文末。有受管块的原稿按正文明确引用的图片输出。交给读者的是整个输出目录，打开其中的 `README.md` 即可阅读。

## 维护有管理标记的原稿

- 原稿保存在作者目录。沿用成对的 `<!-- product-docs:begin 编号 -->` 和 `<!-- product-docs:end 编号 -->`。作者新增的业务段落可用成对的 `<!-- reader:begin 名称 -->` 和 `<!-- reader:end 名称 -->` 明确归类。块外的 Markdown 标题可保留。
- 已判定只供制作用的段落可用成对的 `<!-- reader:omit-begin 名称 -->` 和 `<!-- reader:omit-end 名称 -->` 保留在原稿。收到未分类提示时查看行号并判断段落归属。有疑问时把原稿留给作者确认。
- 业务命令、字段和输入示例可以用行内代码或独立的围栏代码块表达。内部链接、未知链接和原始 HTML 会要求复核。若链接指向读者拿不到的位置，把必要的操作说明写进正文。
- 更新时修改原稿中的对应段落，保留人工补充，换一个输出目录再做。检查 Markdown 原文和预览，确认没有制作说明或超出读者权限的文字。打开图片核对账号、页面状态、操作信息和隐私范围，确认原稿之外没有把其他角色的文件一起交付。

## 在已接入的项目中制作

校验本次允许的岗位、用途、语言、版本和范围。运行 `ontowick select --json` 检查授权及缺口。准备 `.product-docs/inputs/production/<批次>.json`，设置 `format: "markdown"`、读者标题 `title`、`source: { "type": "selection" }`，按需提供 `restricted`。已有普通材料也可以使用 `source: { "type": "materials", "version": "...", "text": "...", "images": [...] }`。

在连接层启用后运行 `ontowick produce preview <批次> --json`，核对返回的正文原文、预览和图片，再运行 `ontowick produce publish <批次> --json`。把读者目录或归档交给用户，保留原稿和旧版。位置、选用版本和业务章节留在项目的登记记录。宿主只处理发布返回的 `registration.question`，取得决定后运行 `ontowick artifact decide <批次> <approve|reject|skip> work --json`。发布若因输入变化受阻，可恢复原输入继续原批次，也可通过新批次交付新版。

独立材料与合成样例的业务状态以用户材料为准。对产品实际行为的验证要用对应账号和部署版本执行。
