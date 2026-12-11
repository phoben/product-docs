# Codex 原生事件接入与验收

本机版本为 codex-cli 0.175.0。已核对[官方 Hooks 文档](https://learn.chatgpt.com/docs/hooks)和对应版本的[命令执行实现](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/hooks/src/engine/command_runner.rs)。

## 已实现的安装计划

`planCodexHooks(project, options)` 生成 `.codex/hooks.json` 的候选内容和受管归属记录，注册 SessionStart、Stop 和 SessionEnd。重复合并时只替换上次明确拥有且未被用户修改的处理器，其他事件和处理器保持不变。

计划不会修改 Codex 信任状态。与项目本身的信任不同，新的 Hook 定义还需要由用户在原生 `/hooks` 界面审核。官方版本的[发现实现](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/hooks/src/engine/discovery.rs)仅将受管或已信任的定义加入执行列表，缺少对应可信哈希时列为 Untrusted。

本版本默认 Windows 命令通过 cmd.exe /C 执行，除非用户另行配置 Hook shell。为正确传递带空格、单引号和特殊字符的路径，生成的 commandWindows 通过 PowerShell EncodedCommand 调用 Node。POSIX command 使用独立参数引用。SessionEnd 超时设为三秒，其他两个轻量事件为五秒。

## 输入、输出和检查点

`executeCodexHook(project, input)` 接收原生 stdin JSON。只接受安装项目及其子目录的 SessionStart、Stop 和 SessionEnd，忽略聊天正文与 transcript_path，不读取聊天文件。

回调从资料目录的 `provenance/hooks/checkpoint.json` 读取已经计算的 pending_runs、fingerprint、scope、suggestion 和 origin，交给已有生命周期处理器去重和恢复。它不扫描代码，不调用模型、浏览器或渲染器。

SessionStart 返回简短待办上下文，Stop 只返回已有业务建议，均保持继续执行。SessionEnd 仅保存轻量状态，stdout 为空。每次收到原生事件后，在 `provenance/hooks/native-events.jsonl` 写入事件类型、会话编号、时间和处理状态，不记录聊天文本。

`scripts/hook-entry.mjs` 是用于直接核验的轻量入口。正式 CLI 的 `pdocs hook --root <项目目录>` 使用相同处理接口。

## 本次验证结果

以下三项测试已通过。

- 保留已有用户事件，受管计划重复合并不产生重复处理器，受管内容被修改后拒绝覆盖。
- 原生输入映射、检查点读取、重复提醒去重、正确 stdout 协议和聊天内容保护。
- 在 Windows 实际启动 PowerShell，确认带空格和引号的路径作为原始参数传入 Node，stdin JSON 完整转发。

```powershell
node --test tests/hooks.test.ts
```

在 `.product-docs/hook-check` 建立独立目标并运行了真实 Codex 会话。命令没有使用 trust、bypass-hook-trust 或修改用户信任配置。

```powershell
codex exec -C .product-docs/hook-check --skip-git-repo-check --sandbox read-only --ephemeral --json '只回复 HOOK_SMOKE_OK。不要调用工具，不要修改文件。'
```

两次会话均返回 HOOK_SMOKE_OK，未执行模型工具调用。第二次会话编号为 `01a26472-b5e3-7491-94ba-debb1f29477d`。该目录没有产生 native-events 收据，因此 **SessionStart、Stop、SessionEnd 的原生触发验收尚未通过**。

本机 Hooks 功能已开启，仓库根已受信任，但新注册的项目 Hook 没有经过原生定义审核。此结果与官方的未信任定义跳过机制一致。CLI 日志没有针对这三个定义给出单独的跳过原因，因此不把“信任”写成此次未触发的唯一已证实原因。当前只确认配置生成和独立执行协议通过，原生执行仍需用户审核后复验。

## 后续原生核验入口

用户已选择本轮保留显式检查，稍后审核原生 Hook。当前停止新会话触发尝试，INT-03 原生触发验收继续保持未通过。

稍后用户在该目录启动 Codex，运行 `/hooks`，查看并审核三个 Product Docs 处理器。确认路径和动作后信任具体定义，再重复上面的会话，核对 native-events 是否包含三种事件及检查点是否保留。若仍没有收据，保留原日志继续定位，不能直接声明已接入成功。

本次 stdout 和 stderr 分别保存在 `.product-docs/hook-check/exec-output.jsonl` 与 `exec-stderr.log`。检查点中的业务提醒为明确标注的生命周期测试数据，不代表实际业务变更。

## 显式安装、移除与恢复

项目初始化不自动注册原生 Hook。`installCodexHooks(project, options)` 提供独立的显式注册入口，参数指定 CLI 入口及可选 Node 可执行文件。注册结果始终返回 requires_trust，不能作为原生审核已经完成的依据。

`uninstallCodexHooks(project)` 只移除安装清单拥有且未被用户修改的处理器，保留其他事件和已有信任记录。配置和本机归属清单的路径逐级拒绝符号链接，写入前比较原稿，临时文件原子替换。原稿与目标稿持久记录在 `.product-docs/codex-hooks-journal.json`，成功事务另存历史记录。

异常退出后显式调用 `recoverCodexHooks(project)`，确认原进程已退出才释放写锁。恢复先核对所有目标，若用户已修改处理器或完成新的原生信任审核，保留现场并报告冲突。恢复器不会伪造或覆盖新的可信哈希。

本轮额外验证了含空格目录、已有 Hook 共存、重复注册、用户接管、原生信任记录保留、中断恢复及符号链接拒绝。以下测试只操作独立临时目录，不启动 Codex 会话，也不操作用户的信任配置。

```powershell
node --test tests/hooks.test.ts tests/hook-install.test.ts
```
