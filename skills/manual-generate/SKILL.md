---
name: manual-generate
description: 从固定的单来源或多来源任务发现功能，整理带依据的产品资料，提交校验并首次发布到配置的资料位置。
---

所有命令在当前项目目录执行；来源和资料位置由配置提供，请求文件名见 `.product-docs/inputs/README.md`。不传项目或输入文件路径。

# 生成产品资料

## 固定完整输入

在目标项目调用 `pdocs run create --json`，使用项目配置的完整来源集合。读取返回的 run_id、task.allowed_output、task.known_package 和固定正文。重新进入会话时用 `pdocs run resume <run_id> --json` 取回正文。

逐项分析 `sources[]` 的固定文件和已读取片段，登记 `uncovered`、`unavailable` 及正文降级涉及的待办。`source` 和 task.source_version 只是主来源兼容字段，多来源须使用 task.source_versions 的完整映射。代码、测试和已有说明都是分析材料。

needs_agent 表示宿主需要继续分析，不能据此声称资料已完成。blocked 时先说明受阻原因。

## 发现与写作

1. 按用户目标列出入口、角色、操作流程和关键异常，从各来源的代码、测试、配置及业务说明提取证据，标明来源身份与固定版本。跨来源流程保留各自版本，不混用主来源编号。
2. 读取 known_package 已有资料，沿用功能、流程和步骤身份。新增实体使用带类型前缀的随机 UUID，改名保持编号。删除或停用已有功能需要明确依据，不能从文件消失直接推断。
3. 在 allowed_output 内建立独立资料包，采用发行包 schemas/product-docs.schema.json 的格式。Markdown 保存讲解，JSON 保存身份、执行和引用，避免重复维护同一段说明。
4. manifest.sources 与 task.source_versions 的完整来源集合及版本一致，每项证据使用自己的 source_id 和 source_version。声明范围、受众、已覆盖、排除、待确认和受阻项，覆盖分母以事先确认的业务清单为准。
5. 需要实测时调用 `pdocs verify`，将真实角色、环境、构建、断言和素材关联到相应步骤。没有运行条件时保留 not_run 或 blocked，不能编造成功或截图。
6. 人工补充保留在当前稿中，建议先放到暂存区。已有资料的后续维护使用 manual-update 的局部事务与基线合并。

## 校验、首次发布和接续

执行 `pdocs run submit <run_id>`，提交器从任务记录读取固定的 allowed_output 并校验，按返回诊断修复后重新提交。提交器核对完整来源向量、快照是否变化、资料格式及已有功能身份。completed 在此仅表示暂存结果通过检查。

首次交付执行 `pdocs run publish <run_id>`，将已验证候选发布到配置的资料目录并保存持久任务记录与生成基线。核对实际资料位置后再制作网页或其他成品。已有资料被保护时改走 manual-update，不用手工全文复制绕过保护。发布中断使用 `pdocs run recover-publish <run_id>` 核对并恢复。

任一来源发生变化时，用新任务固定完整来源向量，按 `source_drift` 列出的路径复核，沿用其他范围已有身份和待办。资料结构、真实业务核验、持久发布和成品构建分别报告状态。
