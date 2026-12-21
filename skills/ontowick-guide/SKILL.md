---
name: ontowick-guide
description: 指导 Agent 在项目中使用 OntoWick 查询、追溯和维护知识，按岗位、用途和版本取用已授权资料，并据此编写用户自己的手册、培训或 RAG 制作技能。用于了解 OntoWick、接手已有项目或编写消费其知识的技能。
---

# 使用 OntoWick

OntoWick 在项目中维护有版本、来源和审核状态的业务知识。Markdown 保存可读正文，结构化数据记录稳定编号、条件、关系和引用。同一规则可以用于多个作品，各自的读者、版式、工具和交付方式由用户决定。

## 查阅和取用

- 在目标项目目录使用该项目的 OntoWick CLI。先看 `ontowick --help`，已初始化的项目也可读取 `.product-docs/inputs/README.md`。了解业务时用 `ontowick context "业务问题" --json`，沿返回的同版引用核对正文和来源。
- 制作前确认读者、用途、产品版本和知识修订，沿用该范围的授权选集。先用 `ontowick select --json` 核对范围，再用 `ontowick select export --json` 取得可交付正文及图片。把 `reader_directory` 交给制作流程。
- 为获准的检索用途准备知识包时，用 `ontowick knowledge export --json`。`manual.md` 是读者正文，`entries.jsonl` 是结构化条目，`manifest.json` 用于核对版本、文件摘要和明确撤回。存储、同步、索引和查询配置按用户选定的系统处理。
- 保留影响结论的条件和例外。遇到 `partial`，核对缺项是否影响本题或本次交付。需要运行核验时记录实际角色、版本和结果。稳定规则编号用于定位和引用，读者正文以业务名称和说明表达。

## 维护知识

发现源码、业务约定或部署变化时，先用 `ontowick review status --json` 查看待复核范围，再按项目指引核对依据和版本。将有依据的更新交给正式知识提交与审核流程，保留人工修订。取材时使用当前获准修订。作品需要更新时，由该作品的制作流程生成新版。

## 编写用户自己的技能

当用户要创建一项消费 OntoWick 知识的技能时，读 [制作技能的编写示例](references/authoring.md)。按用户选择的宿主、制作工具和交付位置编写。若用户只要了解或核对知识，沿上面的查询流程处理。
