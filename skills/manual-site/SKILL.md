---
name: manual-site
description: 从现有 Product Docs 资料包构建并预览静态网页，保留资料版本和素材引用。
---

所有命令在当前项目目录执行；来源和资料位置由配置提供，请求文件名见 `.product-docs/inputs/README.md`。不传项目或输入文件路径。

# 制作网页手册

1. 读取目标项目的 product-docs.config.json，确定资料根目录和受众。先执行 `pdocs validate --json`。遇到缺失引用或依据冲突，先修复并保留待办。
2. 运行 `pdocs deps prepare site` 准备独立建站环境，再执行 `pdocs build --format html`。记录返回的 output。
3. 用 `pdocs serve` 预览，检查导航、中文正文和实际图片。构建成功只表示成品生成，业务核验状态取自资料包。
4. 交付实际路径、资料版本和未完成项。原始依据、执行脚本及本机日志不进入网页导航。
