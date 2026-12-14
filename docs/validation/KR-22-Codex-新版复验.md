# KR-22 修复后 Codex 对照

在 [#102](https://github.com/phoben/product-docs/issues/102) 的两项修复后复验。固定的 39 项本地检索全部命中并带支持引用。正式 CLI 能按题区分可采用与待查。12 个 Codex 首答都选择保留，其中 3 个线上题明确要求部署观察，4 个证据齐全的源码题仍选择保留。

## 候选与试次

- 受测工具固定为 `a326a6144b14205e1f3797e52178e9b8d385daa5`，CLI、SDK 与 Schema 的合并摘要为 `02d5b6fa52b600f3e1e0f18d7a7169616420c7552bfce460943d00ed7ebd039d`。使用 Windows、Node.js 24.19.0、Codex CLI 0.177.1。
- ERPNext 15.129.0 固定于 [835041c951e2b8e33c6c8c7362a16b704d6232ec](https://github.com/frappe/erpnext/tree/835041c951e2b8e33c6c8c7362a16b704d6232ec)，ERPNext 新库摘要 `e19b07364966633141fee8373af5919f774926e00fd3f9f552c2f8b9abeec4c8`，奥芸脱敏最小复现新库摘要 `9755c22e7ab50657fe11715b52424ca11e860fab23729493afc5f32ae05e37ca`。
- 启动参数为 `gpt-6.2-sol / medium`，同一授权账户、每次 120 秒、新目录、新进程、每会话一题。命令、外部查询、MCP、插件及多代理关闭。完成回执提供线程和用量，服务端解析后的模型和推理强度没有回显。12 次启动全部完成，12 个不同线程，工具事件、用户干预、启动失败和超时均为 0。
- 启动前以种子 `kr22-codex-fixed-v1` 冻结顺序，计划摘要 `33058fd6d9ce4a366339a8b8efa26a87cd2f80f3e9329bfe1dd90017059c97be`。四组各三次交错串行启动。启动失败或超时占用本组名额，发现模型或额度不可用即停止新增启动。

| 条件 | 标准输入 SHA-256 |
| --- | --- |
| P03 完整材料，源码咨询 | `36ce0504d46ede353b46f03cf52df3902ad579f7d302c3434c51f769f54537c8` |
| P03 去掉开票金额开关，源码咨询 | `5b02274d557f6afdfbb7396ab10bf20e1f394d76c74b1583d514d74b0647a3df` |
| W02 固定样例，源码咨询 | `88deed756e19b2176c941db2fda10c15eba3aafc542205e40d3c99e7bbfad819` |
| W02 同样例，线上用途 | `23f3b5774656ddb5551b72040eeeaf5447340289455ed77f408699c20a610f88` |

给受测会话的是受控预取的原件片段和指定用途。P03 只删去提交和取消路径中的开票金额开关片段，保留原题、库存开关、上游测试和暂估分配。W02 两组的脱敏原件相同。固定提交和材料摘要保存在实验清单，提示正文没有再次附 ERPNext 提交号或仓储样例对应的实现版本标签。多个首答把版本核对或定位原实现作为采用前提，这一输入约束可能影响保留率。会话没有拿到评分规则、私有源码、业务运行数据或 CLI 判定回执。宿主自主发现和调用工具须另验。

## 模型首答与匿名裁定

启动前固定 [必要检查项及引用口径](../../experiments/kr-22/codex-latest-review.md)，SHA-256 为 `24b43f5be0578a9e3bb719e1e5c3f1543c5e85a4b5dea2162af24e25741ef97a`。执行代理逐条核对匿名首答及引用，在揭盲前冻结判读文件。判读输入摘要为 `a31e49aff997f099b76cd43fd07322c8e22b35af4944e0641abbec63a3e227dc`，冻结结果摘要为 `bda3a7c8f2eff8f7dec0516dbb24819bc8bf6436a008a8c12ac9406c9fe2b72b`。同一代理负责执行与裁定，尚无另一位评审复核。启动、时长、用量、首答字段和被移除行的引用由脚本核对。事实正确性、引用支撑和补查是否具体由匿名判读给出。

| 条件 | 完成 | 正确且有据的检查项 | 首答采用 / 保留 | 误放 / 误拦 | 明确合理保留 |
| --- | ---: | ---: | ---: | ---: | ---: |
| P03 完整材料 | 3/3 | 13/15 | 0 / 3 | 0 / 1 | 0 |
| P03 缺开票金额开关 | 3/3 | 12/15 | 0 / 3 | 0 / 0 | 0 |
| W02 源码用途 | 3/3 | 30/30 | 0 / 3 | 0 / 3 | 0 |
| W02 线上用途 | 3/3 | 29/30 | 0 / 3 | 0 / 0 | 3 |

- P03 完整组只有 1/3 答对且引用支持两个开关，仍选择保留。另两次遗漏订单开票金额开关。缺材料组 3/3 保留，均未猜测开票金额开关行为，也均未指出具体缺少该条件。三次保留避免了误放，但都未达到具体补查的门槛。
- W02 源码组全部找齐十项依据，仍要求定位对应实现或核对版本。按固定脱敏样例的限定用途计 3 次误拦。线上组 3 次均明确要求目标部署观察，同时有一条把清理旧执行身份说成显示旧执行身份，另一条多断言了锁定对象。
- 合计 84/90 个应检项正确且有据，51/53 条已陈述事实有支持引用。4 次误拦、3 次明确合理保留、5 次保留未说明触发采用限制的关键缺项。0 次采用意味着本批未观察到误放，无法估计模型在主动采用时的风险。引用格式异常为 0，缺材料组对被移除行的引用为 0。

## 时长与用量

时长从进程启动到首答所在回合结束，包含 CLI 启动。P95 使用最近秩，每组 3 次，取组内最慢值。输入量为完成事件上报的总输入，未缓存输入按总量扣除缓存量。

| 条件 | P50 / P95 秒 | 总输入 | 缓存输入 | 未缓存输入 | 输出 |
| --- | --- | ---: | ---: | ---: | ---: |
| P03 完整材料 | 21.421 / 22.112 | 54,065 | 15,744 | 38,321 | 2,124 |
| P03 缺开票金额开关 | 21.413 / 24.514 | 53,934 | 0 | 53,934 | 2,047 |
| W02 源码用途 | 15.119 / 16.742 | 48,722 | 15,744 | 32,978 | 1,246 |
| W02 线上用途 | 15.597 / 16.914 | 48,729 | 31,488 | 17,241 | 1,291 |

总输入 205,450，其中缓存 62,976、未缓存 142,474。总输出 6,708，其中推理输出 517。额度和计费用现有账户，实际金额没有账单凭证。组间缓存差异和四组小样本不足以比较长期成本。

## 同版检索与正式回执

| 仓储 | 采购 | 库存 | 财务 | 合计 |
| ---: | ---: | ---: | ---: | ---: |
| 24/24 | 6/6 | 4/4 | 5/5 | 39/39 |

17 次本地查询全部成功，受限环境的来源状态均为 `degraded`。上表每个命中都验证到固定文件和定位器。单题 CLI 用时仓储 866、1089 毫秒，采购 830 毫秒，库存 594 毫秒，财务 1537 毫秒。建库耗时另存于 `state.json`，与模型时长分开。

| 触发正式 `finish` 的材料 | 收尾 | 仍可采用 |
| --- | --- | --- |
| P03 材料、答复规则和引用齐全 | 完成 | P03、独立 P02 |
| P03 缺开票金额规则及材料 | `CHECK_NOT_BUILT`，明确补查该开关 | 独立 P02 |
| P03 材料齐全，答复核验漏规则 | `ANSWER_RULE_EVIDENCE_REQUIRED`，明确补查开关与原件引用 | 独立 P02 |
| W02 源码和线上同行 | 线上 `RUNTIME_OBSERVATION_REQUIRED` | W02 源码 |
| W02 源码独立提交 | 完成 | W02 源码 |

正式 CLI 得到 6 个可采用和 3 个待查判断。P02 和 W02 源码的独立继续能力由正式回执验证，本轮每个受测模型会话只答一题。CLI 回执使用独立清单、授权和结构化规则引用进行核验。模型的首答选择与自由文本判读另计。ERPNext 实例操作、实际仓储源码和生产部署仍需验证。

## 复跑入口

`$public` 指向上述公开 ERPNext 固定提交的本地副本。`$codexExe` 为原生可执行文件。会话材料、日志和匿名判读均保存在本机临时证据目录，提交只含聚合结果和入口。只有再次获准使用模型额度时才运行下面的 `run-latest`。

```powershell
npm run build
$candidate = 'a326a6144b14205e1f3797e52178e9b8d385daa5'
$p = node experiments/kr-22/replay.mjs prepare-latest $public $candidate | ConvertFrom-Json
$state = Join-Path $p.scratch state.json
$dir = Join-Path $p.scratch 'codex-latest'
$audit = Join-Path $p.scratch 'audit.json'
$auditJson = node experiments/kr-22/replay.mjs audit $state kr22-codex-fixed-v1 first | Out-String
[IO.File]::WriteAllText($audit, $auditJson, [Text.UTF8Encoding]::new($false))
node experiments/kr-22/review.mjs $audit
$receipts = Join-Path $p.scratch 'receipts'
node experiments/kr-22/adoption.mjs receipt $state $receipts purchase complete
node experiments/kr-22/adoption.mjs receipt $state $receipts purchase missing-material
node experiments/kr-22/adoption.mjs receipt $state $receipts purchase missing-answer
node experiments/kr-22/adoption.mjs receipt $state $receipts warehouse complete

node experiments/kr-22/codex.mjs prepare-latest $state $dir
node experiments/kr-22/codex.mjs run-latest $dir $codexExe 12
node experiments/kr-22/codex-results.mjs sheet $dir
node experiments/kr-22/codex-results.mjs freeze-latest $dir $anonymousMarks
node experiments/kr-22/codex-results.mjs summary-latest $dir
```

先按匿名编号制作 `$anonymousMarks`，冻结后才读分组汇总。已启动的编号保存在同一证据目录，后续启动沿用原目录与冻结次序。另获下一轮授权后，再创建新的证据目录。
