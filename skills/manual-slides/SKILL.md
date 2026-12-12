---
name: manual-slides
description: 给指定岗位制作可编辑的 PPTX 培训课件，安排操作演示、课堂练习和讲者备注。可以使用普通材料，也可以主动取用已接入项目的授权选集和更新原课件。
---

# 岗位培训课件

用户说「给新仓管员做一份采购入库培训课件」时，先从项目和已有作品确定岗位、业务、授课语言及版本。已有唯一明确答案就接着做。多个仓库或同名作品会改变结果时，用业务名称或受众消歧。

## 从材料到课件

- **独立制作。** 技能目录包含制作入口和锁文件，使用 Node.js 24。在技能目录执行 `npm ci --omit=dev --ignore-scripts`，再从材料目录运行 `node <技能目录>/make.mjs 课程.json 入库培训.pptx`。课程文件提供 `title`、UTF-8 `text` 路径，以及可选的 `images: [{ "path": "...", "label": "..." }]`。材料路径相对于课程 JSON，图片使用 PNG 或 JPEG。输出需要新文件名。
- **项目取材。** 检查 `ontowick select --json` 的授权选集是否对应本次岗位、培训用途、语言、业务范围和部署版本。已有匹配请求就复用。若项目给出另一组已批准的范围，按批准范围准备选集请求，再用公开命令重查。若只报告 `IMAGE_UNAVAILABLE`，继续尝试课件预览。制作器会重查并排除失效图片，把缺图提示交给宿主。规则依据有冲突或无法重查时，先处理对应缺口。只把读者正文和授权画面带进课堂。
- **组织教学。** 按学习目标、操作前判断、画面演示、判断练习的顺序安排课件。用已有事实说明前置条件、操作结果与异常处理。用一张新单据让学员练习，讲者提示留到回答后。可用 `teaching` 中的 `goals`、`practice`、`speaker_notes` 定制新课件，每项最多 250 字。具体规则值保留在规则页。讲者提示可以写「等学员回答后，请他按规则页计算本单的累计上限，并说出超过上限时该联系谁」。在练习页和备注里避免抄写上限、计算结果或处理结论，减少规则变化后答案过期。

## 接入、发布和登记

1. 在项目内运行 `ontowick produce install --json`。需要 PPTX 依赖时，将上述依赖装在核心包所带的 `skills/manual-slides` 目录。
2. 写入 `.product-docs/inputs/production/<批次>.json`。设置 `format: "pptx"`、`title`、`source: { "type": "selection" }` 以及 `slides: { "business_name": "普通 A 仓采购收货" }`。可在 `slides` 内填写 `teaching`。有明确的受众禁用词时，在请求的 `restricted` 列出。
3. 执行 `ontowick produce preview <批次> --json`。实际打开返回的 `entry`，按 [制作检查](制作检查.md) 复核全部幻灯片、画面和备注。确认后执行 `ontowick produce publish <批次> --json`，交回 `entry` 和离线归档。素材缺口、预览和检查状态留在会话。
4. 由宿主统一处理 `registration.question`。收到明确批准或跳过后，执行 `ontowick artifact decide <批次> <approve|skip> work --json`。用 `artifact read` 接续已有批次。交付时只向用户展示可打开的成品、登记状态及实测范围。

## 更新上次课件

运行 `ontowick produce slides-find --json` 查找已登记课件。已知标题时可传入标题，有同名时再传业务名称，例如 `ontowick produce slides-find "新员工入库培训" "普通 A 仓采购收货" --json`。以返回的原作品及引用核对最新授权选集。

另开批次，保留标题和业务名称，填写原作品的 `artifact_id` 及 `slides.previous_revision`。用户有人工调整过的设计时，把 PPTX 另存到项目内，在 `slides.design` 给出相对路径。保留名为「课堂规则」的正文对象。工具只替换有变化的规则文字，按课件实际顺序重新登记引用。打开新预览逐页检查人工编写的练习和备注。旧的推算答案受规则变化影响时，先在讲师副本调整答案，然后以新批次复核和交付。规则拆页、授权图片或原对象发生无法安全复用的变化时，保留设计稿和已交付版本，复核后重新预览。

从普通材料制作时直接交付文件即可。原有 Product Docs 资料包仍可用 `pdocs build --format pptx` 处理其课程输入。
