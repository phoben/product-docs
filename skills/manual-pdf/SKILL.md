---
name: manual-pdf
description: 从 Product Docs 资料包生成中文打印版 PDF，检查正文、图片和资料版本，并登记实际输入。
---

所有命令在当前项目目录执行；来源和资料位置由配置提供，请求文件名见 `.product-docs/inputs/README.md`。不传项目或输入文件路径。

# 制作打印手册

1. 读取目标项目配置，确认资料根目录、读者和资料版本。执行 `pdocs validate --json`，处理破损引用和运行证据冲突。
2. 执行 `pdocs deps prepare site` 准备建站环境，必要时执行 `npx playwright install chromium` 准备打印引擎。
3. 执行 `pdocs build --format pdf`。工具先构建同源 HTML，再输出 PDF 和输入清单。构建成功不改变资料本身的核验状态。
4. 打开返回目录中的 manual.pdf，抽查中文是否可选择、图片是否清晰、标题是否与段落分离、表格和步骤是否跨页截断。自动检查记录中的人工分页项由此次复核补充说明。
5. 交付实际 PDF 路径、资料版本、输入清单和仍未解决的问题。
