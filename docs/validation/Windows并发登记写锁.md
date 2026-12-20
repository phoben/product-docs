# Windows 并发登记写锁

对应固定头 `72d0769639b33f29d514d57f062591d8ddbc3c0c`。Windows push 作业在 `npm test` 首败于「工作区禁止硬链接时，Windows 可安全并发登记，其他系统保留原件并停止」。公开 CLI 回执为 `PDOCS_COMMAND_FAILED`，消息是 `EBADF: bad file descriptor, realpath`，路径落在登记事件文件的 `.write-lock` 目录。同提交 Ubuntu 作业通过。失败日志没有给出托管现场的精确交错。

## 复现边界

本机公开 CLI 连续执行该并发用例，以及锁目录周转探针，都没有再次打出原生 `realpath EBADF`。随后复用现有写锁注入夹具：在目标锁路径的第一次 `realpath` 返回 `code=EBADF`、`syscall=realpath`。修复前，写锁方法把该错误原样抛出，阶段与托管回执一致。该证据只能证明锁方法会因一次目标锁路径上的 `realpath EBADF` 停止，不能证明托管作业上那一次的精确交错，也不能代替远端 Windows 作业复跑。

## 修复范围

处理限定在写锁方法。Windows 上仅当错误码为 `EBADF`、系统调用为 `realpath`、失败路径属于当前目标锁时，才在有限轮询中重试。每次重试仍执行完整的 `canonicalProjectPath` 检查。未知归属、持续失败、路径越界、非 Windows、无关路径错误，以及目标锁上的非 `realpath` `EBADF` 仍停止。没有全局忽略 `EBADF`，也没有放宽原有断言。

## 本机结果

类型检查和构建通过。写锁专项 9 项中 8 项通过、1 项非 Windows 跳过、零失败。源码 OW-23 8 项通过；构建后以同一入口复跑 OW-23 8 项通过。并发禁硬链接用例源码连跑通过。写一次、路径专项和维护授权相关回归通过。原作品字节保持，并发登记不产生重复收据。

远端未推送，也未重跑。本修复提交后的 Windows 作业仍待验。

## 合并 #138 后的候选验包 unlink 归属文件

对应固定头 `273a8f2ce2ab5282f57d796aba8e245506d861ee`，主线运行 `50645916973`。Ubuntu 作业通过。Windows 作业 `156276355553` 的 `npm test` 与 RG-07 九项已通过，候选验包在 OW-23「工作区禁止硬链接时，Windows 可安全并发登记，其他系统保留原件并停止」首败。公开 CLI 在 `artifact decide` 返回 `PDOCS_COMMAND_FAILED`，消息是 `EPERM: operation not permitted, unlink`，路径落在登记事件文件 `000000000002.json.write-lock` 的归属文件。失败日志本身没有给出包摘要。GitHub 制品 `candidate-windows-latest` 的 ZIP 摘要是 `9da69a088b4e5ec9b4f3842cd90b784c31f5c81ba78dbd97b491cb1ac39e171c`。下载并解出的 `product-docs-workspace-0.0.0.tgz` SHA-256 是 `ad0df90bd9820ec606b4ae281b558a59649a4914d7f2168e6615c22275d409cf`。这两个摘要对应不同对象，不能互换。托管日志没有给出那一次的精确进程交错。

### 复现边界

本机安装该失败候选后，同一并发用例再次打出同形 `unlink` 归属文件 `EPERM`。当前源码构建出的编译入口也在并发 `plan` 阶段复现同一错误。失败当时事件文件可以已经落盘，原作品字节保持。随后同入口连跑也可能通过，说明这是 Windows 上的间歇交错，不是每次必现。

修复前，现有写锁夹具把目标锁归属文件的第一次 `unlink` 改成 `code=EPERM`、`syscall=unlink`。写锁方法在 `removeOwner` 把该错误原样抛出，阶段与托管回执一致。该注入只能证明一次瞬时归属文件 `unlink EPERM` 会让释放失败，不能代替托管作业上那一次的精确交错，也不能代替远端 Windows 作业复跑。

本机另一次并发复跑还观察到归属文件路径上的 `realpath EPERM`。释放归属时的路径确认与 `unlink` 走同一 `removeOwner` 出口，因此一并纳入同一处短重试。这同样不是原 CI 日志里的那一次调用。

### 修复范围

处理仍限定在写锁方法的归属释放。Windows 上仅对当前锁归属文件的 `unlink` 及其路径确认，遇到 `EPERM`/`EBUSY`/`EACCES` 时有限重试，最多 8 次、间隔 25 毫秒。文件已不存在视为释放完成。持续失败仍停止，归属文件保留。未知归属、存活进程持锁、路径越界和非 Windows 的同类错误仍立即停止。没有全局忽略 `EPERM`，也没有放宽锁归属或覆盖语义。

### 本机结果

类型检查和构建通过。写锁专项 12 项中 10 项通过、2 项非 Windows 跳过、零失败。源码 OW-23 8 项通过；构建后编译入口 OW-23 8 项通过。修复后安装包入口 OW-23 8 项通过。并发禁硬链接用例在源码、编译入口和安装入口各连跑 40 次均通过。写一次和路径专项通过。原作品字节保持，并发登记不产生重复收据。持续 `unlink EPERM` 负例停止后，锁目录仍保留原归属文件。本机完整 `validate-candidate --core-only` 没有形成通过收据：一次在任务提交阶段因 Git 路由环境覆盖停止，随后一次被中断且没有 `core-result.json`。原失败阶段改由失败候选与修复后安装入口的 OW-23 并发用例复验。

远端未推送，也未重跑。本修复提交后的 Windows 候选验包仍待验。
