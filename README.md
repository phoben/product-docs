# Product Docs

Product Docs 是通用产品资料工具的暂定名称。本仓库目前只有开发框架，尚不具备生成手册或执行 `pdocs` 命令的能力。

本项目采用 [MIT 许可](LICENSE)。第三方依赖遵循各自许可。

从 [实施任务蓝图](docs/实施任务蓝图.md) 查看如何从空框架开发工具、各模块如何协作，以及每项任务的开发步骤、交付物和验收方法。设计依据见 [实施方案](product_docs_implementation_plan_v1.md) 和 [方案评估](docs/方案评估.md)。

## 开发环境

建议使用 Node.js 24 LTS 和 npm。安装依赖并验证 TypeScript 配置：

```powershell
npm ci
npm run check
npm run build
```

`dist/` 为构建产物。Python、uv、浏览器及媒体工具按后续功能需要单独准备，本框架不安装它们。

## 目录

- `src/`：未来的 CLI、核心和适配器代码入口。
- `schemas/`：未来的资料格式及版本契约。
- `skills/`：未来的项目自有技能。
- `tests/`：未来的契约测试和集成测试。
- `examples/`：未来的可重复验收样例。
- `docs/`：项目设计和评估记录。
