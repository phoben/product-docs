---
name: manual-update
description: 根据固定版本变化更新现有产品资料，执行正文块三方合并、保留人工内容，并记录冲突及受影响成品。
---

# 维护现有手册

1. 读取 pdocs impact 输出，逐项说明业务变化、影响依据、需要修改的正文块、操作核验和素材刷新。未归属变化须先调查，不能直接忽略。
2. 从资料包 maintenance.json 读取当前 revision、功能范围及 analyzed_through。先完成相同目标版本的分析，再提交正文更新。无法确定范围或版本时保持待办。
3. 读取 provenance/baselines 下对应正文文件的 .baseline 历史稿、用户当前正文，以及本次拟生成正文。历史文件名为正文相对路径的 UTF-8 十六进制加 .baseline。缺少可靠历史稿时只提出建议，保留当前正文。
4. 使用 pdocs update 的请求文件提交 baseRevision、scopeId、changeId、target 和 files。每个正文文件包含 path、base 和 proposed，base 必须与持久生成基线完全一致。base 为 null 表示建议模式。具体 CLI 参数以 pdocs --help 的当前实现为准。
5. 更新器仅合并稳定正文块。块外人工说明原样保留，同块冲突保留用户当前内容，把新稿及原因写入持久事务记录。未冲突的修改可先保存，整个范围仍保留冲突待办。
6. 通过运行执行器单独核验所需操作，再提交新的步骤结果和素材。正文更新本身不会证明画面、业务条件或运行版本已通过核验。当前自动更新器尚未编排截图重拍，缺少结果时保留旧核验进度。
7. 查看返回的 changed_blocks、conflicts 和 revision，打开受影响成品的过期清单。需要恢复中断事务时使用 update recover，恢复器先核对现场，额外人工修改会阻止覆盖。

成功更新会维护持久生成基线。冲突建议和事务保存在 provenance/updates 的 .journal 文件，删除临时运行目录不会丢失它们。变更计划不代表必须重写全部候选内容，每项无需更新的判断同样保留依据。
