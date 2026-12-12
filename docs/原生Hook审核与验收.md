# 原生 Hook 审核与验收

新版命令只管理当前目录：先在自己的项目运行 `pdocs init`，多选平台并选择是否配置 Hook；已有项目用 `pdocs upgrade` 更新所有已登记平台和已启用 Hook。新回调定义不携带项目路径参数，定义变化后需按宿主机制审核。下面保留 2026-12-12 的独立项目原生验收步骤与历史位置，不表示新版定义已自动受信任。不要对用户信任记录做直接修改。

本轮先在独立项目 `.product-docs/native-hook-acceptance/project` 验证，再按开发蓝图签收剩余任务。项目里有一项真实的未完成资料任务，回调读取已保存检查点，记录启动、收尾、退出和待办恢复，不运行业务操作或媒体制作。

## 先审核 Codex

在本机 PowerShell 进入验收目录并启动原生 CLI：

```powershell
Set-Location 'D:\Develop\wiki-docs\.product-docs\native-hook-acceptance\project'
codex
```

如出现工作区信任提示，核对目录。输入 `/hooks`，找到此项目 `.codex/hooks.json` 的 SessionStart、Stop、SessionEnd，查看本地回调并完成审核。只审核本工具对应条目，不改其他插件。Codex 按具体定义记录信任，定义变化后需重新审核，参见[官方 Hook 说明](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks)。

审核后先告知协调会话。随后按提示正常退出，再启动，发送两轮短消息。协调会话读取真实收据核对启动、收尾去重、正常退出及重启恢复；不会用手工构造的事件当作原生触发。

## 再审核 Claude Code

每次启动前显式指定验收目录，避免从工程根或验收目录的外层启动：

```powershell
Set-Location -LiteralPath 'D:\Develop\wiki-docs\.product-docs\native-hook-acceptance\project'; claude
```

先阅读该项目 `.claude/settings.json` 的三个本地回调；若原生界面显示工作区信任提示，由用户确认此目录。`/hooks` 用于查看配置及来源，是只读浏览界面，并非 Codex 式的逐条信任开关，参见[Claude Hook 参考](https://code.claude.com/docs/en/hooks#the-hooks-menu)。如果菜单显示 0 条，先核对启动位置与配置来源，不要把子项目配置复制到上层来掩盖路径问题。

协调者不会用 `claude -p` 自动信任目录的行为替代用户审核。用户完成原生检查后，再进行两轮短消息、正常退出和重启恢复；检查时保持同一项目、来源版本和去重指纹。

## 判定与后续

- 每个宿主至少有一次真实 SessionStart、Stop、SessionEnd，并能关联到其真实会话。
- 同一变化连续收尾只形成一条建议，新会话找得到原有待办，不把它当成新任务重新创建。
- 模型或客户端报错、事件没有触发、命令超时均如实记录；配置存在不等于验收通过。
- 强制终止可能没有 SessionEnd，已有流程检查点应能在下次启动恢复，按宿主支持情况另测。

收据位于验收项目的 `docs/product/provenance/hooks/native-events.jsonl`，状态在同级 `events/state.json`。配置、真实待办和审批阶段在验收项目 `acceptance.json` 及其外层记录中保存，本机目录不进入发行包。

两宿主验收齐备后，再依次复核 INT-03、INT-06、REL-01、REL-02、REL-03；有实测缺口时先修复，不因前置解除就批量关闭任务。
