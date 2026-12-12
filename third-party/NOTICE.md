# 第三方组件说明

Product Docs 使用以下外部组件。各组件保留其独立许可，安装包中的组件自带声明继续有效。

| 组件 | 当前锁定版本 | 用途 | 许可与来源 |
| --- | --- | --- | --- |
| Ajv | 8.17.1 | 资料格式校验 | [MIT](https://github.com/ajv-validator/ajv) |
| Playwright | 1.66.0 | 网页实测、PDF和字幕录制 | [Apache-2.0](https://github.com/microsoft/playwright) |
| markdown-it | 15.0.3 | 独立打印技能的 Markdown 排版 | [MIT](https://github.com/markdown-it/markdown-it) |
| PDF.js | 6.5.438 | 独立打印技能的文字提取、书签和逐页渲染 | [Apache-2.0](https://github.com/mozilla/pdf.js) |
| @napi-rs/canvas | 1.2.1 | 独立打印技能的 PDF 页面预览 | [MIT](https://github.com/Brooooooklyn/canvas) |
| PptxGenJS | 4.0.1 | 可编辑课件 | [MIT](https://github.com/gitbrent/PptxGenJS) |
| MkDocs | 1.6.1 | 静态网页 | [BSD-2-Clause](notices/mkdocs-1.6.1.txt) |
| Bootswatch | 5.3.2 | 网页主题 | [MIT](notices/bootswatch-5.3.2.txt) |
| Bootstrap | 5.3.2 | 网页样式和交互 | [MIT](notices/bootstrap-5.3.2.txt) |
| Font Awesome Free | 6.5.1 | 网页图标 | [代码MIT、字体OFL、图标CC BY](notices/font-awesome-6.5.1.txt) |
| Remotion | 4.0.549 | 可选MP4渲染 | [独立条件许可](https://github.com/remotion-dev/remotion/blob/v4.0.549/LICENSE.md) |

Remotion 运行时与官方技能通过独立安装取得，未纳入源码发行。项目记录实际使用情境、完整依赖锁和官方技能提交。字体由运行环境提供，成品记录所用字体名称及哈希，字体原文件不随本工具分发。

本目录 notices 保留网页主题相关的原始许可文本，locks 保存经过本次运行验证的依赖组合。新增或升级实际分发的资产时同步核对这些记录。
