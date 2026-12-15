# KU-10 P01 Codex 对照预检

[#119](https://github.com/phoben/product-docs/issues/119) 的固定候选、六个隔离试次和离线交接已准备。**本机 Codex 子查证未通过隔离预检，首对停在启动前。** 现有 ChatGPT 账户可读回额度窗口及两个获准型号，但宿主有效配置仍有 5 个 MCP 定义。模型回合与试次名额消耗均为 0。

## 固定候选与公平材料

- 构建基线为 `bca7df0040c58316a0912858afac24c1564dce87`，从独立检出构建和安装。Windows 核心候选 57 项通过，归档 SHA-256 为 `3308e3bcef60f044d2b38d531a9aa357554c36edd95d6635510d2f82b05c3be8`。
- 按 [P01 冻结素材](KU-10-P01冻结素材.json) 核对公开 ERPNext 的四个原始文件和六段定位。固定问题是混合采购收货和更新库存发票时，取消和不同单位退货如何进入订单累计。独立六项判分沿用原 P01 规则。
- 安装包的查证原文单文件上限为 64 KiB，四份全文中有三份超过。隔离试次使用原件中已经冻结的六段摘录，空白行保留上游行号，共 8,049 字节。六个试次的两组材料一致。文件末尾只用合成任务标记登记维护差异。摘录里的上游代码字节未改写。这个预检验证摘录内的多文件检索和引用协议，全文检索另待验证。
- 顺序固定为「主查、主加子」「主加子、主查」「主查、主加子」。主查和配对主均为 `gpt-6.2-sol / medium`，子为 `gpt-6.1-terra / medium`，同一已有 ChatGPT 账户。两组沿用同题及同一独立评审标准。直接组使用获准原件，配对主窗口使用真实查证候选的简短交接。

批次准备在 `E:/ku10-p01-bca-prepared`，六个试次均为 `ready`。本地计划摘要为 `a96d2b575af0e673c52a73164436c72e972b743b949c59ff9c6969f057e49e0f`。安排至多 6 主和 3 子，每角色最多 120 秒。启动前预留主 40,000、子 100,000，首对预留 180,000，累计至多 540,000 tokens。名额和启动预留是本地硬门槛。服务商未提供本批硬 token 上限。首对结束后须先核对模型、权限、引用、用量和回执的完整性，失败保留并计入名额，停止扩测。

## 实际宿主预检

Codex CLI `0.177.4` 使用已登录账户以 App Server 的只读协议检查。账户类型为 `chatgpt`，10,080 分钟窗口已用 6%，没有已触限提示。型号目录列有两款指定模型，均支持 `medium`。窗口比例无法换算成可归属本批的 token 余额，型号目录没有逐型号费率。本轮对照的计量口径仅可观察 tokens 和额度窗口，价格差异待核实。

子查证按已安装适配器的启动参数请求禁用 Hook、工具功能及 Web 搜索，并要求空 MCP 配置。有效配置回读仍有 5 个 MCP 定义，得到 `independent_context_unavailable`。复验在 `config/read` 后停止，未启动线程或发送试次材料。此前的正常账户登录和目录可见性均不足以证明该路径满足隔离。后续需要同账户的受支持隔离配置通过有效配置校验，并核对首对可归属用量；本轮没有复制凭据或改动信任。

已安装工具生成的协议 schema 中，`thread/tokenUsage/updated` 可按 `last` 与 `total` 读回输入、缓存输入、输出、推理输出及总量。后续每个新会话须保留同一线程的型号、终态和最终 `total`，原始更新用于复核，累计快照不可逐条相加。主窗口新增输入只有可归因时才统计。当前只有 schema 及账户窗口证据，尚无 P01 实际模型计量。

## 离线交付回执

六个副本通过已安装产品生成正式收尾回执，保留 `presentation` 和批次/请求编号。另有一个隔离的确定性查证对照，使用同一产品核心在四个授权摘录原件中逐项验行，提交带引用的候选。真实 `maintenance verification handoff` 读回四个来源、当前适用、证据待核及未发布。显式撤权后再次读取返回 `authorization_revoked`。对照属于确定性替身，真实六个试次均未领取预算。

实际产品摘要状态是 `generated`，没有新的真实宿主展示证据。用同一安装包复跑了三项摘要、展示确认、重启接续及 Stop 离线测试，均通过。原生 Hook 和真实展示仍待验，正式发布数为零。

## 复现与证据

冻结候选收据可从 `build/ku10-p01-bca-source/build/product-docs/candidate/` 取回。新试次目录保留 `plan.json`、`trials.json` 与 `offline-result.json`。脱敏的账户、路由和隔离结果位于 `build/ku10-p01-codex-preflight.json`，SHA-256 为 `b4e3ff49983f0333bd569330256199f8d8bfabd4219c146d9ddf7bf34f8cf326`。

```powershell
$sha = '3308e3bcef60f044d2b38d531a9aa357554c36edd95d6635510d2f82b05c3be8'
node scripts/prepare-ku-10-p01.mjs $newTrialRoot $archive $sha build/ku10-p01-public/sources
node scripts/preflight-ku-10-p01-codex.mjs $newTrialRoot $codexExe
$env:KU06_ENTRY = "$newTrialRoot/node_modules/product-docs-workspace/dist/index.js"
node --test --test-name-pattern='KU-09|收尾提示跳过' tests/ku-06.test.ts
git diff --check
```

首对及后续两对保留待跑。#119、#120 和 #121 继续按原门槛验收。
