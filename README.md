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
node dist/index.js validate examples/generated-web --json
node dist/index.js deps prepare site
node dist/index.js build --package examples/generated-web --format html
```

最后一条命令返回网页位置。用 `node dist/index.js serve <输出位置>` 打开本地预览。演示会真实提交样例申请并保存截图，结束后关闭临时服务。已有示例正文发生人工修改时，演示保留原稿并报告冲突。

## 在目标项目使用

源码开发时以 `node <工具仓库>/dist/index.js` 调用。通过本地候选 npm 包安装后可使用 `pdocs`。本项目尚未发布到 npm。

```powershell
node dist/index.js init <目标项目> --host codex
node dist/index.js doctor <目标项目> --json
```

进入目标项目后创建来源任务，按返回的任务包接续分析和写作。`needs_agent` 表示等待宿主。安装器追加自己的规则段和已实现技能，保留已有规则。用户接管的入口在升级时报告冲突，卸载时保留。

资料位置通过配置的 `docs_dir` 调整。正文、证据和生成基线跟随资料包保存。临时任务和独立工具环境放在 `.product-docs/`。实际运行版本不明或与目标不一致时，核验保留为受阻。

建站或视频环境准备成功后，`product-docs.lock.json` 保存可移交的固定版本、完整性和包探测记录，可提交给团队共用；实际安装位置、归属和 Remotion 使用声明保存在本机。普通准备与修复遵循共享锁，升级才切到本工具当前锁定的组合，回退会同步选中的历史组合。卸载保留共享锁及产品资料。共享事务中断时执行 `deps recover site` 或 `deps recover video`，发现人工改动后停止覆盖。

## 维护和培训输出

- `run create`、`run submit` 管理固定输入和宿主提交结果。
- `checkpoint` 保存、查询和恢复会话待办与维护建议，真实任务状态自动同步，见[会话检查点](docs/会话检查点.md)。
- `impact` 计算提交、PR 或本地任务之间的影响候选，未归属变化交宿主判断。
- `update` 对稳定正文块执行三方合并，冲突保留原稿和建议。
- `batch` 保存范围、预算、认领和恢复点，`audit` 对照独立业务清单统计覆盖。
- `deps inspect|upgrade|repair|rollback|uninstall|recover site` 管理建站环境，视频环境将末尾 `site` 换为 `video`。新代先验证再切换，旧环境和接管内容按归属保留。
- `build --format pdf` 生成中文打印版。`build --format pptx --course examples/course.json` 生成可编辑课件和备注。
- `build --format video --storyboard examples/storyboard.json` 使用真实截图制作字幕 WebM。Remotion 在独立环境中准备，版本、用途和验证见[第三方接入记录](docs/第三方接入记录.md)。

个人研究可先执行 `deps prepare video --license-use individual-research`，再给视频构建命令增加 `--renderer remotion` 输出 MP4。组织使用须按对应许可声明实际使用情境。

构建命令需指定 `--package examples/generated-web`，或在目标项目中使用配置好的资料包。完整命令见 `node dist/index.js --help`。构建成功只说明产物生成，业务核验、分页和讲解节奏分别检查。

## 候选包检查

运行 `npm run candidate:check`，会在 `build/product-docs/candidate/` 生成携带传递依赖锁的本地 npm 包，并从中文、空格目录干净安装，检查两种宿主入口、共享锁保留及网页、PDF、PPTX、字幕视频生成。它不发布到 npm，也不代替宿主实际调用及成品播放、编辑检查。跨平台记录和已知限制见[候选发行与兼容矩阵](docs/候选发行与兼容矩阵.md)。

自动 Hook 为显式选项：`hooks install|remove|recover --host codex|claude --root <目录>`。初始化不自动注册，也不修改原生信任记录；配置写入后的加载与执行按各宿主规则处理。两宿主已在独立验收项目完成用户原生审核及真实触发，未向工程根或用户级自动注册，见[审核与验收指南](docs/原生Hook审核与验收.md)。

若曾注册本工具的 Hook，卸载项目入口前先执行对应宿主的 `hooks remove`，再执行 `uninstall`。存在受管回调或未恢复事务时，工具保留项目配置并说明下一步，不留下指向已卸载项目的回调。

## 项目资料

- [实施方案](product_docs_implementation_plan_v1.md)和[开发蓝图](docs/实施任务蓝图.md)
- [GitHub 任务索引](docs/实施任务索引.md)
- [候选交接与已知限制](docs/发行交接.md)和[逐项需求验收](docs/需求与验收对照.md)
- [资料格式与示例](schemas/README.md)和[版本恢复契约](docs/资料版本与恢复契约.md)
- [样例运行方法](docs/样例运行.md)和[真实演示记录](docs/演示验证.md)

项目代码采用 [MIT 许可](LICENSE)。第三方技能与运行工具分别遵循各自许可，不因本仓库的许可而改变。
