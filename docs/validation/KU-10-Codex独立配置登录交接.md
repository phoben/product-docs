# KU-10 Codex 独立配置登录交接

[#119](https://github.com/phoben/product-docs/issues/119) 的新独立配置已完成真实零模型预检。它尚未登录，两个临时线程都读到 0 个指令来源及 0 个 MCP 状态项。下一步需要用户在官方浏览器页面授权同一个 ChatGPT 账户。

## 登录入口

在本机 PowerShell 执行这一条命令。

```powershell
& 'E:/Develop/orca/workspaces/wiki-docs/ontowick-ku-10/scripts/start-ku-10-codex-profile.ps1' -Mode Login
```

脚本调用已登记的 Codex CLI `0.177.4` 的官方 `codex login`，由 Codex 打开浏览器。请在官方页面选择原来用于 #119 的同一个 ChatGPT 账户和工作区并确认。终端显示官方登录完成后，通知协调者复核即可。授权页面内容、链接、令牌和其他登录信息留在本机。若官方页面没有打开或授权未结束，入口会保留为未完成，由协调者核对。 [Codex 官方浏览器登录](https://developers.openai.com/codex/auth)

## 配置和零模型证据

- 独立目录为 `%LOCALAPPDATA%\OntoWick-KU119-Codex-cc365b7d`。子进程使用同一个 `CODEX_HOME` 和 `ONTOWICK_CODEX_VERIFICATION_HOME`，保留产品的原生路径。配置冻结到文件摘要 `4cdf58f7e74d2911ccad804ce8b86048ab0502b6bc2aa0596fb07f1d1f1a669e`，明确使用 ChatGPT 登录和独立目录的文件凭据存储。登录只由官方客户端把新账户记录写入该目录。准备过程只核对独立目录的文件存在性与宽泛权限规则，未读取旧账户凭据或更改信任。 [Codex 凭据存储](https://developers.openai.com/codex/auth#credential-storage)
- 构建兼容证据使用 [P01 隔离补验](KU-10-P01-Codex隔离补验.md) 的同一已安装候选，归档 SHA-256 为 `6f0067d1f2776a14f9bfc718d129a58985c525c3a76596c54f14ed441bfacedd`。真实原生适配器按 `initialize`、`config/read`、`thread/start` 和 `mcpServerStatus/list` 读回临时只读线程。主 `gpt-6.2-sol / medium`、子 `gpt-6.1-terra / medium` 都成功返回对应的线程配置。命令行登录状态为未登录，预检前后独立目录均无账户文件。未读取其内容。
- 产品通过线程检查后，零模型护栏在本机截住模型请求，收据中的 `paused / host_failed` 是该护栏停止进程后的适配器终态。两个线程均未向服务商发送模型回合，正式试次的名额和预算未占用。未登录的线程配置回执只证明隔离能力，登录后的账户、原生路由和额度须由协调者重新核对。

脱敏原生投影见 [预检数据](KU-10-Codex独立配置预检数据.json)，SHA-256 为 `17015d480928880e4dc59e407f3d1f0dfc16380cfeeebf86093745d7a29d61a6`。登录前可将命令中的 `-Mode Login` 换成 `-Mode Preflight` 复验零模型线程。配置目录内的本地清单绑定此次可执行文件和已安装候选。P01 原生对照、实际展示、Hook、完整矩阵、#120 与 #121 仍待验。
