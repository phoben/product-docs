# KU-10 P01 Codex 隔离补验

Codex 继承的 5 项 MCP 已能在试次进程逐项禁用。两个临时线程均未暴露 MCP 工具、资源或资源模板，但都报告了用户级指令来源。P01 首对因此仍停在模型启动前。此次模型回合、试次名额消耗和用量增量均为 0。

## 改动与验证

本轮从 `3829ea6172baf8d56d4dfdcf2adcf1500da2e56b` 接续。实际子查证适配器通过同一可执行文件执行 `mcp list --json`，只采集合法且唯一的服务名，在 App Server 试次进程逐个显式禁用。配置读回要求登记集合一致且全部为 `enabled: false`，线程状态还须确认没有 MCP 工具、资源和资源模板。未知或新增服务、启用状态不明、管理策略仍然启用、线程能力缺失证明或实际暴露能力，均停止模型调用。其他隔离检查继续要求只读、空执行环境及无附加指令来源。

行为负例先复现「已逐项禁用仍按继承定义拒绝」，修复后通过。同一测试覆盖非法服务名、未知服务、显式启用、状态不明，以及线程工具、资源、资源模板和不完整状态。构建产物 KU-04 回归 36 项通过，类型检查、构建及差异检查通过。

固定应用提交为 `535966977c16082a64566e21cffe446e3a16efc2`，Windows 候选归档 SHA-256 为 `6f0067d1f2776a14f9bfc718d129a58985c525c3a76596c54f14ed441bfacedd`，归档和收据在 `build/ku10-p01-codex-mcp-frozen/`。核心门禁 57 项和干净安装后隔离专项 3 项均通过。干净安装入口在 `E:/ku10-p01-mcp535-installed`。原 P01 对照计划与源材料沿用 [零模型预检](KU-10-P01-Codex零模型预检.md)，六个试次仍未占用；本轮只用新版安装包复核隔离。

## 真实零模型回执

| 检查点 | 本机证据 |
| --- | --- |
| 已有账户与路由 | ChatGPT 账户，目录列出 `gpt-6.2-sol / medium` 和 `gpt-6.1-terra / medium`。10,080 分钟额度窗口已用 7%，该比例无法确认本轮 token 余额或两型号价格。 |
| MCP 配置 | 发现 5 项；有效配置中五项逐一显式禁用。Web 搜索关闭，受控的 Hook、插件及执行工具特性均已禁用。 |
| 新线程能力 | 两个临时只读线程实际回报预期型号和推理档位，MCP 工具、资源及资源模板不可见。两个线程各报告 1 个指令来源，本机只读判定它是用户级 `AGENTS.md` 的路径引用，文件正文未读取。 |
| 安装包子查证 | 在附加 RPC 只读护栏下执行实际适配器，依次发送 `initialize`、`initialized`、`config/read`、`thread/start`。适配器自行返回 `paused / independent_context_unavailable`、`charge: false`。护栏未收到模型请求。 |

既有账户与配置留在原有授权位置。当前受支持的启动路径仍会加载用户级指令。后续须在获准的同账户隔离配置上重新取得无附加指令来源的线程回执，再验证首对的计量、权限与答复质量。当前没有 token、价格或费用的新对照证据，原 540,000 tokens 启动预留、6 主 3 子及逐角色约束均保留。

## 复现

```powershell
$trial = 'E:/ku10-p01-bca-prepared'
$dist = 'E:/ku10-p01-mcp535-installed/node_modules/product-docs-workspace/dist'
node scripts/preflight-ku-10-p01-codex.mjs $trial $codexExe $dist
node scripts/probe-ku-10-codex-child.mjs $dist $codexExe
$env:KU04_ENTRY = "$dist/index.js"
node --test --test-name-pattern='显式禁用的 MCP|Codex 适配器启动' tests/ku-04.test.ts
git diff --check
```

脱敏路线回执位于 `build/ku10-codex-mcp-native.json`，SHA-256 为 `7bf49cc0d055fc53d366df7d10fd6d8661e2d3c96b5f310e7cbded4e8e09acef`。实际子查证的只读回执位于 `build/ku10-codex-mcp-child-probe.json`，SHA-256 为 `3a7635b66cf8e0856e579dc7b5a161662e0cbbac7ea1c83674b985b6092e2435`。首对及后续试次、原生展示/Hook、完整矩阵和 #120/#121 均待验。
