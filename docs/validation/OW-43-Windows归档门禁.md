# OW-43 Windows 候选归档读取复验

[#128](https://github.com/phoben/product-docs/pull/128) 的 Windows push 和 pull_request 均在候选公开检查的第一条 `tar -tf` 失败，报 `Archive entry has empty or unreadable filename`。全量测试、运行时集成和 HTML 构建已通过。失败后仍上传了一个 tarball，公开检查和 57 项核心门禁尚未执行完成。

| 事件 | 实际检出 | Windows | Ubuntu |
| --- | --- | --- | --- |
| push | `b22d6df02e7bdeab3adffe994e449199516e6a4b` | [归档列举失败，上传未验 tarball](https://github.com/phoben/product-docs/actions/runs/49616196650/job/152798695555) | [588 个成员，57 项通过，候选已上传](https://github.com/phoben/product-docs/actions/runs/49616196650/job/152798694891) |
| pull_request | `8b205720935cfec601e3c7ce78a396e65e1a7e8c` | [归档列举失败，上传未验 tarball](https://github.com/phoben/product-docs/actions/runs/49616209881/job/152798739475) | [588 个成员，57 项通过，候选已上传](https://github.com/phoben/product-docs/actions/runs/49616209881/job/152798740257) |

两个检出均对应 `5d469ff747bc7a9fbd1b01964c37312818b9f29c`。托管任务日志表明使用 Windows Server 2025，镜像 `windows-2025-vs2026` 版本 `20261207.335.1`。工作流把 System32 加入 PATH，执行日志显示调用 `tar -tf`，未打印实际解析的二进制绝对路径或版本。镜像软件清单也未列出该信息。[固定镜像软件清单](https://github.com/actions/runner-images/blob/win25-vs2026/20261207.335/images/windows/Windows2025-VS2026-Readme.md)

## 在真实失败归档上复验

取 pull_request Windows 已上传的原始 tarball，SHA-256 为 `30e4fc65063b9a1b57878c9ccf9e4c0133f24d4b40b8922cebb7320a4bce34ba`。归档含 588 个文件，其中 98 个文件名通过 PAX 头保存 Unicode 路径，17 个文件路径超过 100 字节。本机 Windows 的 bsdtar 3.8.9 能列出原档，托管的读取错误未在该版本的本机环境重现。以同一原档把系统 tar 移出 PATH，旧入口立即报 `ENOENT`，确认原门禁依赖宿主归档器。

修复后使用负责打包的 npm 自带的 tar 读取器，从真实归档读取 PAX 路径和文件正文。门禁拒绝包外路径、链接、特殊类型、重复成员和读取器无法检查的成员，逐项比对实际文件与 npm 清单，再计算文件列表摘要。正文仍执行机器路径、凭据标记和历史示例浏览器绝对路径检查。

Windows 和 Ubuntu WSL2 在 PATH 不含系统 tar 时，均读全同一份原档的 588 个文件及其中的 98 个 Unicode 文件名，排序的文件列表摘要均为 `f08fce0421fc63b2459b20be1bcdccbf44f3a5b0ceb7671b18a5534b50a86840`。两端另验证了包根之外的成员、与 npm 清单不符、正文含机器路径都会被拒绝，Ubuntu 还验证了符号链接拒绝。验证原件留在本机。

## 最终本地候选

打包和验收工具提交为 `5e75cf69e4bd0386c24e6d08568d54d7afd3bae4`。Windows 打包生成候选 SHA-256 `7ccc1c23164348e10f04b353bea79fe1a916f1ded0c926d9473c4e3f9a8e8ffc`，Ubuntu 使用完全相同的 tarball。两端公开归档检查均通过，共 565 个文件，排序清单 SHA-256 均为 `bb66fdb5882298188dc8609f76dbc0f1fbca3a0323cbab5789599cc08929f04b`。两端各通过 57 项核心检查，零失败、零跳过。

| 本地环境 | 核心检查 TAP 摘要 |
| --- | --- |
| Windows 11，Node.js 24.19.0、npm 11.17.0 | `8e873ebbe36506792a7ed314a89fb4ec55932c73e6761dba800b95161408ac22` |
| Ubuntu WSL2，Node.js 24.18.0、npm 11.16.0 | `6acb6dec098d304e1605db8597068bae75cd30f1cddab9c02fdaf05485b08d79` |

复现时先用 `npm run build` 构建，再运行 `node scripts/validate-candidate.mjs --core-only --archive <候选.tgz> --sha256 <摘要>`。#128 的两个托管失败状态保留，修复提交尚未触发新的远端 CI。
