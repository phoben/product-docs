---
name: manual-site
description: 用指定岗位的普通材料或 OntoWick 授权选集制作离线网页手册。读者可以按目录或中英文关键词查找操作，并查看随包截图。
---

# 制作离线网页手册

先确认读者岗位、要完成的操作和适用版本。每个岗位使用自己的读者目录。正文宜按入口、步骤、操作结果和异常处理展开。把读者需要核对的截图放在对应步骤。正文含有英文按钮名时保留原名，读者可用中文动作或英文界面文字搜索。

## 用普通材料制作

只需 Node.js 24 和本技能目录中的 `site.mjs`。项目无需初始化。准备 UTF-8 文本和已核对属于当前岗位的 PNG、JPEG 或 WebP。正文用 `## 小节标题` 分节。如要在核对步骤后插入图片，另起一行写 `图片：采购入库页`，与清单里的图片说明一致。没有指定位置的配图显示在最后一节。

在正文和图片所在目录保存 `guide.json`。示例中的路径相对于清单，文件名可以包含空格和中文。

```json
{
  "title": "采购入库操作手册",
  "language": "zh-CN",
  "text": "仓管操作.txt",
  "images": [{ "path": "采购入库.png", "label": "采购入库页" }],
  "restricted": ["仅主管可见"]
}
```

```powershell
node "技能目录/site.mjs" build guide.json "读者手册"
node "技能目录/site.mjs" serve "读者手册"
```

打开命令返回的本地地址。改版时使用新输出目录，保留上一版。交付时只移交生成的读者目录。

## 从项目选集制作

沿用已批准的受众、用途、语言和版本运行 `ontowick select --json`。如果选集受阻或存在缺图，先处理返回的具体问题。将本次请求放到 `.product-docs/inputs/production/<批次>.json`。

```json
{
  "format": "site",
  "title": "采购入库操作手册",
  "source": { "type": "selection" },
  "restricted": ["仅主管可见"]
}
```

运行 `ontowick produce install --json` 启用连接层，再运行 `ontowick produce preview <批次> --json`。用 `node "技能目录/site.mjs" serve "<entry 所在目录>"` 预览。获准交付后运行 `ontowick produce publish <批次> --json`，移交读者归档。出现登记问题时，由宿主按 [制作与登记流程](../ontowick-produce/SKILL.md) 收集决定。输入有变化时按诊断恢复原材料继续原批次，或为更新的输入另开批次。

旧资料包可以继续使用 `pdocs validate --json`、`pdocs deps prepare site`、`pdocs build --format html` 和 `pdocs serve`。

## 打开交付副本复核

在桌面与 390 像素宽度打开同一份离线交付，用目录和搜索各到达目标章节，并用 Tab 和 Enter 走一遍。搜索应能匹配正文中实际存在的中文操作词和英文界面词。确认所有图片能打开，样式与搜索资源均由本地服务提供，字体取自读者设备。

查看网页源文件、搜索索引和随包资源，核对读者范围。对已知受限词可用清单拦截，业务语义和截图仍需按读者角色检查。实际业务是否已核验，以指定账号在固定版本上的操作结果为准。
