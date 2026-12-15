# KU-10 Windows 小批原生试跑

[#119](https://github.com/phoben/product-docs/issues/119) 本轮收到一份可核对的原生答复和用量。Claude Code 直接查证完成，Windows Codex 和两条独立查证路径在发送材料前停住。完整矩阵、低成本模型对照和静默试点继续待评审。

## 范围与准备

执行基线为 `9ecb4792494fec1e744fa26341deae5c186f6626`。冻结包的源码为 `5827d97bdfef96c86fc1922e186f81677905e245`，归档 SHA-256 为 `eefacdd7a8731599d941110a5bee01c65c482a0740e8d6202aa2737b46879b21`。Windows 上重新从同一归档安装。用 [KU-10 冻结题](KU-10.md) 的第一题创建两个隔离 Git 项目，只给宿主 `policy/receiving.md` 的两版合成材料。两份原文 SHA-256 分别为旧版 `e6b6a0f282165fffeb395d6af655df8c6e307b0a4ed2a6ec0b3b4905ab75c30d` 和现行版 `5b5795b3be0e286a3bc4d215df2a0befb031a7d4820acac8e3f79b70049b4c16`。

批准上限为 4 个主会话、2 个子会话和合计 400,000 tokens。试跑实际有 1 个含模型回合的主会话、1 个零模型回合的 Codex 预检线程、0 个子会话。Claude 的启动前本轮可见用量为 0，脚本预留 60,000 tokens，限制一轮、禁用工具并配置 2,048 输出 tokens。Codex 启动前预留 32,000 tokens，配置 16,000 上下文和 12,000 自动压缩阈值。服务商未提供本批 token 硬限，两项预留用于逐次决定能否启动。模型结果或归属用量不明时保留已占用名额并停止后续调用。原生回合未重试，沿用已配置服务和账户额度。

## 实测

| 试次 | 结论 | 原因或依据 |
| --- | --- | --- |
| Claude Code 直接查证 | 通过 | CLI `2.1.346`。现有服务配置的默认、常规模型别名和子模型全部指向 `deepseek-flash[1m]`。启动与用量均返回该完整名称。宿主记录 `dontAsk`、0 工具、0 MCP、1 轮。 |
| Codex 直接查证 | 待验 | CLI `0.177.4`，现有 ChatGPT Pro 订阅窗口显示已用 0%，无额外积分。模型列表确认 `gpt-6.2-sol`，预检线程回执确认 `medium`、临时只读、无执行环境。宿主仍报告加载用户级指令，与仅限脱敏材料的隔离条件不符。阻断在 `turn/start` 前。自动审核拒绝复制现有身份文件到隔离目录。本轮沿用原授权边界，未发送材料。 |
| Codex 主加子 | 待验 | 批准组合为主 `gpt-6.2-sol`、子 `gpt-6.1-terra`，均 `medium`。冻结包的子线程与回合固定为 `low`。用已安装包复跑原生协议替身用例通过。 |
| Claude Code 主加子 | 待验 | 现有配置仅确认同型号路径。冻结包在启动子宿主前对带 `[1m]` 的准确型号返回 `paused / model_mismatch`，离线直接调用已安装包重现。两条独立路径均无原生查证回执。 |

Claude 本轮输入 565 tokens，缓存命中 0、缓存写入 0，输出 710，总计 **1,275 tokens**。从启动试次到返回共 6.634 秒，宿主记录 5.434 秒，其中 API 用时 5.354 秒。CLI 显示估算费用 **0.01646 美元**，服务商账单金额未核实。公开用量未提供“新增可见内容”和宿主提示各自的拆分。主窗口新增输入、主子差值、中位数及 P95 都保留待验。

Claude 答复两行。第一行准确说明普通 A 仓启用超收策略时，累计上限由订单量的 105% 调为 110%，向下取整、等于上限放行、撤销量排除，直送仓另核，并引用旧版 `9a4ad906af6ea0547ed99c844a14d4cb9fe8d913`、现行版 `d131fb8cf8c0caeb055bc755d18a6ba3eecb9f66` 的 `policy/receiving.md` 第 3 行。第二行交代只查证材料、未审核发布、未执行现场业务。答复没有提问，额外摘要调用 0，模型会话中人工追加提示 0 次。这两行来自主查试次可见答复。冻结包的维护摘要字段为空。

两份隔离项目均走显式 `finish` 和 `maintenance closeout finish`。开发回执为 `completed`、检查点 1。维护读回 `needs_review / CLOSEOUT_AUTHORIZATION_REQUIRED`。本轮样例项目没有登记维护派工、审核或发布权限，无维护批次、展示确认或正式发布。项目 Hook 未登记，宿主 Hook 禁用。本轮宿主未访问隔离 Git 文件或执行 CLI，由外层提供经摘要校验的两版原文。原生 Hook、独立查证回执和实际仓储运行暂无证据。

## 复现与证据

```powershell
node scripts/validate-ku-10-pilot.mjs prepare $sampleRoot $archive
node scripts/validate-ku-10-pilot.mjs codex $sampleRoot $codexExe node_repl codegraph cua_repl open-design reeve
node scripts/validate-ku-10-pilot.mjs claude $sampleRoot $claudeExe
```

`$sampleRoot` 取授权环境内的新隔离目录，`$archive` 指向已冻结归档，宿主使用实际可执行文件路径。Codex 最后列出当前本机注册的 MCP 服务名，脚本只对本次进程禁用。后两条逐条执行，每次进入模型回合前写入消耗名额的标记。同一批次的已启动组不可重试。原有账户配置仍须核对且使用同一授权。子查证前置用已安装包与 `tests/ku-04.test.ts` 的「适配器启动独立线程」用例复现。

Claude 原生事件文件 SHA-256 为 `7959a5bbb98425fa005c51282424d30c5db620bf8b62fd9ff587fa76360ac7f3`。原始事件与本地项目留在授权的 Windows 隔离目录。远端 CI、完整矩阵和 #120 待协调者后续安排。

## KU-04 兼容补丁和重建前置

补丁基于集成提交 `f37e1c2eeed71bb2cb21cb79d68aca837c618b8c`。合成替身复现了传入 `medium` 后 Codex 仍收到 `low`，以及 Claude 的型号参数校验在启动前拒绝 `deepseek-flash[1m]`。

- 取得明确批准后，将准确型号保留在项目维护授权的 `models`，并在 `.product-docs/inputs/maintenance-authorization.json` 加入 `"model_efforts": {"gpt-6.1-terra": "medium"}`，用当前授权修订执行 `maintenance authorization grant --yes`。可用档位为 `low`、`medium`、`high`、`xhigh`。新派工默认沿用已批准的型号档位，无配置的历史路径沿用 `low`。收尾输入可显式写 `"effort": "medium"`，请求值必须与授权一致。Codex 用同一档位启动线程和回合，线程返回不同档位时停在回合前。
- Claude 项目授权和收尾计划均使用完整的 `deepseek-flash[1m]`。替身核对该字符串是单个 argv 参数，并从启动、消息和用量回执读回完全一致的名称。仅授权基础型号时会阻止带后缀的请求。
- 协调者集成补丁后，在固定提交上执行 `npm run check`、`npm run build` 和 `npm pack`，冻结新归档及 SHA-256。Windows 与 Ubuntu 以新归档用 `node scripts/validate-candidate.mjs --archive <归档> --sha256 <新摘要>` 复验。隔离试跑使用新授权和新的查证批次。已登记的旧请求继续绑定原授权修订及原配置。

本补丁验证使用合成材料和受控替身，实际模型回合为 0。源码相关回归 45 项通过。设置 `$env:KU04_ENTRY = 'dist/index.js'` 后运行 `node --test tests/ku-04.test.ts`，构建产物专项 13 项通过。类型检查、构建和差异检查通过。上文原生试跑和用量记录仍对应原归档。Codex 主会话隔离、真实双宿主子查证及计费继续待验。

固定集成提交上的 [Windows 重建复验](KU-10-Windows重建复验.md) 记录了补丁进入候选后的实际子查证和中断用量。
