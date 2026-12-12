---
name: manual-slides
description: 从 Product Docs 正文和真实素材制作带讲者备注的可编辑 PPTX，按受众、目标和时长组织课程。
---

所有命令在当前项目目录执行；来源和资料位置由配置提供，请求文件名见 `.product-docs/inputs/README.md`。不传项目或输入文件路径。

# 制作培训课件

1. 读取资料目录与功能范围。确认授课对象、学习目标和时长，受众及功能使用资料包已有编号。
2. 准备课程 JSON，包含 title、audience、duration_minutes、feature_ids、learning_goals。学习目标来自用户需求，业务事实来自已保存的正文。新增业务结论先进入待确认项。
3. 执行 `pdocs build --format pptx`（课程保存为 `.product-docs/inputs/course.json`）。工具将对应功能、流程、步骤和素材转换成课件，并保留实际输入清单。
4. 打开 training.pptx，检查文字可编辑、素材清晰、讲者备注对应正文。根据目标复核讲授顺序和时间，必要时调整课程输入并重建。
5. 交付课件、课程输入、资料版本和引用清单，标明尚未实测的业务流程。
