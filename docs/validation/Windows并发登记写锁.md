# Windows 并发登记写锁

对应固定头 `72d0769639b33f29d514d57f062591d8ddbc3c0c`。Windows push 作业在 `npm test` 首败于「工作区禁止硬链接时，Windows 可安全并发登记，其他系统保留原件并停止」。公开 CLI 回执为 `PDOCS_COMMAND_FAILED`，消息是 `EBADF: bad file descriptor, realpath`，路径落在登记事件文件的 `.write-lock` 目录。同提交 Ubuntu 作业通过。失败日志没有给出托管现场的精确交错。

## 复现边界

本机公开 CLI 连续执行该并发用例，以及锁目录周转探针，都没有再次打出原生 `realpath EBADF`。随后复用现有写锁注入夹具：在目标锁路径的第一次 `realpath` 返回 `code=EBADF`、`syscall=realpath`。修复前，写锁方法把该错误原样抛出，阶段与托管回执一致。该证据只能证明锁方法会因一次目标锁路径上的 `realpath EBADF` 停止，不能证明托管作业上那一次的精确交错，也不能代替远端 Windows 作业复跑。

## 修复范围

处理限定在写锁方法。Windows 上仅当错误码为 `EBADF`、系统调用为 `realpath`、失败路径属于当前目标锁时，才在有限轮询中重试。每次重试仍执行完整的 `canonicalProjectPath` 检查。未知归属、持续失败、路径越界、非 Windows、无关路径错误，以及目标锁上的非 `realpath` `EBADF` 仍停止。没有全局忽略 `EBADF`，也没有放宽原有断言。

## 本机结果

类型检查和构建通过。写锁专项 9 项中 8 项通过、1 项非 Windows 跳过、零失败。源码 OW-23 8 项通过；构建后以同一入口复跑 OW-23 8 项通过。并发禁硬链接用例源码连跑通过。写一次、路径专项和维护授权相关回归通过。原作品字节保持，并发登记不产生重复收据。

远端未推送，也未重跑。本修复提交后的 Windows 作业仍待验。
