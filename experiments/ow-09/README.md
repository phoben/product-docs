# OW-09 LinkML 生成评估

**暂缓采用 LinkML 作为默认契约来源。** 同一个模型能生成 JSON Schema 和 SHACL，两者都能拦下缺少比例基数或规则类型的输入，但都会拒绝有效的无结束时间授权，也都会放过同仓同期间的互斥上限。保留现有手写契约、领域检查和独立应检清单。若后续出现需要 RDF 交换的消费方，可在其交付范围内重新对照。

对应 [#40](https://github.com/phoben/product-docs/issues/40)、K05 与 ADR 014。派发基线 `c4ff684642c40c5d502c30576cd997b9e91cd3d4` 已包含 [OW-04](../../docs/validation/OW-04.md) 和 [OW-05](../../docs/validation/OntoWick-OW-05.md)；读票时两个前置 Issue 仍开放，#40 无评论。使用脱敏的 [OW-01 八组输入](../../fixtures/ow-01/validation-inputs.json)、[独立预期](../../fixtures/ow-01/validation-expected.json) 和 [OW-04 临时授权](../../fixtures/ow-04/inbound.json)。试验域名用 `example.invalid`。

## 环境及复跑

实测为 Windows 11 x64、CPython 3.11.16、uv 0.13.13。Python 和 uv 使用本机已有安装，试验依赖和下载缓存均归属本次临时目录。所有 90 个 Python 包的版本见 [Windows 锁定清单](requirements-win-py311.txt)。软件来自 PyPI，许可核对了安装包元数据。

| 工具 | 用途 | 许可与来源 |
| --- | --- | --- |
| LinkML 1.9.6 | 生成 JSON Schema 2019-09 和 SHACL Turtle | Apache-2.0，[PyPI](https://pypi.org/project/linkml/1.9.6/) |
| LinkML Runtime 1.9.5 | 加载模型和元模型 | CC0-1.0，[PyPI](https://pypi.org/project/linkml-runtime/1.9.5/) |
| python-jsonschema 4.26.0 | 根据契约声明选择 JSON Schema 方言并执行校验 | MIT，[PyPI](https://pypi.org/project/jsonschema/4.26.0/) |
| pySHACL 0.31.0 | 校验投影得到的 RDF 图 | Apache-2.0，[PyPI](https://pypi.org/project/pyshacl/0.31.0/) |
| RDFLib 7.6.0 | 生成 RDF 图、解析 Turtle | BSD-3-Clause，[PyPI](https://pypi.org/project/rdflib/7.6.0/) |

在工作树根目录执行。生成的 `generated.schema.json`、`generated.shacl.ttl` 和 `results.json` 都在输出目录。`--compare-with` 比对逐例诊断与 [本轮实测快照](observed.json)，出现变化时返回非零退出码。已存在的输出目录会被拒绝，方便保留前次证据。

```powershell
$trial = Join-Path ([System.IO.Path]::GetTempPath()) ('OW-09 ' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $trial | Out-Null
$previousUvCache = $env:UV_CACHE_DIR
try {
  $env:UV_CACHE_DIR = Join-Path $trial 'cache'
  $venv = Join-Path $trial 'venv'
  uv venv --no-python-downloads --python 3.11.16 $venv
  if ($LASTEXITCODE -ne 0) { throw '创建试验环境失败' }
  $python = Join-Path $venv 'Scripts/python.exe'
  uv pip sync --python $python --default-index https://pypi.org/simple experiments/ow-09/requirements-win-py311.txt
  if ($LASTEXITCODE -ne 0) { throw '安装锁定版本失败' }
  uv pip check --python $python
  if ($LASTEXITCODE -ne 0) { throw '依赖一致性检查失败' }
  & $python -X utf8 -B experiments/ow-09/run.py (Join-Path $trial '输出') --compare-with experiments/ow-09/observed.json
  if ($LASTEXITCODE -ne 0) { throw '试验失败或本轮结果发生变化' }
} finally {
  $env:UV_CACHE_DIR = $previousUvCache
}
```

手写对照直接引用当前仓库的授权、记录、时间区间和比例定义，再用小型试验契约包住旧样例的字段。三个校验器收到同一份映射数据；SHACL 使用显式 RDF 投影。投影保留类型和字段名，将多值关系展开成三元组，JSON `null` 不产生三元组，相同三元组自然去重。业务断言单独使用冻结的应检清单和样例记录，跑完后与冻结答案逐项核对。该断言仅服务于这八例。

## 八组逐例结果

| 样例 | 业务预期与手写对照实测 | 手写 JSON | 生成 JSON | 生成 SHACL |
| --- | --- | --- | --- | --- |
| V01 完整 A 仓规则 | 通过，定位到当前的 `agreement-A-2` | 通过 | 通过 | 通过 |
| V02 缺计算基数 | `MISSING_BASIS` 指向 `warehouse-A-overage` | 拒绝 | 拒绝，缺 `base` | 拒绝，`base` 未达最小基数 |
| V03 依据悬空 | `EVIDENCE_MISSING` 指向 `agreement-A-2` | 通过 | 通过 | 通过 |
| V04 同仓上限冲突 | `RULE_CONFLICT`，交集为 A 仓、业务约定、12 月 12 日起至元旦前 | 通过 | 通过 | 通过 |
| V05 缺类型、基数及依据 | 优先报告 `MISSING_TYPE`，目标由独立清单给出 | 拒绝 | 拒绝，缺 `kind` 和 `base` | 拒绝，`kind` 和 `base` 未达最小基数 |
| V06 仅有第 1 版依据 | `STALE_EVIDENCE`，保留第 1 版，当前要求第 2 版 | 通过 | 通过 | 通过 |
| V07 分仓上限不同 | 两条通过，12 月 15 日按仓查得 A 仓 5%、B 仓 10% | 通过 | 通过 | 通过 |
| V08 整条规则消失 | `MISSING_TARGET`，实际找到 0 条，应检分母仍为 1 | 通过 | 通过 | 通过 |

生成契约给出字段或属性路径。证据编号与当前版本的关系、两条结论的时间交集、按仓命中结果及独立应检目标仍由业务检查处理。样例中的证据条目可以核对编号和版本，实体文件、摘要、生产权限与操作回执按现有流程检查。JSON Schema 和 SHACL 在这里比较的是本次实际生成的约束；可用的自定义检查能力需要额外实现与维护。

## 边界用例

| 场景 | 手写契约预期与实测 | 生成 JSON 实测 | 生成 SHACL 实测 |
| --- | --- | --- | --- |
| 省略撤销时间 | 通过 | 通过 | 通过 |
| 省略必填生命周期，即使模型声明缺省值 `active` | 拒绝 | 拒绝 | 拒绝，`sh:defaultValue` 未补写数据 |
| 结束字段存在且为 `null`，表示无限期 | 通过 | **误拒**，只许日期时间 | **误拒**，投影后缺属性 |
| 结束字段整个省略 | 拒绝 | 拒绝 | 拒绝 |
| 可省略的撤销时间显式写 `null` | 拒绝 | 误收 | 误收，投影后与省略相同 |
| 合法 `ratio`、非法 `piece` | 通过／拒绝 | 通过／拒绝 | 通过／拒绝 |
| 子类缺继承来的仓库或写空字符串 | 均拒绝 | 均拒绝 | 均拒绝 |
| 单动作和 V01 的双动作 | 均通过 | 均通过 | 均通过 |
| 空动作列表 | 拒绝 | 拒绝 | 拒绝 |
| 重复动作编号 | 拒绝 | 误收，未生成 `uniqueItems` | 误收，RDF 去重 |
| 将动作列表写成一个字符串 | 拒绝 | 拒绝 | 误收，投影后与单值列表相同 |
| 单值仓库写成两个不同值 | 拒绝 | 拒绝 | 拒绝，超过最大计数 |
| 授权多了合法的补记字段 | 通过 | **误拒**，授权对象封闭 | **误拒**，授权形状封闭 |
| 授权角色引用编号格式错误 | 拒绝 | 误收 | 误收 |
| 原样送入旧 V01 数据／先映射再送检 | 拒绝／通过 | 误收／通过 | 拒绝／通过 |

显式以 `not_closed=False, include_null=False` 重生成 JSON Schema，能拒绝旧格式误入以及撤销时间显式为 `null`，仍会误拒无限期授权和授权补记。以 `closed=False` 生成 SHACL 可接受补记，也会误收未映射的旧 V01。授权引用编号规则属于当前手写契约，本次模型只把编号声明为字符串，生成结果因而少了该规则。

旧样例映射将 `percent` 存为带 `percent` 单位的十进制字符串，将旧 `basis` 作为计算基数，单个证据编号包成列表。缺失类型、基数和证据不会自动补齐，原始样例只读。映射仅适用于 OW-01 样例。实际旧版知识入口的兼容性复用 OW-03 测试，其中 1.0 资料可读且原清单字节不变。

## 维护成本和恢复

- 对照规模为一份 136 行的模型、303 行生成 JSON Schema 和 242 行生成 SHACL。试验手写 JSON 用 47 行包装并复用两份现有契约。新增运行成本主要是 90 个 Python 包、约 127 MiB 虚拟环境以及两种输出的兼容性检查。
- 将「至少 1 份依据」临时改为「至少 2 份」时，手写试验契约改 1 处，生成方案在模型改 1 处后重生成 2 份产物。三种检查均从允许 1 份变为拒绝 1 份及接受 2 份不同依据。本机首轮生成 0.186 秒、变更后重生成 0.060 秒；第二次为 0.202 秒及 0.042 秒。该变更节省了手改生成文件的工作，但业务检查、旧格式适配及空值约定仍需独立维护。
- 首次建环境时，未固定的 Runtime 1.10.0 导致 LinkML 1.9.6 导入失败，报 `AttributeError: JSON`；固定为 1.9.5 后，先运行缺模型的入口得到 `FileNotFoundError`，再加入模型确认正反例。首次网络解析、准备和安装约 53 秒；使用同一试验缓存，在带中文和空格的路径新建环境并离线同步锁定版本约 1.7 秒，`uv pip check` 通过。
- 新环境重跑 25 组逐例结果及维护探针，结果 JSON 和生成 JSON Schema 逐字节相同。SHACL 文本中属性顺序和 `sh:ignoredProperties` 列表顺序会改变。整理该列表的无关顺序后，验证为同构图。重用既有输出目录时退出非零且原报告摘要不变，对照过期结果也退出非零。
- 停用试验时可丢弃专用临时目录及缓存，产品数据无需迁移。本轮 shell 自动审批拦截了递归删除命令，临时目录保留。未激活 Python 环境的 PowerShell 中，重跑 OW-01、OW-03、OW-04、OW-05，17 项全部通过。

## 验证范围

| 层级 | 结果 |
| --- | --- |
| 自动检查 | 25 组试验对照及维护变更已跑。Node.js 24.19.0 下，`npm run check` 和 `npm run build` 通过。`npm test` 得到 227 通过、0 失败、7 条按条件跳过，跳过项为 MkDocs 输出、依赖生命周期及历史版本、Remotion 历史版本和真实渲染。`npm pack --dry-run --ignore-scripts --json` 核对 204 个包内文件，试验目录和 LinkML 均未进入包内。 |
| 宿主实际调用 | Orca 内 Codex 会话以 PowerShell 调用隔离环境的 Python，生成两种契约并实跑数据。现有知识 CLI 随 OW-03、OW-04、OW-05 专项用例验证。没有配置原生宿主技能，也没有执行跨平台 CI。 |
| 真实业务核验 | 待取得实际仓储环境和业务人员确认，才能核对授权、仓库、库存变化和原始依据。以上只使用脱敏样例。 |
