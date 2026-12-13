# OW-42 普通 A 仓规则交换试验

模拟仓储培训平台可以用 JSON-LD 接收普通 A 仓的超收规则，并在读回后正确判定累计 105 件允许、106 件拦截。建议把 JSON-LD 和 SHACL Core 留作该类接收方的可选交换和复核工具。默认契约继续使用现有 JSON、JSON Schema 与领域校验。本场景只需匹配适用条件、按两个时点查规则、核对依据并计算上限，暂缓引入 OWL。

## 启动记录

[#73](https://github.com/phoben/product-docs/issues/73) 对应 P05 和 ADR 014。用户于 2026-12-13 指定仓储培训平台作为本票的模拟接收方。开跑前确认了业务问题和交付格式：培训端需要判断普通 A 仓的采购单还能否确认入库，接收内嵌本地上下文的 JSON-LD 1.1，以 Turtle 形状文件执行独立 SHACL Core 校验。规则及原件取自脱敏的 [OW-03 样例](../../fixtures/ow-03)，事实与预期来自其中的仓储约定。基线为 `cb5ce6f4e07456bde0f80b376d5f83d45a4f1302`，包含 [#40 的 LinkML 对照](../ow-09/README.md)及 [#51 的任务上下文验收](../../docs/validation/OW-20任务上下文与收尾验收.md)。读票时两个前置 Issue 仍开放，#73 无评论。用户指定的模拟范围满足本次试验前置，生产接入仍需确认实际负责人与部署版本。

## 复跑

从仓库根目录执行。需要 CPython 3.12 和 uv 0.13.13。两平台都使用同一份含 SHA-256 的[依赖锁](requirements.txt)，从 PyPI 安装预编译 wheel。每次输出目录须为新目录。`rules.jsonld` 是发出的交换包，`roundtrip.jsonld` 是展开后重新序列化的交换包，`result.json` 记录逐例预期和实际。结果 JSON 使用 LF 并按[已验收结果](observed.json)对照，RDF 往返使用图同构判断。

Windows PowerShell：

```powershell
$trial = Join-Path ([System.IO.Path]::GetTempPath()) ('OW-42 ' + [guid]::NewGuid())
$oldTrialCache = $env:UV_CACHE_DIR
try {
  $env:UV_CACHE_DIR = Join-Path $trial 'cache'
  uv venv --no-python-downloads --python 3.12 (Join-Path $trial 'venv')
  if ($LASTEXITCODE -ne 0) { throw '创建试验环境失败' }
  $python = Join-Path $trial 'venv/Scripts/python.exe'
  uv pip sync --python $python --only-binary :all: --require-hashes --default-index https://pypi.org/simple experiments/ow-42/requirements.txt
  if ($LASTEXITCODE -ne 0) { throw '安装锁定依赖失败' }
  uv pip check --python $python
  if ($LASTEXITCODE -ne 0) { throw '依赖校验失败' }
  & $python -X utf8 -B experiments/ow-42/run.py (Join-Path $trial '输出') --compare-with experiments/ow-42/observed.json
  if ($LASTEXITCODE -ne 0) { throw '试验结果不符' }
} finally {
  $env:UV_CACHE_DIR = $oldTrialCache
}
```

Ubuntu Bash（WSL2 在仓库挂载路径运行，环境创建在 Linux 文件系统）：

```bash
set -e
trial=$(mktemp -d)
export UV_CACHE_DIR="$trial/cache"
uv venv --no-python-downloads --python 3.12 "$trial/venv"
uv pip sync --python "$trial/venv/bin/python" --only-binary :all: --require-hashes --default-index https://pypi.org/simple experiments/ow-42/requirements.txt
uv pip check --python "$trial/venv/bin/python"
/usr/bin/time -f 'seconds=%e peak_KiB=%M' "$trial/venv/bin/python" -X utf8 -B experiments/ow-42/run.py "$trial/输出" --compare-with experiments/ow-42/observed.json
unset UV_CACHE_DIR
```

工具许可核对了锁定 wheel 内的许可文本及元数据。RDFLib 7.6.0 为 BSD-3-Clause。pySHACL 0.31.0 为 Apache-2.0，其间接依赖 OWL-RL 按 W3C-20150513 发布，本试验运行时的推理选项为 `none`。其余五项依赖分别为 html5rdf（MIT）、packaging（Apache-2.0 或 BSD-2-Clause）、prettytable（BSD-3-Clause）、pyparsing（MIT）和 wcwidth（MIT）。试验环境与缓存只写入临时目录。安装完成后，试验使用本地上下文、Turtle 约束和脱敏原件，断开软件源也可运行。参考 [RDFLib 7.6.0](https://pypi.org/project/rdflib/7.6.0/)、[pySHACL 0.31.0](https://pypi.org/project/pyshacl/0.31.0/)。

## 结果与职责

| 场景 | 两平台实际结果 |
| --- | --- |
| 往返保留规则 | 图同构，逐项核对规则、动作、依据编号，规则修订 1、领域版本 1.2、来源版本 2、适用条件、双时间、依据路径、原文定位及摘要 |
| 数量及时间边界 | 订购 100 件时累计 105 允许、106 拦截；订购 119 件时累计 124 允许、125 拦截。普通 A 仓以外、直送、关闭策略、业务到期和当时未录入均返回「未匹配适用规则」。验证两个区间起点包含，结束时点排除 |
| 缺基数或缺依据节点 | SHACL 拒绝，合法交换包通过 |
| 目标消失、换号或增加同仓异值结论 | 本轮 SHACL 形状通过，接收方的独立清单拒绝。异值反例验证了固定清单的防护，通用规则冲突仍由 OntoWick 处理 |
| 来源版本、路径或依据编号错误 | SHACL 结构通过，接收方拒绝，即使沿用正确的摘要 |
| 摘要错误或可信原件变化、缺失 | SHACL 结构通过，接收方拒绝；恢复可信原件后再次允许 |

JSON-LD 表达此场景需要交换的字段与关联。[JSON-LD 1.1](https://www.w3.org/TR/2020/REC-json-ld11-20200716/) 的 RDF 投影会把结束字段的 `null` 和缺省都映成无三元组。本试验明确约定缺省为无上限，保留了原样例开放区间的业务意义。若消费方必须区分「明确无上限」和「未提供」，交换契约需要单独的状态。RDF 图同构也无法证明原 JSON 的书写顺序和同一三元组的重复次数。

现有 [OW-03 校验](../../docs/validation/OW-03.md)能按独立目标定位缺基数、缺依据及原件变化。已有 [OW-09 八组对照](../ow-09/README.md#八组逐例结果)中，生成的 SHACL 曾放过悬空依据、旧依据、同仓冲突和整条目标消失。本轮手写 SHACL Core 加入依据的类型和基数检查，可以挡住悬空依据；目标缺失和错误版本仍需独立清单及可信来源。比较的是各次实际启用的形状。另复跑 OW-01、OW-03、OW-04、OW-20 共 21 项，现有目标清单、知识保存、读回、依据回退和收尾均通过。[SHACL Recommendation](https://www.w3.org/TR/shacl/)。

培训端用定点十进制和向下取整计算累计上限，并把可信原件的摘要和来源清单核对放在业务判定之前。实际收货端还需要从订单记录取得有效累计量，排除撤销量。OntoWick 继续负责判断同一限定条件和时间交集里的规则冲突，保留现有证据和历史回放。若后续消费方提出分类、互斥或其他公理推理场景，再按具体查询及反例选择 OWL 2 子集。[OWL 2 Profiles](https://www.w3.org/TR/owl2-profiles/)。

## 实测环境、退出与发行检查

| 环境 | 实际结果 |
| --- | --- |
| Windows 11 x64（26300），CPython 3.12.8 | 安装锁定的 8 项依赖约 4.4 秒，虚拟环境文件约 14.4 MiB。测量进程工作集峰值约 43.3 MiB，运行约 0.58 秒。目录含中文和空格 |
| Ubuntu 24.04.1 LTS x86_64／WSL2，CPython 3.12.3 | 安装同一锁约 3.2 秒，虚拟环境磁盘占用约 16 MiB。复跑 0.34 秒，峰值 RSS 约 35.2 MiB |

起始脚本的 11 项通过。新增「来源版本 1 继续使用版本 2 摘要」时预期拒绝，起始脚本却返回允许，退出码 1。补齐可信来源核对后，双平台 24 项全部通过。复跑结果 JSON 的 SHA-256 均为 `1fd915dfb1296efdfb8434710e06d1e78dc77980b6716c5ff14014a34db5e6c8`。资源数据为单一小样本的测量。

重用已有输出目录退出 2，已有结果摘要不变。使用错误的对照文件退出 1，未创建新输出。将试验环境移离原位置可停用。Windows 与 Ubuntu 都用各自的临时缓存离线新建环境，24 项仍通过。可信原件错误和恢复使用固定内存副本，原件由 Git 保留。

Windows 在移离试验环境后执行 `npm pack --ignore-scripts --json`，实际 tar 内 410 项，没有试验文件、约束、锁或 Python 包。包 SHA-256 为 `6699d001a3caae4caadacdc966ee20ddd160256b232b9c2bf2b8ebbe8b55ce12`。将此 tar 在新目录用 `npm install --omit=dev --ignore-scripts --offline` 安装，运行依赖仍为 Ajv 8.17.1 及其四项间接依赖。用包内 `ontowick knowledge save --json` 保存同一份脱敏样例后，以 `pdocs knowledge read <规则编号> --json` 成功读回 5% 和项目摘要 `1b046eb391ec9effb5273b0d088b07ac566ace44496e6c6d59c818b8f871c273`。发行白名单、锁文件、核心、宿主接入和 CI 配置均无改动。

| 验收层级 | 证据及待办 |
| --- | --- |
| 自动检查 | Windows Node.js 24.19.0／npm 12.2.0 下，`npm run check`、`npm run build`、21 项专项及 `npm test` 通过。全量 395 项中 386 通过、0 失败、9 跳过，涉及 MkDocs、运行时历史版本与恢复、Remotion 和非 Windows 硬链接分支。双平台 24 项交换对照及 Windows 的 npm tar 实装通过 |
| 宿主实际调用 | 本次由 Orca 内 Codex 会话实际执行 Windows PowerShell、WSL2 试验及 npm 包 CLI。原生技能触发和真实宿主工作区接入待生产使用时验证 |
| 真实业务核验 | 待实际仓储培训平台负责人确认交换格式、发布时间、数据授权和接收流程，再用授权的测试订单核对订单累计量和收货回执。目前为用户指定的模拟接收方 |
