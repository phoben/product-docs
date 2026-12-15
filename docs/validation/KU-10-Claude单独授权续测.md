# KU-10 Claude 单独授权续测

[#119](https://github.com/phoben/product-docs/issues/119) 的本次续测在 Claude 子宿主认证阶段停止。CLI 返回 `authentication_failed`，API 用时和可见 token 计数均为 0。已占用本次的一个子会话名额。没有查证候选，主会话未启动。

## 单独授权与固定材料

执行基线为 `34086812b955c91fb1fc312988b36d9153ffdbd2`，已安装产品固定到 `202d1af51ad9febefce3f4d69a303438714e668b` 的 Windows 归档，SHA-256 为 `f7311d506a5d4701d150c0170c67e6b3733d1442b805c92732e19bdd7a61c4b7`。复用 [上轮就绪的脱敏样例](KU-10-Windows最终回执与余额复核.md)，试次只读两版普通 A 仓收货约定。

本次授权单独记在隔离根 `E:/ku10-pair-202d/one-time-authorization.json`，SHA-256 为 `06989627063eed19adcf88ebaed5a5c7cfc15b623a1c2726a77402f319f05899`。它绑定当前归档、隔离夹具和历史预算审计，范围为已有 Claude CLI 账户配置、完整型号 `deepseek-flash[1m]`、最多一个子会话和一个主会话，以及独立的 180,000 tokens 上限。启动前为子会话预留 120,000，为主会话预留 60,000。子会话最多 4 轮，主会话最多 1 轮，配置输出上限 2,048 tokens。服务商端无本批硬限。

原来的预算审计字节保持一致，历史已知用量至少 2,900 tokens，中断子会话最终用量和历史余额依旧未知。原运行入口仍会提前拒绝。单独授权入口只承认这次单独额度，以独占的启动记录占用名额。

## 实测回执

| 项目 | 子会话 | 主会话 |
| --- | --- | --- |
| 启动和模型 | Claude Code `2.1.346` 启动回执确认 `deepseek-flash[1m]`、`dontAsk`、仅 `Read` 和 0 MCP。随后收到 `<synthetic>` 认证错误消息，最终事件标记 `is_error: true`，没有可归因的服务商模型 | 未启动 |
| 耗时 | 本机 0.816 秒，CLI 报 API 用时 0 毫秒 | 无观测 |
| 可见用量 | 未缓存输入 0、缓存命中 0、缓存写入 0、输出 0，CLI 估算费用为 0。以上均为失败回执的计数 | 无观测 |
| 候选和用户可见结果 | 适配器暂停并返回 `model_mismatch`，底层错误为 `authentication_failed`。正式候选为 0，本地维护单位用掉 1 | 没有主答复，显式收尾读回的摘要为空，展示未确认 |

本次沿用宿主默认登录路径，在没有环境路由覆盖的进程里启动受限、禁用自定义扩展的 CLI。试跑脚本没有从账户设置取出或复制凭据，也没有修改信任设置。该路径实测未通过认证，按本次授权在失败处停止，未重启子宿主。

隔离项目授权保持读、派工、认领和提交。发布数为 0，直接调用发布停在「当前工作树没有领域调查计划」。底层缺少发布权限时的行为由 [同一安装包上的合成回归](KU-10-Windows最终回执与余额复核.md) 验证。本轮没有进入实际独立审核或发布。

## 脱敏证据与复现

只读证据汇总在 `build/ku10-202d-frozen/one-time-result.json`，SHA-256 为 `6037b7654be2b35e48a29e4e55b69358742961699e9a6036c493c2a7e6c736c5`。子事件 SHA-256 为 `2398bc7898d6dc52c9efb311100a57bbe4f762eac34b75ff7a0c8bfe6b029694`，暂停回执 SHA-256 为 `8ed272d4ae217b782326431af1980559d8fe23cdb5737dc8ef2df3282f23f03b`。原始事件留在隔离目录。

```powershell
$sha = 'f7311d506a5d4701d150c0170c67e6b3733d1442b805c92732e19bdd7a61c4b7'
node scripts/validate-ku-10-claude-pair.mjs $sampleRoot $archive $sha $previousMainSummary $claudeExe inspect
node --check scripts/validate-ku-10-claude-pair.mjs
node --test tests/ku-10.test.ts
npm run check
npm run build
git diff --check
```

实际启动模式为 `run-once`。已用目录再次调用会在宿主启动前因名额已占用而停止，原 `run` 模式仍受历史余额审计约束。两条门禁均使用不存在的宿主路径做零回合复验并正确拦截。

Claude 现有账户在原生隔离路径下的认证、真实主子对照、其他宿主、完整矩阵和 #120 仍待验。本次只取得一份失败回执和启动用量观察，成本对比无数据。
