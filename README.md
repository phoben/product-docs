# Product Docs

Product Docs 是本地优先的产品资料工具。宿主 Agent 分析业务和撰写说明，CLI 管理固定输入、资料校验、操作证据、增量维护和成品构建。

已完成[开发蓝图](docs/实施任务蓝图.md)中的工具实现及候选验收，覆盖可重置样例的真实图文、本地维护、批次调度和多种成品。实际结果与保留的限制见[实施进度](docs/实施进度.md)，正式公开发行另行安排。

## 开发与演示

已在 Node.js 24、Windows PowerShell、Python 和 uv 环境验证。先安装依赖和配套浏览器，再构建工具。

```powershell
npm ci
npx playwright install chromium
npm run check
npm run build
node scripts/demo.mjs
node scripts/prepare-demo-project.mjs
node dist/index.js validate --json
node dist/index.js deps prepare site
node dist/index.js build --format html
```

最后一条命令返回网页位置。用 `node dist/index.js serve` 预览当前项目最近构建的网页。演示会真实提交样例申请并保存截图，结束后关闭临时服务。prepare-demo-project 会在当前工具仓库初始化演示配置，不启用 Hook；已有示例正文发生人工修改时，演示保留原稿并报告冲突。

## 在目标项目使用

源码开发时以 `node <工具仓库>/dist/index.js` 调用。安装本地候选 npm 包后，可使用 `ontowick` 或兼容命令 `pdocs`。两者共用当前目录的配置和安装记录，现有 `pdocs` 脚本可沿用原参数和 JSON 输出。本项目尚未发布到 npm。

Node.js 应用可通过 [SDK 查询](docs/SDK查询.md)读取宿主授权范围内的项目知识。

### 让 Agent 安装和接入

可以直接说「在这个项目装 OntoWick」，也可以指定「今后进入采购项目组时自动接入」。第二种方式会在获准的 Codex 或 Claude Code 配置中登记用户级入口。具体项目或工作区范围不明确时，先确认范围。用户随后只需说「请规划采购退货」，宿主即可先检查当前项目，再按授权接入或复用已有知识。

用户明确授权「安装并接入当前项目」时，包安装和项目接入在同一轮完成。以 Claude Code 为例，核对当前项目的可执行版本后，在项目根运行 `npm exec --offline --no -- ontowick onboard "采购退货" --host claude --yes --json`，读回当前宿主的项目规则和首查结果。默认核心接入无需启用 Hook、MCP 或用户级规则。用户仅授权安装包时，保留接入待办。

Agent 先检查当前宿主、Node.js 版本和已有程序。只从获准的发行源取得固定版本；未公开发行时使用交付方提供的候选包。核对发布记录中的包名、版本和 SHA-256，确认候选包的摘要一致，再装入有权使用的 npm 前缀。仅安装到当前项目时，给 npm 显式传入该项目的绝对路径作为 `--prefix`，避免空项目沿用父目录的 npm 清单。禁用生命周期脚本后安装，先用 `ontowick --version --json` 核对实际运行的版本，再接入已授权项目。仅装在项目内时，可从项目根用 `npm exec --offline --no -- ontowick --version --json` 核对，后续调用也沿用这个入口。已有可用版本时先保留它，待候选通过核对后再切换。验证新会话能从运行环境找到相同版本。宿主要求重新开会话或审核信任时，按宿主提示完成后继续。

```powershell
# Agent 在已授权的当前项目执行。
ontowick onboard "采购退货" --host codex --yes --json
# Agent 在用户明确授权的工作区目录登记范围。授权单个项目时省略 --workspace。
ontowick discovery install --host codex --workspace --yes --json
ontowick discovery status --host codex --json
ontowick discovery upgrade --host codex --yes --json
ontowick discovery remove --host codex --yes --json
```

Claude Code 将示例中的宿主改为 `claude`。宿主环境能明确判定时可省略 `--host`。用户级规则调用 `onboard` 时省略 `--yes`，由工具检查目标是否在已登记范围。多根工作区目标明确时，只在对应项目目录调用。目标不明确时由 Agent 先确认。旧资料接入先返回迁移预检入口。新项目首查没有可引用的规则时，Agent 围绕当前需求核对原始资料。

用户级入口升级沿用原授权范围，移除后仍可在已接入项目独立使用。规则保留用户正文，受管段被人工修改时会报告冲突。用户级写入中断可用 `ontowick discovery recover --host codex --yes --json` 核对遗留锁和当前规则。项目写入中断使用 `ontowick recover --json`。

### 手动管理项目

```powershell
ontowick init
ontowick upgrade
ontowick uninstall
ontowick doctor --json
```

项目管理命令使用当前目录，不接受项目或输入文件路径。`onboard` 和任务查询可从子目录定位当前项目根。`init` 交互多选平台、配置来源与资料位置，可选择配置会话 Hook。`upgrade` 一次更新所有已登记平台及已启用的 Hook。`uninstall` 交互多选移除平台，并自动解除其受管 Hook。其余平台和用户资料保留。Hook 定义改变后仍由用户按宿主原生规则审核。

自动化使用 `init --yes`、`uninstall --yes`，必须预先在 `.product-docs/inputs/init.json` 或 `uninstall.json` 明确平台选择。没有交互终端且没有明确输入时停止，不默认卸载全部。完整固定文件表见 [CLI 输入约定](docs/CLI输入约定.md)。

初始化接入知识核心。新会话的项目指引会要求先用 `ontowick context "业务关键词" --json` 查询，再沿引用调查。技能在仓库中单独分发，已有技能文件由用户继续维护。

### 可选的 OntoWick 指导技能

[ontowick-guide](skills/ontowick-guide/SKILL.md) 教 Agent 查询、追溯、维护和按权限取材，也可指导用户编写客户手册、培训课件或面向特定 RAG 的制作技能。在要使用技能的项目目录执行以下命令，源可用 OntoWick 仓库的本地路径。

```powershell
npx skills add <OntoWick仓库路径> -s ontowick-guide -a codex
```

Claude Code 使用 `-a claude-code`。旧版十个技能的原文件存放在[备份归档](archive/legacy-ontowick-skills.zip)，对应提交 `07b13a8`。既有 CLI 安装记录仍可读，升级遇到旧技能时保留现场；显式卸载只处理仍能确认归属的旧文件。

资料位置通过配置的 `docs_dir` 调整。正文、证据和生成基线跟随资料包保存。临时任务和独立工具环境放在 `.product-docs/`。实际运行版本不明或与目标不一致时，核验保留为受阻。

建站或视频环境准备成功后，`product-docs.lock.json` 保存可移交的固定版本、完整性和包探测记录，可提交给团队共用；实际安装位置、归属和 Remotion 使用声明保存在本机。普通准备与修复遵循共享锁，升级才切到本工具当前锁定的组合，回退会同步选中的历史组合。卸载保留共享锁及产品资料。共享事务中断时执行 `deps recover site` 或 `deps recover video`，发现人工改动后停止覆盖。

## 维护和培训输出

使用候选包时，可按需在安装候选包的 npm 项目中准备制作依赖。网页核验、PDF 和浏览器录制用 `npm install --save-exact playwright@1.66.0` 和 `npx playwright install chromium`，课件用 `npm install --save-exact pptxgenjs@4.0.1`。

- `run create`、`run submit` 管理固定输入和宿主提交结果。
- `checkpoint` 保存、查询和恢复会话待办与维护建议，真实任务状态自动同步，见[会话检查点](docs/会话检查点.md)。
- `impact` 计算提交、PR 或本地任务之间的影响候选，未归属变化交宿主判断。
- `update` 对稳定正文块执行三方合并，冲突保留原稿和建议。
- `batch` 保存范围、预算、认领和恢复点，`audit` 对照独立业务清单统计覆盖。
- `deps inspect|upgrade|repair|rollback|uninstall|recover site` 管理建站环境，视频环境将末尾 `site` 换为 `video`。新代先验证再切换，旧环境和接管内容按归属保留。
- `build --format pdf` 生成中文打印版。将课程保存为 `.product-docs/inputs/course.json` 后，`build --format pptx` 生成可编辑课件和备注。
- 将分镜保存为 `.product-docs/inputs/storyboard.json` 后，`build --format video` 使用真实截图制作字幕 WebM。Remotion 在独立环境中准备，版本、用途和验证见[第三方接入记录](docs/第三方接入记录.md)。

个人研究可先执行 `deps prepare video --license-use individual-research`，再给视频构建命令增加 `--renderer remotion` 输出 MP4。组织使用须按对应许可声明实际使用情境。

### 导出独立知识包

准备获准的检索选集后，运行 `ontowick knowledge export --json`。把返回的 Markdown、结构化条目和版本清单交给自己的存储或检索流水线。见[知识包导出](docs/知识分发.md#独立导出)。

### 从选集制作一页作品

在当前项目运行 `ontowick produce install` 启用可选连接层。准备 `.product-docs/inputs/production/<批次>.json` 后，用 `produce preview <批次> --json` 打开预览。带图或复用课件设计的批次需记录当前受众下的图片复核结论，再用 `produce publish <批次> --json` 得到离线读者入口和经过展开复核的 `reader.tar.gz`。发布使用本机 `tar`，预览只需要 Node.js。见 [OW-34 制作与复核验收](docs/validation/OW-34.md)。

宿主可通过 `select export` 把按岗位授权的材料交给自选技能。用 `produce uninstall` 停用连接层后，仍可使用知识查询、选集和通用作品登记，已经交付的文件可以继续打开。

构建使用当前项目配置的资料位置。`run submit <编号>` 自动读取任务固定的暂存目录，其他业务请求从 `.product-docs/inputs/` 读取。完整命令见 `ontowick --help`。构建成功只说明产物生成，业务核验、分页和讲解节奏分别检查。

### 旧资料迁移与回退

在旧项目目录运行 `ontowick migrate plan --json`，保存计划编号和原件摘要。暂停会改写资料的客户端、脚本和回调，确认共享来源也已隔离旧写入后，运行 `ontowick migrate apply <计划编号> --legacy-writers paused --json`。旧写入者无法暂停时，继续使用旧入口读取。

切换中断后，用同一计划编号运行 `ontowick migrate recover <计划编号> --legacy-writers paused --json`。返回 `undone` 表示发布前的事务已撤销，可以重新运行同一计划。返回 `finalized` 表示新版已经发布，索引已补建。若返回 `MIGRATION_EXTERNAL_EDIT`，记录会给出预检与当前摘要，保留现有文件和已有备份供核对。

需要退回旧版资料格式时，暂停两版写入并运行 `ontowick migrate rollback <计划编号> --legacy-writers paused --json`。回退先把新版修订、人工稿和范围待办存入返回的 `handoff` 目录，再撤下新版修订。将交接目录复制到独立位置后，先重新核对来源和授权，再用新版 `ontowick knowledge rebuild-index --json` 重建查询索引。

需要逐批试用分题检查时，在试点项目的 CLI、SDK 或 MCP 进程启动时设置 `ONTOWICK_EVIDENCE_MODE`。使用 `observe` 查看候选等级并保留人工复核，使用 `strict` 对已具备独立检查能力的范围启用判定。范围缺少适用检查时会收到 `EVIDENCE_CAPABILITY_REQUIRED`。使用 `rollback` 可撤下分题可信标识、暂停受控选集放行。恢复前先重新核对报告和来源。不设置该变量时沿用当前入口的兼容行为。

在试点启动时先用 `ontowick knowledge evidence-mode --json` 核对协议为 `1` 及所需模式。严格调用使用 `context --require-evidence-mode strict`，SDK 和 MCP 分题请求使用 `requireEvidenceMode: 'strict'`。若需切换到不认识该协议的旧构建，先停用严格入口并撤下它所使用的独立评测授权，再启用旧构建。

## 候选包检查

运行 `npm run candidate:check`，会在 `build/product-docs/candidate/` 生成携带传递依赖锁的本地 npm 包，并从中文、空格目录干净安装，检查两种宿主入口、共享锁保留及网页、PDF、PPTX、字幕视频生成。它不发布到 npm，也不代替宿主实际调用及成品播放、编辑检查。跨平台记录和已知限制见[候选发行与兼容矩阵](docs/候选发行与兼容矩阵.md)。

自动 Hook 可在交互初始化中选择配置，也可用 `hooks install|remove|recover` 管理当前项目已登记平台。工具不修改原生信任记录；写入配置后仍需宿主审核。既有两宿主原生验收记录见[审核与验收指南](docs/原生Hook审核与验收.md)，本次命令改版不等于新的回调定义已获用户信任。

`uninstall` 将选中平台的 Hook 与技能、角色、规则放在同一事务中卸载。用户修改过的 Hook 或未恢复事务会阻止操作；产品资料、共享依赖锁、缓存、备份及外部工具保留。需要移除独立运行环境时，另用 `deps uninstall site|video`。

## 项目资料

- [业务知识查询与索引恢复](docs/validation/OW-17.md)

- [实施方案](product_docs_implementation_plan_v1.md)和[开发蓝图](docs/实施任务蓝图.md)
- [GitHub 任务索引](docs/实施任务索引.md)
- [候选交接与已知限制](docs/发行交接.md)和[逐项需求验收](docs/需求与验收对照.md)
- [资料格式与示例](schemas/README.md)和[版本恢复契约](docs/资料版本与恢复契约.md)
- [样例运行方法](docs/样例运行.md)和[真实演示记录](docs/演示验证.md)

项目代码采用 [MIT 许可](LICENSE)。第三方技能与运行工具分别遵循各自许可，不因本仓库的许可而改变。
