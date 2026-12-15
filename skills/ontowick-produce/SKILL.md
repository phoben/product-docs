---
name: ontowick-produce
description: 为指定岗位制作一页可离线打开的培训作品。在项目授权范围内读取知识选集，也可使用用户直接提供的材料。
---

# 制作一页培训作品

先确定读者、任务和要交付的作品。项目需求已有岗位和用途时直接采用。遇到会改变操作结果的范围差异，再集中请用户决定。

1. 已接入项目时，沿用与本次岗位、用途、语言和版本相符的选集请求。运行 `ontowick select --json` 检查它是否仍然授权。保留影响操作结果的限制条件，核对缺图和需要复核的规则。读者只需看到授权正文及图片。
2. 用户直接给出材料时，使用已指定的正文、版本和图片。没有安装 OntoWick 时，可以将普通文本和图片组织成可离线打开的一页 HTML。用相对路径配图，按岗位动作、结果和异常处理组织内容。
3. 已启用可选连接层时，把制作请求放在 `.product-docs/inputs/production/<批次>.json`。设置 `format: "html"` 和读者可见的 `title`。项目选集使用 `source: { "type": "selection" }`。独立材料使用 `source: { "type": "materials", "version": "...", "text": "...", "images": [{ "path": "...", "label": "..." }] }`。文本及图片使用项目相对路径。输入变化后另开批次，发布受阻时可返回原预览。
4. 运行 `ontowick produce preview <批次> --json`，在项目内打开返回的 `entry` 核对正文和图片。若返回 `image_review`，由获准复核者按下文记录结论。用户要求交付时，运行 `ontowick produce publish <批次> --json`，交回读者入口和归档路径。发现内部清单、所有者标识或断链时，按诊断定位并复核。
5. 把 `publish` 返回的 `registration` 交给宿主处理。只有返回 `question` 才由宿主集中询问一次。收到回答后按同批编号使用 `ontowick artifact decide <批次> <approve|reject|skip> work --json`，接续时用 `artifact read`。把登记结果留在项目和会话。

### 项目图片交付复核

选集沿用已授权的岗位和用途。通过项目连接层直接交付普通材料时，带图批次在请求里写明 `audience: { "role": "仓管员", "purpose": "training" }`。只安装独立技能在本机制作的入口沿用原用法。

获准复核者实际检查当前预览中的截图、图内文字和复用课件设计，再将结论保存为 `.product-docs/inputs/production/<批次>.image-review.json`。将本次预览返回的完整 `image_review` 原样放进 `binding`，填写 `"method": "manual"`、真实复核人 `reviewer` 及 `conclusion`。只有 `approved` 能发布，发现越界用 `rejected`。待复核、未实际查看或无法确认时保留待办。视频还需原有的播放复核。

系统以当前来源哈希、项目授权、岗位、用途和预览文件摘要核对记录。变化后重新预览并复核，原记录不能跨批次复用。审核记录由项目维护者管理，预览、记录和审批信息均留在项目内。项目没有自动 OCR，也不能仅凭文件字节检查未发现受限词即认定图内文字合规。

合成样例可以演示制作流程。业务是否已经实测，以指定账号在固定版本的实际结果为准。
