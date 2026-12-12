---
name: manual-update
description: 根据固定版本变化维护产品资料，登记完整来源分析，合并人工内容，并在同一事务中提交正文、JSON 和实际采集素材。
---

所有命令在当前项目目录执行；来源和资料位置由配置提供，请求文件名见 `.product-docs/inputs/README.md`。不传项目或输入文件路径。

# 维护现有手册

## 固定变化并登记分析

1. 将固定来源范围请求保存为 `.product-docs/inputs/impact.json`，执行 `pdocs impact` 后读取持久报告，逐项判断业务变化、依据、需修改的正文块、需重跑的操作和需更新的素材。未归属变化保留调查结果，无法确认的内容保持待办。
2. 多来源任务读取全部 `source_impacts`，收集每项的持久 output。目标 `target` 使用完整的来源编号到固定快照版本映射，包含未变化来源，不能只保留主来源。
3. 从资料包 maintenance.json 读取 revision、scope_id 和现有三类进度。准备进度 JSON，包含 `baseRevision`、`event`、`reason` 和 `impact_files`。分析事件的 event 使用 `scope_id`、`change_id`、`phase: analyzed`、`outcome: passed` 和完整 `target`。reason 说明已判断的业务影响、无需修改的理由及未处理项，impact_files 引用资料包 provenance/impacts 中的全部固定报告。
4. 执行 `pdocs progress`（分析请求保存为 `.product-docs/inputs/progress.json`）。只有报告覆盖完整目标向量时分析进度才会通过。使用返回的新 revision 接续更新，blocked 时保留原进度并补齐依据。

## 准备正文、结构和真实素材

1. 读取 provenance/baselines 对应正文的 .baseline、当前人工稿和本轮建议稿。基线文件名为正文相对路径的 UTF-8 十六进制加 .baseline。基线缺失或不可靠时仅输出建议，保留原稿。
2. 需要重新核验或重拍时，先执行 `pdocs verify --runner web`（流程保存为 `.product-docs/inputs/verify.json`，采集位置由工具管理），非网页操作使用 cli 或 http 执行器。检查实际状态、角色、完整来源向量、构建版本和每步断言，不能把截图存在当作通过。
3. 将真实执行结果转换成资料格式的 observation evidence、素材索引和流程引用。多来源证据按来源关联同一真实运行记录，完整记录来源版本，不能遗漏依赖来源或伪造通过。旧证据仍需保留时在对应来源 history_versions 登记其旧版本。旧环境保留原编号，新的构建环境使用新编号。
4. 准备 `pdocs update` 请求 JSON，包含 baseRevision、scopeId、changeId、完整 target 和 files。每个正文项使用 path、base、proposed，base 必须与持久生成基线一致，null 表示建议模式。
5. JSON 变更放入 structuredFiles，每项包含 path、base_sha256、proposed。图片放入 assetFiles，每项包含 path、base_sha256、data_base64、sha256。基线哈希来自当前文件原始字节，只有新文件使用 null。把 manifest 的完整目标、历史来源、环境档案、证据、流程引用、素材索引与对应新图片放入同一事务，保留仍被旧成品引用的素材和环境。

## 提交与核验进度

1. 执行 `pdocs update`（请求保存为 `.product-docs/inputs/update.json`），检查 changed_blocks、conflicts、revision 和事务编号。正文进度由更新事务推进，不能另行声称正文已完成。
2. 生成块外的人工文字原样保留。同块冲突保存建议和待办。包含 JSON 或图片的混合请求一旦正文冲突，整批内容不提交。纯正文请求可保存无冲突部分，但整个范围继续保持冲突状态。
3. 更新成功后执行 `pdocs validate`。准备运行进度 JSON，event 的 phase 为 verified，包含 role_id、完整 target 和 environment，后者包含 sources、environment_id、environment_version。只有当前资料的实际 observation 对应同一角色、环境、构建及各来源目标时，`pdocs progress`（核验请求保存为 `.product-docs/inputs/progress.json`） 才推进核验进度。缺少证明时保留旧核验和 blocked 待办。
4. 查看受影响成品的过期清单并重建所需输出。恢复中断事务使用 `pdocs recover-update <事务编号>`，恢复器先核对现场，新增人工修改会阻止覆盖。

决策及影响报告哈希保存在 provenance/progress，更新建议、事务和生成基线也随资料包保存。删除临时运行目录后仍能继续处理未完成事项。
