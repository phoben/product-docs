# OW-01 旧版基线与独立验收

对应 [#32](https://github.com/phoben/product-docs/issues/32) 和重构方案 K01。样例版本为 `ow-01-v1`，旧版仓库提交为 `64c494e30238b95a2bca0220a2f51464ac4c8279`。

## 复现旧版项目

在仓库根目录使用 Node.js 24 和 Git。仓库须包含上述旧提交，浅克隆可用 `git fetch --unshallow` 补齐历史。CI 的检出步骤已启用完整历史。

```powershell
$project = Join-Path $env:TEMP ("OW-01 旧版 " + [guid]::NewGuid())
node fixtures/ow-01/run.mjs prepare "$project"
```

| 位置 | 内容 |
| --- | --- |
| `sources/网页 样例` | 独立 Git 仓，复现提交为 `a714e22a3e642a0f5b7cf699c0a7ead56458aaa4` |
| `sources/命令行 样例` | Python 普通目录，原件取自旧提交 |
| `sources/仓储 脱敏样例` | 根据公开规格重建的脱敏项目副本，人物、仓库、订单及回执采用虚构数据 |
| `product-docs.config.json` | 三个来源的扫描配置，根目录和各来源路径含中文及空格 |
| `legacy/minimal`、`legacy/generated-web`、`legacy/generated-cli` | 固定的旧版最小资料与两种生成资料，保留源版本和生成基线 |
| `legacy/manual-web` | 在旧版网页手册的提交步骤追加「提交前请核对申请内容。」供合并复验 |
| `legacy/outputs` | 归档 PDF、PPTX、WebM 和字幕。旧版样例还保留截图和示意图 |
| `baseline.json` | 各来源的版本、角色、异常和素材 SHA-256 |

一条网页历史发布记录的浏览器路径改为 `chrome.exe`，并保留原浏览器版本。素材取自原归档，复制时核对哈希。目标目录已存在时命令会退出并保留现场。重新复现请使用新目录。

## 出题与对照

验收方持有 [questions.json](questions.json)。文件固定了四道题的条件、可接受答案、必需引用与禁止推断。CQ-01 检查超收冲突，CQ-02 检查累计数量，CQ-03 检查跨仓授权，CQ-04 检查变更影响。出题时把临时题目目录交给答题方，目录内只有题目和随题依据。下例为移除累计口径的隐藏变体。

```powershell
$question = Join-Path $project '累计 隐题'
node fixtures/ow-01/run.mjs question CQ-02/without-basis "$question"
```

[八组检查输入](validation-inputs.json) 与 [独立判定清单](validation-expected.json) 供后续正式校验入口复跑。V01、V07 是正例。V02 至 V06 分别覆盖缺基数、悬空依据、冲突、缺类型及证据过期。V08 把应检规则整条移除。每例单独导出，便于核对诊断所指的目标。

```powershell
$sample = Join-Path $project '按仓 对照'
node fixtures/ow-01/run.mjs sample V07 "$sample"
$inputFile = Join-Path $sample 'input.json'
node fixtures/ow-01/run.mjs compare V07 "$inputFile"

$original = [IO.File]::ReadAllText($inputFile)
$observed = $original | ConvertFrom-Json
$observed.targets = @($observed.targets | Where-Object { $_.key -ne 'warehouse-A-overage' })
[IO.File]::WriteAllText($inputFile, ($observed | ConvertTo-Json -Depth 12))
node fixtures/ow-01/run.mjs compare V07 "$inputFile"

[IO.File]::WriteAllText($inputFile, $original)
node fixtures/ow-01/run.mjs compare V07 "$inputFile"
```

`compare` 读取观察文件的 `targets[].key`，以固定的 `required_targets` 为应检分母，只核对目标是否齐备。正常退出码为 0，发现缺项时为 2，参数或输入错误时为 1。要核对规则为什么失败，请按独立判定清单检查正式语义诊断。

## 验收记录

本机使用 Windows、Node.js 24.19.0、Git 2.56.1，按上面的版本和步骤复验。

| 验收项 | 预期 | 自动检查实录 |
| --- | --- | --- |
| 旧版项目 | 三个来源可在含中文和空格的路径下重现。人工说明和历史成品可作为后续对照 | 复现 Git 提交一致，普通目录与多来源配置存在，旧网页素材哈希一致，重复导出拒绝并保留人工改稿 |
| 能力问题 | 四题及七个隐藏变体可单独出题，随题依据齐全 | 11 份共用同一出题入口，预期引用均有原件，缺累计依据的变体只带上限摘录 |
| 检查样例 | 八组可独立导出，缺项不能缩小分母 | V07 从 2/2 变为 1/2，`MISSING_TARGET` 点名 `warehouse-A-overage`。写回原样后恢复 2/2。V08 为 0/1，点名同一业务键 |

自动验收入口为 `node --test tests/ow-01.test.ts`。正式查询、语义校验、宿主实际调用仍待接入后复跑。真实客户项目副本与生产角色操作待获授权和证据后核验，仓储样例回执属于模拟数据。

红绿记录见同一验收入口。首次因复现命令缺失失败，补齐后通过；随后隐题导出和缺项恢复分别因入口缺失失败，补齐后通过。最终专项通过 5 项。类型检查与构建通过，完整回归 222 项中 218 通过、4 项按开关跳过。环境生命周期的跳过项已单独开启并通过，剩余为历史环境两项和显式 Remotion 渲染一项。候选检查在深路径下遇到 uv 无法定位虚拟环境 Python，移到短路径的临时副本后通过干净安装、两轮维护和四类成品检查。
