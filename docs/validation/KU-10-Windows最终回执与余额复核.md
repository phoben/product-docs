# KU-10 Windows 最终回执与余额复核

[#119](https://github.com/phoben/product-docs/issues/119) 的新候选已通过 Windows 安装后检查，隔离试次已准备。**当前无法确认可在原额度内继续。** 上一轮中断的 Claude 子会话仍缺可归因的最终计量或可靠上界。本轮实际启动模型回合为零。

## 固定候选与隔离试次

| 项目 | 实测 |
| --- | --- |
| 集成源码 | `202d1af51ad9febefce3f4d69a303438714e668b` |
| 冻结归档 SHA-256 | `f7311d506a5d4701d150c0170c67e6b3733d1442b805c92732e19bdd7a61c4b7` |
| Windows 核心候选 | Node `24.19.0`、npm `11.17.0`，57 项通过。TAP SHA-256 `fa92da38286733b7d10148875ae1debd5f158d1e40ad0539748a88b4d6d551f4` |
| 安装后回归 | KU-03～KU-06 加 KU-10 共 50 项通过，0 失败、0 跳过。类型检查、构建及差异检查通过 |
| 试次准备 | 在 `E:/ku10-pair-202d` 干净安装，重建与上轮相同的两版合成材料。显式收尾后状态为 `ready`，仅允许读取、派工、认领和提交。预留本地 1 个维护单位，已用 0，目录中没有主会话或子会话启动标记 |

已安装适配器的协议替身验证了正反两侧。完整型号启动后，消息层的相应基础型号可先进入读取流程；只有同一会话的成功最终事件同时给出唯一、完整的获准型号及整组用量字段，候选才接纳。跨会话消息或最终事件、最终仅报基础名、混合型号、缺最终回执、缺用量和触及轮次限制均停在候选提交前。缺最终回执时，阶段用量可以从查询断点读回。已安装包同时通过「独立审核通过仍须有当前发布授权」用例。

## 历史用量与名额

| 项目 | 已核实 | 未知或不能归属 |
| --- | --- | --- |
| 主会话名额 | 占用 2/4。一次 Claude 主查实际调用，一次 Codex 零模型回合预检按上一轮保守口径计入 | 剩 2 个名额，token 额度仍需独立核算 |
| 子会话名额 | 占用 1/2，为上一轮中断的 Claude 子会话 | 剩 1 个名额，当前暂不启动 |
| 已完成的 Claude 主查 | 最终共 1,275 tokens，565 未缓存输入、710 输出、缓存读取及写入均为 0 | 服务商实扣金额未取得 |
| 中断的 Claude 子会话 | 1,625 个可归因阶段输入 tokens，缓存读取及写入阶段值均为 0。同一消息的三个流式片段按消息编号去重为一条 | 最终输出、缓存计量、整轮总量及费用未知。服务商级用量上界未找到 |
| 整批 400,000 tokens | 已知至少 2,900 tokens。本轮新增为 0 | 剩余额度不能核实。397,100 只是剩余量的算术上限，无法保证可用余额达到这个值 |

复核了以下本机数据源：

- 上次中断的原始流与暂停回执。按会话键锁定 61 条事件，其中 56 条系统事件、3 条模型片段、2 条工具结果，最终 `result` 为 0 条。用量 SHA-256 关联使用同一份原始流，其摘要为 `216bdba70359b14cb206907ae44bad6ebb866c0ad17251c03ad3d8e797e7c90a`，会话键 SHA-256 为 `f37873d6991ef04e4beca2246c85d1bd18984519a56ab9c9cac38ca98142a042`。
- Claude 本机会话索引精准匹配到同一会话。索引仍显示忙碌，但对应进程已不在，记录仅含状态与会话元数据，无计量字段。项目转录目录未找到该会话转录。上次使用了 `--no-session-persistence`。
- Orca 的 Claude 会话 ID 索引、来源、会话与日用量、用量读数均未匹配。约格 Tokens 本机账本以 SQLite 只读模式按会话键及其摘要查询，会话关联、耗时、用量事件均无对应项。未发现已打开的账户用量页。本轮无可用的服务商逐请求账单记录。其他会话或账户级的总量没有计入本票。

上次的 120,000 tokens 是本地启动预留。输出上限、轮次限制与阶段输入都无法证实服务商对整轮计量的上界。若仍沿用下一对试次预留 120,000 加 60,000 的条件，在已知主查 1,275 tokens 外，中断子会话的可靠整轮上界须不高于 218,725 tokens，才足以证明可为这一对试次预留额度。当前证据未达到这个条件。

## 本机复用与复现

- 归档及预算审计副本在工作树 `build/ku10-202d-frozen/`。审计 SHA-256 为 `051ede8add67522901081cf8f7acdae87deb97e31324dcb6995bf4dd797ca585`。
- 已安装入口为 `E:/ku10-pair-202d/node_modules/product-docs-workspace/dist/index.js`，试次项目为 `E:/ku10-pair-202d/warehouse`。批次与请求编号保存在隔离根的 `fixture.json`。该目录内的 `budget-audit.json` 保留暂停结论。试跑入口先校验归档与可核实余额，本机以不存在的宿主程序路径做零回合预检，确认为预算门槛提前拦截。

```powershell
npm run check
npm run build
node scripts/validate-candidate.mjs --core-only
$env:KU03_ENTRY = $env:KU04_ENTRY = $env:KU05_ENTRY = $env:KU06_ENTRY = $installedCli
node --test --test-concurrency=3 tests/ku-03.test.ts tests/ku-04.test.ts tests/ku-05.test.ts tests/ku-06.test.ts tests/ku-10.test.ts
node scripts/validate-ku-10-claude-pair.mjs $newSampleRoot $archive $sha $previousMainSummary $claudeExe prepare
git diff --check
```

`prepare` 只安装、构造样例和登记本地任务。回传的现成隔离目录可直接用于只读状态查询。主子原生对照、完整矩阵、Ubuntu 新包、远端 CI 和 #120 仍待后续验收。

后续另获授权的尝试见 [Claude 单独授权续测](KU-10-Claude单独授权续测.md)。本页核查的历史用量和余额结论仍适用。
