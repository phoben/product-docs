# 当前项目的固定输入

命令始终在当前项目目录执行。以下文件位于 `.product-docs/inputs/`，不再通过命令传递文件路径。文件缺失或格式无效时，工具报告需要准备的文件，且不执行对应业务动作。目录、来源、输出位置从项目配置或持久任务记录读取。

| 命令 | 固定文件 | 内容 |
| --- | --- | --- |
| init --yes | init.json | hosts 平台数组；可选 docsDir、language、sources 字符串数组、hooks 布尔值 |
| uninstall --yes | uninstall.json | hosts 已登记平台数组，必须明确选择 |
| run create | remote.json（可选） | remote Git 地址和 ref 固定版本；没有此文件时使用项目配置 sources |
| run submit 编号 | 无 | 使用该任务的 task.allowed_output 暂存目录 |
| impact | impact.json | from_run/to_run，或 commit/from/to/release_from/release_to/pr；Git 范围可选 source_id 和 repo（配置来源编号） |
| update | update.json | 原更新请求，含 baseRevision、scopeId、changeId、完整 target、文件变更 |
| progress | progress.json | 原带依据的进度请求 |
| verify --runner web/cli/http | verify.json | 对应执行器的流程请求；网页证据自动放入 .product-docs/evidence |
| audit | audit.json | 独立业务范围清单，沿用审计器格式 |
| build --format pptx | course.json | 课程定义 |
| build --format video | storyboard.json | 视频分镜定义 |
| video-impact --changed 编号列表 | storyboard.json | 同一分镜定义 |
| batch create | batch.json | 批次计划 |
| batch finish 批次 项 token | batch-result.json | 本项执行结果 |
| checkpoint save | checkpoint.json | 完整来源向量、范围和有依据的维护建议 |
| knowledge save | knowledge.json | 2.0 项目、领域定义、独立应检清单、对象和候选所基于的项目摘要 |
| knowledge submit | knowledge.json | 2.0 知识候选、候选编号、三类依赖声明、范围进度和可选 Markdown 建议稿 |
| knowledge publish 编号 / knowledge recover 编号 resume 或 discard | 无 | 使用本工作树已评审的候选日志 |
| event | event.json | 已计算的轻量事件，不在回调内重新分析来源 |
| pack | pack.json | 已完成构建结果的数组；输出自动选择新的 build/product-docs/offline 子目录 |

`validate`、`status`、`build`、`audit` 和维护命令使用配置的资料位置；`serve` 预览当前项目最近成功生成的 HTML。`doctor`、`recover` 和项目资产命令不接受目录参数。编号、版本、格式、角色等非路径参数仍按命令帮助使用。

自动化初始化示例（仅示范格式，不会自动创建执行请求）：

```json
{"hosts":["codex","claude"],"docsDir":"docs/product","language":"zh-CN","sources":["."],"hooks":false}
```

自动化卸载必须在 uninstall.json 明确 hosts，例如 `{"hosts":["claude"]}`，再执行 `pdocs uninstall --yes`。没有确认输入的非交互调用会停止，避免默认卸载全部平台。交互选择取消时不写入资产。

## 评审和采纳知识

从 `knowledge read --json` 取得当前 `digest`，填入 `knowledge.json` 的 `base_digest`。首次发布 2.0 知识时填写 `null`。为候选填写唯一的 `submission_id`，只用小写字母、数字和连字符。并行候选可依次提交评审，提交后使用各自编号发布。两个候选基于同一修订时，先发布的生效，另一份需要按新基线复核。

在常规知识候选字段之外提供以下内容。

- `dependencies` 是采纳后整份知识的依赖清单。每项包含依赖方 `owner: {id, revision}`、使用理由 `reason` 和适用时间 `valid_time: {from, to}`，时间须带时区，开放终点用 `null`。
  - `kind: "direct"` 的 `target: {id, revision}` 指向精确的知识对象。文件片段、配置等原件通过指向该原件的证据对象登记。
  - `kind: "collection"` 登记 `scope_id`、来源及版本 `sources`、对象类型 `object_kind`、筛选条件对象 `conditions` 和匹配结果 `results`。每项结果填写 `{id, revision}`，无匹配时显式填写 `[]`。
  - `kind: "model"` 的 `target: {namespace, version, definition}` 固定所用模型版本及具体定义。核心根据本次知识内容补充摘要。
- `scopes` 只列本次复核的范围，每项包含 `id`、`inventory_revision`、来源及版本 `sources`、`completeness` 和 `pending`。完整时填 `complete` 且待办为空。仍有缺口时填 `partial` 并列明待办，已采纳的来源水位停在上次完整版本。未列的范围沿用已有声明。
- `documents` 可省略。每项包含正文编号 `id`、人工稿 Markdown 相对路径 `draft_path` 及建议全文 `proposed`。全新生成的正文可将路径设为 `null`。已有人工稿会与上次生成基线及建议稿对照，人工补充保留在采纳的 Markdown 中。已绑定路径的正文继续使用同一人工稿。查看并继续编辑时，可先从 `knowledge read` 取回最新合并稿。

执行 `knowledge submit --json` 得到候选差异和合并预览。成功时返回 `prepared`，正式读回仍停留在旧修订。遇到同段冲突、缺基线或缺草稿时，评审保留原稿和建议，处理后用新编号提交。确认预览后执行 `knowledge publish <候选编号> --json`。知识、依赖、范围和 Markdown 用同一个修订摘要读回。

中断后执行 `knowledge recover <候选编号> resume --json`，工具从固定候选及日志重试。发布决定写入前也可用 `discard` 撤销候选。决定写入后可在输入仍匹配时继续发布。基线、依据或人工稿已变化时，按当前内容重新评审并提交新编号。已发布的候选可重复查询原收据。使用过评审流程的项目继续走 `submit` 和 `publish`。
