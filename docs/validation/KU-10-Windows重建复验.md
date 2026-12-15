# KU-10 Windows 重建复验

[#119](https://github.com/phoben/product-docs/issues/119) 的新候选通过 Windows 安装后回归。Claude 子查证已进入模型回合，但在生成候选前暂停。启动回执标为 `deepseek-flash[1m]`，模型消息标为 `deepseek-flash`。冻结包按完整标识核对并返回 `model_mismatch`。主会话没有启动，真实主加子对照仍待验。

## 候选和回归

| 项目 | 固定值或实测 |
| --- | --- |
| 候选源码 | `8ef787bb23fc29038d1356312587e021377d9851` |
| 归档 SHA-256 | `54e96019289527fc44e915d80edbf0499f59ce40f29f87d139126b57c13adc3f` |
| 环境 | Windows 11，Node `24.19.0`，候选打包与安装门禁 npm `11.17.0`，Claude Code `2.1.346`，Codex CLI `0.177.4` |
| 类型、构建和差异 | `npm run check`、`npm run build`、`git diff --check` 均通过 |
| Windows 核心候选 | 57 项通过，0 失败、0 跳过。TAP SHA-256 为 `64017bc8ecead509f3495da6ae3edd640972ad7009d1ce8a4e19ff4325cccc34` |
| 安装后集中维护回归 | KU-03～KU-06 共 34 项，0 失败、0 跳过。覆盖完整 Claude 型号、Codex `medium`、不同强度拒绝、回执、并发、撤权、审核和发布限制 |

归档和只读汇总留在工作树的 `build/ku10-8ef-frozen/`。Windows 完整成品门禁、Ubuntu 新包、远端 CI 保留待验。上一轮候选的跨平台结果见 [集中维护验收记录](KU-10.md)。

## 原生试跑与用量

沿用 [上一轮脱敏题和现有账户](KU-10-Windows小批试跑.md)，原样核对同一对收货原文摘要。原上限为 4 主、2 子及 400,000 tokens。本轮启动前，保守计入上轮两个主会话名额，其中一个是零模型回合的 Codex 预检，子会话名额为零，已知实耗 1,275 tokens。子会话预留 120,000、后续主会话预留 60,000，子会话最多四轮，配置 2,048 输出 tokens。服务商未提供采样批次的硬 token 上限。

| 步骤 | 结果 |
| --- | --- |
| Claude 独立查证 | 占用一个子会话名额。完整型号与已有服务配置匹配，原生启动回执确认 `deepseek-flash[1m]`、`dontAsk`、仅 `Read`、0 MCP。适配器提供隔离目录中两份获准原文。模型消息使用基础标识 `deepseek-flash`，候选停在 `paused / model_mismatch`。本地维护单位消耗 1，剩余 0。 |
| Claude 主会话 | 未启动。当前没有可供主窗口总结的独立候选，子会话也没有最终模型用量回执。 |
| Codex | 只读核对现有登录和 CLI 版本，已安装包用替身复验 `medium` 参数和档位不一致时拒绝。Codex 原生隔离仍待验，没有新模型回合。 |

子宿主进程耗时 2.019 秒。按消息 ID 去重后，能确认一个模型消息报出 **1,625 个输入 tokens**，缓存命中和缓存写入均为 0。消息中的输出字段为 0，属于中断前读数。最终输出、整轮总量和服务商费用未知。两轮合计至少 **2,900 tokens**，实际剩余额度无法确定，停在本次尝试，未重试。上轮已完成的 Claude 主查也在消息层报 `deepseek-flash`，最终用量层回报 `deepseek-flash[1m]`。这次缺最终回执，完整型号归属留待核验。同型号链路不用于评估低价模型收益。

原生子会话事件 SHA-256 为 `216bdba70359b14cb206907ae44bad6ebb866c0ad17251c03ad3d8e797e7c90a`。暂停回执 SHA-256 为 `a8bdc6eebe039c80584177c52173cbb42b6c0d798466e9e4e48accf56c1558ea`。只读汇总 SHA-256 为 `e406794ea40b17ca22f5f880ea4ecb2922ecfce7053f3343053567cb27cbe2d0`。原始事件和隔离 Git 项目留在授权本机。

## 交付和发布边界

本轮走显式收尾，项目未安装 Hook。收尾读回显示待处理，摘要生成为空，未确认展示。独立候选、用户可见主答复、独立审核及正式发布均未发生，发布修订数为 0。试跑授权只允许读、派工、认领和提交。隔离项目直接调用发布被拦在缺少领域调查计划。另在已安装包中复跑审核已通过但无发布权的合成场景，实际返回 `action_not_allowed`，旧知识摘要保持一致。

## 复现

从固定源码构建并执行候选门禁。打包产物记录在候选控制台输出及 `core-result.json`。复跑时输入保留的原始归档字节及上述 SHA-256。

```powershell
npm run check
npm run build
node scripts/validate-candidate.mjs --core-only
$env:KU03_ENTRY = $env:KU04_ENTRY = $env:KU05_ENTRY = $env:KU06_ENTRY = $installedCli
node --test --test-concurrency=3 tests/ku-03.test.ts tests/ku-04.test.ts tests/ku-05.test.ts tests/ku-06.test.ts
git diff --check
```

独立试跑脚本的 `prepare` 仅安装和准备隔离项目，`inspect` 从本地事件和回执读取统计。仅在预算、模型、业务材料和名额重新确认后，才可按批准执行 `run`。已有名额和中断记录沿用，同一次失败不自动重启。

```powershell
$sha = '54e96019289527fc44e915d80edbf0499f59ce40f29f87d139126b57c13adc3f'
node scripts/validate-ku-10-claude-pair.mjs $sampleRoot $archive $sha $previousSummary $claudeExe prepare
node scripts/validate-ku-10-claude-pair.mjs $sampleRoot $archive $sha $previousSummary $claudeExe inspect
```

`$previousSummary` 指向上轮主查的脱敏用量收据，`inspect` 使用已经执行过试跑的目录。完整 288 试次、实际仓储及 #120 仍待集中模式验收。

## KU-04 流式回执兼容补丁

以 `b3f912f59e303e8ef5ca5c80db541038b7c194ed` 为基线。脱敏替身按已完成主查的顺序发出完整型号启动、基础型号消息、同一会话最终完整型号和用量。旧候选在消息处返回 `model_mismatch`，补丁接受该顺序。只有获准型号为 `deepseek-flash[1m]` 且启动回执完全一致时，才暂收消息层的 `deepseek-flash`。消息及最终回执必须匹配启动时的会话。读工具回执若省略会话字段，仍须关联本进程该会话发起的读取。提交前仍需要成功的最终回执、唯一完整获准型号和完整的 token 计数。

缺最终回执时保留暂停断点。消息用量按消息编号去重并写入断点，项目仍有授权时可从 `maintenance verification status` 读回。若同次最终回执的型号或状态无法确认，保留其可读用量并标为未确认。消息用量与最终用量属于同一次尝试的两个阶段，不能相加或作为服务商计费上界。替身已覆盖基础启动型号、其他消息型号、跨会话、最终型号缺失证据或不符、混合型号和用量缺失。[Claude Agent SDK 流式事件契约](https://code.claude.com/docs/en/agent-sdk/typescript#sdkassistantmessage)

冻结试跑仍限制子查证最多四轮和配置的输出上限。替身模拟轮次上限导致非成功最终回执时，保留观察到的用量并停止候选提交。真实子会话的记录只证明旧适配器在消息层提前停止，无法判断原限制下能否获得成功的最终回执。此次实际模型回合为 0。下一次真实试跑由协调者在核对上次用量上界后安排。

源码相关回归 57 项、构建产物 KU-04 专项 27 项通过，均无失败或跳过。使用 `node --test --test-name-pattern 'Claude Code 暂收' tests/ku-04.test.ts` 复现流式场景。设置 `$env:KU04_ENTRY = 'dist/index.js'` 后运行 `node --test tests/ku-04.test.ts` 验证构建产物。类型检查、构建和差异检查均通过。

集成提交重建后的安装回归、隔离准备与上次用量核对见 [Windows 最终回执与余额复核](KU-10-Windows最终回执与余额复核.md)。
