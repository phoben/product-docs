# KR-22 ERPNext 隔离实测

在独占的 ERPNext 15.129.0 测试站点实跑了 8 项固定上游测试，全部通过。实测覆盖采购订单混合收货累计、开票金额开关、库存过账开关、取消与退货、暂估，以及已提交关联发票时的保存点回滚。[#102](https://github.com/phoben/product-docs/issues/102)

## 固定版本和基线

| 项目 | 核验结果 |
| --- | --- |
| 源码与镜像 | ERPNext 提交 `835041c951e2b8e33c6c8c7362a16b704d6232ec`。官方公开镜像的 Linux amd64 清单是 `sha256:e80c457ad2da1a0d5fe6192db0912a85574751863530a42eedfd768faa9aa204`。用 Crane 0.20.6 导出，未连接 Docker 守护进程。镜像内 `erpnext/` 树的 4,769 个受管文件按 Git blob 摘要逐项匹配，缺失和不同均为 0。 |
| 应用运行时 | Linux 根文件系统内实际载入 ERPNext 15.129.0、Frappe 15.130.1。Frappe 按镜像摘要及应用加载版本固定，采用镜像自带版本，无需替换为此前准备的 15.111.0 候选。 |
| 数据库与缓存 | Ubuntu 包解到任务目录，MariaDB 10.11.14，Redis 7.0.15。测试进程进入独占的用户、挂载和网络命名空间，仅启用私有环回。数据库监听 `127.0.0.1:13361`，Redis 监听 `127.0.0.1:16381`。数据库 PID 文件、Redis 自报 PID 和监听者均与本轮启动记录一致。 |
| 合成站点 | `kr22.test` 安装到全新的 `kr22_acceptance` 数据库。应用连接后读回专库名、端口、监听地址和本轮数据目录。启动前 Redis 0 键，模块测试前采购订单和库存分录均为 0。 |

首次载入用户态二进制发现缺 `libnuma.so.1`、`libatomic.so.1`，随后客户端缺 `libncurses.so.6`。从 Ubuntu 发布源补齐后，仅解包到本轮目录，二进制及运行版本读回通过。首次三条模块命令均在装载旧物料申请夹具时退出，缺少其引用的 `_Test Fiscal Year 2013`，因此该轮进入指定业务测试的用例数为 0。补建这一项合成财年，继续使用同一个专用数据库重试。复跑前采购订单和库存分录仍均为 0。测试代码、业务实现和断言均来自原镜像，无改动。

## 上游测试通过后的断言

| 模块 | 用例 | 通过的断言 |
| --- | --- | --- |
| 采购订单 | `test_update_qty` | 收货 2 件，随后不更新库存的发票使累计仍为 2。勾选更新库存的发票增加 3，后续收货再增加 1，累计依次为 5、6。 |
| 采购订单 | `test_return_against_purchase_order` | 收货单 6 件、发票入库 3 件，累计 9；两类单据分别退 3 件和 1 件后，累计为 5。 |
| 采购订单 | `test_po_billed_amount_against_return_entry` | 全额开票后，开启更新订单开票金额的半量退货使比例降至 50%。取消该退货，再提交关闭该开关的半量退货，比例保持 100%。 |
| 采购发票 | `test_update_stock_and_purchase_return` | 发票入库 5 件、退货 2 件，取消退货后恢复到退货前库存，再取消原发票后恢复到交易前库存。 |
| 采购发票 | `test_stock_return_after_a_debit_note_without_update_stock_takes_back_its_own_qty` | 按上游顺序先提交关闭库存更新的借项单，再提交实物退货。后者有效库存分录的实际数量为 −5。 |
| 采购收货 | `test_receipt_progress_after_return_in_stock_uom` | 收货 1 箱，每箱 12 件，按库存单位退回 6 件后，订单行累计实收及已退量各为 0.5 箱。 |
| 采购收货 | `test_cancel_blocked_by_submitted_invoice_rolls_back` | 关联发票已提交时，取消收货抛出 `LinkExistsError` 且异常包含发票编号。测试显式执行保存点回滚，重新读到收货单仍为已提交，业务状态、库存分录条数和总账分录条数均与取消前一致。 |
| 采购收货 | `test_order_invoice_after_a_cancelled_one_reverses_only_the_open_provision` | 固定费率和单据顺序下，取消首张订单发票后补开，暂估余额归零，再冲回补开发票后为 −600。 |

重试结果为采购订单 3/3，采购发票 2/2，采购收货 3/3，无断言失败或跳过。随后从同一镜像重新解包，用仓库中的复跑脚本新建第二个独占站点，在跑测试前补齐同一历史财年，8 项再次全部通过。三组测试分别用时 2.694 秒、2.003 秒、4.232 秒。回滚用例核对的是测试显式回滚后的数据库状态。真实 HTTP 请求是否触发同等回滚、两类分录的逐行内容，以及生产部署和业务角色仍属独立验证范围。

## 清理与复跑

初次试跑、重试和第二站点均关闭自建的 MariaDB、Redis 进程，并在独占命名空间读回两个监听均已释放。第二站点关闭前，采购订单、采购发票、采购收货单和总账分录均为 0，库存分录为 2 条。这两条记录随停用的专用合成库留存。原始日志和合成数据留在本机专用目录。未启用共享 Docker、未修改 WSL 或系统软件、未使用已有业务库及私有账号。本轮没有新增模型会话或外部计费。

| 本机证据文件 | 第二站点 SHA-256 |
| --- | --- |
| `run.log` | `101cedafe038f58765b4fad9607fd7b7b25dc2fd076f8b71a3ebbcffd3add613` |
| `purchase-order.log` | `5e8cdc55421aab8cc27dc06bd559b1c396fc2cee602ddb79fdd16c77af51cf46` |
| `purchase-invoice.log` | `41665565c7e98b5dcab2cdb750b717b8d0b36cfe7ae0baada27d6f46d23101f2` |
| `purchase-receipt.log` | `e624498e2142839dc572bc186b2bc504875a2759430f49973b0f6048c929d726` |

从公开仓库固定对象及上述镜像准备新的任务目录。将镜像根文件系统放在 `image/rootfs`，将 MariaDB、Redis 及补齐依赖通过 `dpkg-deb -x` 解到 `packages`。在 Ubuntu 中运行下面的脚本，参数分别指向新任务目录和固定的公开源码检出。脚本校验六个模块文件、开独占网络、新建站点、补测试财年、调用官方测试入口及释放进程。

```bash
bash experiments/kr-22/check-erpnext-isolated.sh "$run_dir" "$public_erpnext"
```

上一轮仓储原生的 12 次预算和结果见[剩余验收记录](KR-22-剩余验收.md)。本页仅追加 ERPNext 应用测试的证据。
