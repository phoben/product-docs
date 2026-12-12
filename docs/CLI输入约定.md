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
| event | event.json | 已计算的轻量事件，不在回调内重新分析来源 |
| pack | pack.json | 已完成构建结果的数组；输出自动选择新的 build/product-docs/offline 子目录 |

`validate`、`status`、`build`、`audit` 和维护命令使用配置的资料位置；`serve` 预览当前项目最近成功生成的 HTML。`doctor`、`recover` 和项目资产命令不接受目录参数。编号、版本、格式、角色等非路径参数仍按命令帮助使用。

自动化初始化示例（仅示范格式，不会自动创建执行请求）：

```json
{"hosts":["codex","claude"],"docsDir":"docs/product","language":"zh-CN","sources":["."],"hooks":false}
```

自动化卸载必须在 uninstall.json 明确 hosts，例如 `{"hosts":["claude"]}`，再执行 `pdocs uninstall --yes`。没有确认输入的非交互调用会停止，避免默认卸载全部平台。交互选择取消时不写入资产。
