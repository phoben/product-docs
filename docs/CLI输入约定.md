# 当前项目的固定输入

命令始终在当前项目目录执行。以下文件位于 `.product-docs/inputs/`，不再通过命令传递文件路径。文件缺失或格式无效时，工具报告需要准备的文件，且不执行对应业务动作。目录、来源、输出位置从项目配置或持久任务记录读取。

| 命令 | 固定文件 | 内容 |
| --- | --- | --- |
| init --yes | init.json | hosts 平台数组；可选 docsDir、language、sources 字符串数组与 hooks 布尔值 |
| uninstall --yes | uninstall.json | hosts 已登记平台数组，必须明确选择 |
| run create | remote.json（可选） | remote Git 地址、ref 固定版本和可选的 include_directories。缺省使用项目配置 sources |
| run resume 编号 | 无 | 检查当前输入与原任务的差异，返回原任务固定正文及受影响路径 |
| run submit 编号 | 无 | 使用该任务的 task.allowed_output 暂存目录 |
| prepare [--task-id 编号] | 无 | 查看当前项目能力或读回指定任务的最新检查点 |
| context 目标 [--task-id 编号] | task-编号.json（可选） | 简短目标、任务模式和可选的固定文件范围 |
| context --task-id 编号 | 无 | 按现有编号接续，读回原依据和最新检查点 |
| context 目标 --task-id 编号 [--max-tokens 预算] [--cursor 游标] | task-编号.json（必需） | 按预算查阅只读任务的子问题及依据 |
| finish 编号 [--attempt 提交编号] | task-编号.提交编号.json（提交时必需） | 归属本任务的结果、核验记录和收尾状态 |
| review status / review claim codex 或 claude | 无 | 对账并查询或认领本工作树的复核待办 |
| review submit 复核编号 令牌 | review-令牌.json | 提交有依据的复核意见和适用的运行观察 |
| flow 操作 [分流编号] | flow-分流编号.json（见下文） | 保存原计划、处理急件、集中提问和合并提醒 |
| impact | impact.json | from_run/to_run，或 commit/from/to/release_from/release_to/pr；Git 范围可选 source_id 和 repo（配置来源编号） |
| impact --artifacts | 无 | 按现行已采纳结论检查已登记作品，返回复核原因和已知页码 |
| produce install / produce uninstall | 无 | 启用或停用当前项目的可选制品连接层 |
| produce preview 批次 / produce publish 批次 | production/批次.json | 固定作品标题、格式、授权选集或独立材料。发布重查预览和输入，再生成读者归档 |
| artifact plan 批次 | artifacts/批次.json | 同一次交付或受托维护的作品列表 |
| artifact decide 批次 approve、reject 或 skip 条目编号… | 无 | 按用户决定处理本批指定条目 |
| artifact read 批次 / artifact list / artifact history 编号 | 无 | 读回批次、现行登记或版本历史 |
| update | update.json | 原更新请求，含 baseRevision、scopeId、changeId、完整 target、文件变更 |
| progress | progress.json | 原带依据的进度请求 |
| verify --runner web/cli/http | verify.json | 流程请求。web 和 http 也可按结论登记或复核运行观察 |
| audit | audit.json | 独立业务范围清单，沿用审计器格式 |
| inventory save candidates / expected / questions | inventory.json | 分别保存候选清单、应有对象和能力问题 |
| inventory read 类别 范围 [修订] | 无 | 读回指定修订，默认读取该清单的最新修订 |
| inventory audit 范围 [问题集修订] | knowledge.json | 使用问题集关联的两份固定清单，只读核对 2.0 知识候选 |
| build --format pptx | course.json | 课程定义 |
| build --format video | storyboard.json | 视频分镜定义 |
| video-impact --changed 编号列表 | storyboard.json | 同一分镜定义 |
| batch create | batch.json | 批次计划 |
| batch finish 批次 项 token | batch-result.json | 本项执行结果 |
| checkpoint save | checkpoint.json | 完整来源向量、范围和有依据的维护建议 |
| knowledge save | knowledge.json | 2.0 项目、领域定义、独立应检清单、对象和候选所基于的项目摘要 |
| knowledge export | select.json、可选 knowledge-export.json | 依据获准的检索选集导出 `manual.md`、`entries.jsonl` 和 `manifest.json`。独立元数据请求和发布规则见[知识分发](知识分发.md#独立导出) |
| knowledge submit | knowledge.json | 2.0 知识候选、候选编号、三类依赖声明、范围进度和可选 Markdown 建议稿 |
| knowledge create / knowledge prioritize / knowledge retry | investigation.json | 调查计划、紧急范围或单题补查 |
| knowledge claim 宿主 / knowledge renew 范围 令牌 | 无 | 认领下一项可执行的调查范围或续约 |
| knowledge submit 范围 令牌 | 认领回执的 result_input | 该认领专用的调查候选 |
| knowledge pause / knowledge resume / knowledge investigation [范围] | 无 | 暂停、接续当前计划或查阅调查记录 |
| knowledge publish 编号 / knowledge recover 编号 resume 或 discard | 无 | 使用本工作树已评审的候选日志 |
| knowledge review-maintenance 范围 查证回执 --yes | maintenance-scope-review.json | 项目可信审核人确认固定的独立范围审核输入 |
| knowledge maintenance-status 查证回执 | 无 | 按当前读取授权查维护、审核和发布状态 |
| knowledge replay 结论编号 | 无 | 从已采纳修订回放业务时点和记录时点，可按限定条件核对 |
| migrate plan | 无 | 只读盘点 1.0 项目，列出可沿用的编号、原文件摘要与待复核项 |
| event | event.json | 已计算的轻量事件，不在回调内重新分析来源。若已配置知识分发，停止或结束会话时只记录受影响规则 |
| rag feedback | rag-feedback.json | `category` 为 `no_hit`、`repeated_clarification` 或 `correction`；可选 `question` 仅用于当次提交，不写入台账；可选 `association.target` 或 `association.reference`。须同时提供当前读者授权，且项目已启用反馈 |
| rag feedback-list | 无 | 列出待复核和已复核反馈。只返回分类、已授权业务关联和审计身份字段，不返回原问 |
| rag feedback-review --yes | rag-feedback-review.json | `id`、`decision`（`accept` 或 `reject`）和 `reason`。复核只登记决定，不改写已批准知识 |
| pack | pack.json | 已完成构建结果的数组；输出自动选择新的 build/product-docs/offline 子目录 |

`validate`、`status`、`build`、`audit` 和维护命令使用配置的资料位置；`serve` 预览当前项目最近成功生成的 HTML。`doctor`、`recover` 和项目资产命令不接受目录参数。编号、版本、格式、角色等非路径参数仍按命令帮助使用。

## 通用制品登记

用户自己制作或用第三方工具生成的课件、文档和视频，都可以随正式交付登记。先完成作品交付。只有接手维护或交付正式作品时才准备登记请求。只在磁盘上看到文件时，以及交付临时预览时，都跳过登记。

例如，把《采购入库培训》作为正式作品交付时，将下面的请求保存到 `.product-docs/inputs/artifacts/inbound-training.json`。每批用一个新编号，同一批重试沿用原编号。批次和条目编号使用小写字母、数字与连字符。

```json
{
  "items": [
    {
      "key": "training",
      "title": "采购入库培训",
      "path": "培训/采购入库.pptx",
      "stage": "formal",
      "references": [{ "id": "claim_eb128569-8afa-4d77-8fea-d6f47126a08f", "page": 6 }]
    },
    {
      "key": "preview",
      "title": "采购入库临时预览",
      "path": "培训/预览.pdf",
      "stage": "preview"
    }
  ]
}
```

- `path` 用项目相对文件路径。配图、字幕和临时文件无需作为独立条目。作品位置、摘要和业务关联保存在项目内部，原件仍由用户管理。
- `references` 仅填写核对过的结论编号。省略 `page` 时提示复核整份作品。无法确认业务关联时，省略 `references`，登记后只可查找作品。默认固定当前已采纳的结论。确认作品引用历史版本时，用 `knowledge_revision` 指定当时的项目知识修订号。
- 项目配置 `product-docs.config.json` 中的 `artifact_registration` 默认为 `ask`。`auto` 表示用户已允许自动登记正式作品，仍尊重单件拒绝。`manual` 只执行明确指令。用户说「接手维护」「直接处理交接」或确认业务关联时，省略 `register`，按项目偏好处理。只有用户明确要求登记或补登指定作品，才加 `"register": true`。单次决定不改变项目偏好。
- 执行 `ontowick artifact plan inbound-training --json`。若返回 `question`，一次列出其中的作品、保存范围和复核精度。优先使用结构化提问，允许部分同意、拒绝或本次跳过。例如「要登记《采购入库培训》吗？以后超收规则变了，可以提醒你复核第 6 页。项目会保存文件位置、版本摘要和业务引用，原文件仍由你管理。」
- 收到明确同意后执行 `ontowick artifact decide inbound-training approve training --json`。一次可指定多个条目。明确拒绝用 `reject`，换会话后同一作品也不再询问，用户仍可主动补登。本次跳过用 `skip`。没有答复时不执行决定。重复计划不会再发问。中断后用 `artifact read inbound-training` 查看已有决定，若用户明确继续且条目仍为 `ask`，可接续该批。
- 返回 `stale` 时，先核对新的文件内容、登记修订和实际引用，再准备新批次。移动时用新位置，同内容可按摘要找回；同时移动和改版时，用 `artifact_id` 指明原登记编号。字节相同的独立副本使用新位置并加 `"independent": true`。同一版本在另一个会话已完成登记时，返回已有收据。
- 同一作品在原授权范围内追加修订。文件变动后，重新核对再填写业务引用。内容相同且只移动文件时可沿用已固定的引用。扩大到其他业务结论时，按当前偏好与用户指令处理。已登记作品的历史可以用 `artifact history <登记编号>` 查阅。
- `ontowick impact --artifacts --json` 显示规则改动或退出后需要复核的作品，已知页码时指出对应页。登记授权、制作质量和真实业务核验各自独立。新登记的质量与核验均为未知。询问、决定和收据留在会话或项目内部记录里。

## Agent 任务上下文与收尾

`ontowick context "采购入库 超收上限" --json` 会查当前工作树，一次返回项目和任务身份、固定输入、相关依据、待办及下一步。只读问答可直接结束。响应中的 `checkpoint` 可用来接续，项目知识由原有知识命令维护。此入口用于当前本地工作树的开发调查。涉及受限读者的交付时，使用已有授权查询入口。

宿主需要收尾时，先指定独立的任务编号并准备 `.product-docs/inputs/task-inbound-review.json`，再执行 `ontowick context "采购入库 超收上限" --task-id inbound-review --json`。目标最多 512 字符，已有摘要放在 `summary`（最多 1000 字符）。`paths` 用项目相对路径，最多 32 个。若需关联候选、执行结果或成品登记回执，可在该任务的证据目录下预先约定文件名，取得结果后保存相应回执。

```json
{
  "host": "codex",
  "mode": "change",
  "summary": "复核普通仓超收边界",
  "paths": [".product-docs/tasks/inbound-review/evidence/receipt.json"]
}
```

首次收尾从检查点 0 开始。将下面的结果存为 `.product-docs/inputs/task-inbound-review.checked.json`，填入实际文件的 SHA-256 小写值，再运行 `ontowick finish inbound-review --attempt checked --json`。文件仅可从准备时的范围里选取，删除用 `null`。宿主记录实际观察到的结果，核心核对文件摘要和预期、实际是否一致。

```json
{
  "checkpoint": 0,
  "status": "completed",
  "summary": "核对了样例仓的收货边界",
  "files": {
    ".product-docs/tasks/inbound-review/evidence/receipt.json": "<实际文件的 SHA-256 小写值>"
  },
  "checks": [
    {
      "path": ".product-docs/tasks/inbound-review/evidence/receipt.json",
      "expected": "累计 105 件可收",
      "actual": "累计 105 件可收"
    }
  ]
}
```

- `needs_agent` 表示宿主还要补查或核对结果。`needs_user` 表示有待决事项，摘要应说明需要决定的内容及影响。`blocked` 表示执行环境或固定输入需要核对，退出码为 1。`completed` 表示本次请求有可用结果。写任务完成须关联核验文件。只读检索完成时仍需结合证据的来源和时效理解结论。
- 如果宿主限制启动 Git，新的只读 `context` 仍会核对原文和时效，返回引用及 `TASK_GIT_HEAD_UNAVAILABLE`。这时没有任务编号、检查点或任务收据。恢复 Git 后再固定写任务范围或提交收尾。
- 用 `prepare --task-id inbound-review` 或 `finish inbound-review` 读回最新进度。需要推进时，使用新的提交编号和最新检查点，提交该检查点所需的完整结果。重试原提交可直接复用原编号，即使原输入文件已移除也能读回同一份收据。
- 未声明的变更不会归入本任务。相关文件发生无法归属的变化时，报告会保留复核待办。Git HEAD、配置或已采纳知识版本变化后，原收据仍可回读，下一轮工作需用新编号重新固定输入。

只读分题任务可以加 `--max-tokens 1500` 分页。响应的 `questions` 保留所有题号，`results` 用 `question_id` 标出本页依据归属。看到 `more_required` 时，使用同一目标和任务编号传回 `--cursor <next_cursor>`。预算很小时会给出 `minimum_tokens`，提高预算后可从原位置继续。权限、查询输入、工作树或知识修订变化时，从第一页重新查询。分页读取直接核对已采纳知识。

业务规则可以在已采纳的 `claim` 中登记 `conclusion`，用一句话写出经核验的业务事实，例如「查看上架候选需要收货查询权限 `erp:receive:query`」。只读分题时使用 `--format conclusions` 读取简要回执。MCP `ontowick_context` 与 SDK `context` 使用 `format: "conclusions"`。每条结果保留 `record.conclusion`、结构化条件和适用时间、`basis` 引用以及冲突或待复核信息。按各题的 `confidence.may_rely_on_scope` 判断能否采用。旧规则没有登记结论时，可使用已有规则字段或按引用复核。没有可见支持依据时，回执省略这句结论。续页须沿用同一格式。

登记依据时，可以用 `source_commit` 另存明确取证的完整 Git 提交号。简要回执的 `basis[].evidence_version` 来自依据的资料版本，可能是快照号。只有登记了 `source_commit` 才会单列原始提交号。完整格式保留 `source_version`、摘要和可信度维度，供需要核对取证过程时使用。MCP 宿主请求简要回执时从 `structuredContent` 读取结果，工具不在普通文本中重复传输同一回执。

当前会话不能写任务文件时，可运行 `ontowick context "原始目标" "第一题短词" "第二题短词" --read-only --json`，按顺序最多传 32 道题。也可逐题使用 `ontowick context "业务词" --read-only --json`，由宿主将各回执的 `q1` 对应到原问题编号。已有只读分题输入文件时，可用 `--task-id <编号>` 代替位置上的分题短词。默认输出预算为 3000，续页须沿用原目标和词序或原任务输入。回执保留实际查询词、知识修订、Git 固定情况及查询缺口。`task_id` 和 `checkpoint` 为空，会话按原问题保留引用和续查位置。登记开发任务和核验收尾继续使用已授权的固定输入。

开发题可在 `questions` 的对应条目中填写 `checks`，指定已登记的范围报告编号 `report`、起始动作编号 `action`、起始阶段编号 `phase` 和业务条件 `conditions`。有独立清单时，`coverage.not_built` 是尚无规则的检查项数，`coverage.not_fetched` 是已有规则但本轮证据不足的检查项数，`coverage.not_delivered` 是本轮已取到而仍需翻页读取的依据条数。前两项为 `null` 时，需要补查清单或适用范围。受限宿主须另行核发固定到关系包摘要的检查报告授权，规则、引用及原件仍须具有本次记录授权。

### 开发后的业务规则核验

在 Git 工作树根目录、修改代码前，为 `mode: "change"` 的任务填写 `rule_verification`。下面是假设的库位规则示例。准备时从已核对的规则和授权原件登记清单，`authorization` 记录实际授权依据，`required` 标记一定要核验的规则。核心把工作树、当前提交、分支、开发用途、文件摘要和规则清单固定到本次任务。

```json
{
  "mode": "change",
  "rule_verification": {
    "version": 1,
    "authorization": "DEMO-15 允许修改选位，保留整单确认约束",
    "rules": [{
      "id": "reservation",
      "required": true,
      "paths": ["warehouse.mjs"],
      "intent": "preserve",
      "risk": "high",
      "tests": [
        {"path": "warehouse.test.mjs", "name": "空闲库位允许提交", "kind": "positive"},
        {"path": "warehouse.test.mjs", "name": "预占库位拒绝提交", "kind": "negative"}
      ]
    }]
  }
}
```

- 规则意图可填 `preserve`（保留）、`change`（获准改变）或 `review`（待裁定）。获准变化需要在 `approval.reference` 和 `approval.reason` 记录授权出处及理由，并用新预期做回归。核心核对这些声明与任务输入是否一致，授权原件及测试断言的业务含义仍需人工审查。
- 收尾时，原必要项一直保留，实际改动命中的其他已登记规则也进入核验。未映射改动留待调查。当前核验使用 Git 可见的工作树文件和登记路径。若出现未登记的新入口，保留原收据，补齐影响范围后用新编号准备。
- 收尾输入仍使用 `checkpoint`、`status`、`summary`。核心按登记的文件运行 Node.js 24 的原生测试，按文件和顶层用例名记录退出码、测试文件摘要及是否通过、失败、跳过或缺失。只在可信项目运行已审阅的测试。高风险规则要同时有通过的正例和拒绝例。手填 `checks` 可作为说明，逐项规则仍需执行证据。
- `rule_verification.rules` 分别记录规则保留、获准改变、回归、证据不足和冲突。自动通过时，宿主与真实业务依旧可能待验。需要真实运行验证的规则可填 `runtime_required: true`，此版本保留待验并阻止完成，由独立业务验收保留运行证据。
- 同一尝试可重复读取。被测代码、测试、分支或固定输入变化后，旧结果标记 `stale`，只能用于追溯。未完成任务使用当前检查点与新尝试编号补测。核验中断且没有正式收据时，可在恢复后重试原尝试。

### 显式启用开发收据复核

平时在本机用 `context` 和 `finish`。团队需要在 CI 复核时，可在受维护者控制的步骤里显式运行 `ontowick check-receipt <任务编号> --commit <CI 实际检出的完整提交号> --json`。将判定器及 Node.js 固定到已审阅的版本，使用只读权限、无部署凭据的隔离执行环境。只运行已批准的提交及测试。

1. 在干净的开发基线建立本机任务，完成规则核验并保留 `finish <编号> --attempt <尝试编号> --json` 的完整输出，再把实际改动提交到 Git。将收据包装为 `{"version":1,"tested_commit":"<被测提交>","finish":{}}`，其中 `finish` 填原输出对象。通过受控传递将它放到 CI 检出中的 `.product-docs/inputs/task-<编号>.ci.json`，该文件应由本地忽略规则排除。要求 UTF-8 无 BOM。
2. 维护者独立核对规则分母、正反例、基线、被测提交和原始收据，在工作树外保存复核授权，并把授权文件绝对路径设置为 `ONTOWICK_RECEIPT_TRUST`。授权只覆盖指定任务、收据和提交。
3. 从项目根目录运行复核。使用保留 Git 原始文件字节的干净检出，并取回基线提交。将 CI 独立产生的提交号传入 `--commit`。复核会比较实际提交差异，重跑本机使用的规则判定器，再对照开发收据中的逐项观察。

授权文件使用以下字段，示例中的尖括号处由维护者填写。对 `scope` 对象按键排序生成紧凑 JSON，再取 UTF-8 SHA-256。数组保留原顺序。构建目录中的 `dist/schema/knowledge.js` 导出的 `digest` 使用同一算法。测试文件摘要根据独立审阅过的原始文件字节计算。

| 字段 | 示例或取值 |
| --- | --- |
| `version`、`task_id` | `1`、`confirm` |
| `status` | `active`、`revoked` 或 `suspended`。撤销时也可移除授权文件 |
| `base_commit`、`tested_commit` | 本机 `context` 固定的基线和已批准的被测提交，均使用完整 Git 提交号 |
| `scope_sha256` | 维护者确认的完整任务 `scope` 摘要，包括规则、适用路径、分题及授权依据 |
| `receipt_sha256` | 从已核验来源取得的整个包装收据的摘要，算法与 `scope_sha256` 相同 |
| `node_version` | 如 `v24.19.0`，与本机执行及 CI 版本一致 |
| `test_sha256` | 如 `{"warehouse.test.mjs":"<文件 SHA-256>"}`，覆盖规则清单登记的测试文件 |

任务明确引用分题评测时，复核会重新读取 `ONTOWICK_EVALUATION_TRUST` 指向的当前独立评测授权。暂停、撤权或缺少有效评测会阻断对应任务。没有分题评测的任务仍按本次独立回归判定。

通过时退出 `0`。阻断时退出 `1`，返回诊断编号和恢复步骤。已执行的规则会列出预期、实测和每个测试进程的退出码。测试跳过时，即使退出码是 `0`，对应规则仍缺证。修复后须重新运行本机收尾，登记新的被测提交及授权，再复核。已经完成的任务保留原收据，用新任务编号固定新的开发范围。自动结果、原生宿主和业务运行各自记录，自动通过时仍可能有业务待验。对外发布时先脱敏文件路径、授权说明和规则名称。

自动化初始化示例（仅示范格式，不会自动创建执行请求）：

```json
{"hosts":["codex","claude"],"docsDir":"docs/product","language":"zh-CN","sources":["."],"hooks":false}
```

初始化接入知识核心。旧输入中的布尔值 `artifactSkills` 仍可读取，该字段已停用。指导技能通过仓库和 `npx skills` 单独安装，见[项目说明](../README.md#可选的-ontowick-指导技能)。升级保留旧项目中已有的技能文件。

自动化卸载必须在 uninstall.json 明确 hosts，例如 `{"hosts":["claude"]}`，再执行 `pdocs uninstall --yes`。没有确认输入的非交互调用会停止，避免默认卸载全部平台。交互选择取消时不写入资产。

### 分题补查跨会话接续

用户允许登记本地任务检查点时，把 `questions` 写进任务输入，用 `context "<目标>" --task-id <任务编号> --json` 固定任务。纯只读会话可以直接使用 `context --read-only` 的回执和游标。补查台账保存在当前工作树，持有台账或令牌无法修改团队知识。

1. 使用 `review status --task-id <任务编号> --json` 列出缺口及关联题号。独立清单已给出具体检查项时也返回 `check`。同基线、问题、权限和缺口复用同一项。来源、知识版本、工作树或分支变化时，旧回执和令牌不能用于当前补查。
2. 使用 `review claim codex <缺口> --task-id <任务编号> --json` 或将宿主换为 `claude`。有活动租约时只显示持有者及到期时间。认领默认 300 秒，可在缺口后填 1–900 秒。新会话先看 `previous` 和 `review`，再接续尚未核对的内容。
3. 把结果写入认领回执给出的路径，包含 `disposition` 和 `reason`。填 `checked` 时记录核对的依据与结果，填 `deferred` 时记录已查部分和下一处待查位置。运行 `review submit <缺口> <令牌> --task-id <任务编号> --json` 提交。租约到期后，原输入仍可供人工查看，旧令牌不能写入新结果。
4. 必须请用户决定时，填 `disposition: "decision_required"`，同时填 `decision`。允许的理由是 `business_conflict`（业务争议）、`permission`（额外权限）、`cost`（新增费用）和 `unrecoverable_dependency`（外部依赖无法恢复）。此项等待明确答复，其余项可继续。将实际答复写为 `{"answer":"…"}`，文件名为 `review-decision-<缺口>.json`。使用 `review resolve <缺口> <待决回执摘要> --task-id <任务编号> --yes --json` 保存决定并恢复该项。
5. 原任务明确允许提交知识建议时，在初次登记的 `mode: "change"` 任务输入中用 `supplement_authorization` 引用授权出处。可提交 `disposition: "candidate"`。独立复核人核对原件后，从另一个宿主角色执行 `review accept <缺口> <候选回执摘要> <codex|claude> --task-id <任务编号> --yes --json`。宿主名是本地审计标记，独立复核由执行人落实。候选获准交给现有调查审核，例如使用 `knowledge retry` 补齐对应问题，再按独立审核和发布流程采纳。

补查收据记录宿主的核对结果和断点。实际规则、运行证据及成品交付仍分别按查询、收尾和发布的各自条件核验。缺少其中任何一项时，在结论中保留对应待办。

## 知识维护正式收尾

开发开始前，确认项目启用了收尾维护并允许读取相关材料。先运行 `run create --json` 固定当前来源，再用 `context <目标> --task-id <任务编号>` 固定开发任务。这样来源登记产生的文件也在开发检查的起始版本内。将以下请求保存到 `.product-docs/inputs/maintenance-closeout.json`，运行 `maintenance closeout prepare <任务编号> --json`。每轮使用自己的任务编号和来源任务。

```json
{
  "project_id": "warehouse",
  "run_id": "run_00000000-0000-4000-8000-000000000001",
  "model": "demo/economy",
  "items": [
    { "scope_id": "普通仓收货", "paths": ["receiving/guard.ts"], "units": 2 }
  ]
}
```

`project_id` 使用项目知识库的编号。`paths` 共同覆盖开发任务固定的文件。派工时逐项核对获准的范围、模型和项目相对路径。使用业务规则核验时，将会提交给查证人的测试文件也纳入该范围的可读材料。`units` 使用项目维护额度单位。需要用户决定的项可附 `decision_prompt`，说明这一项为什么需要用户确认。缺少有效授权时沿用「待复核」。

代码和验证完成后，先用 `finish <任务编号> --attempt <提交编号> --json` 取得 `completed` 收据，再于交付答复前运行 `maintenance closeout finish <任务编号> --json`。没有有效变化时返回 `quiet`。正常派工项成为 `processing`。遇到缺证、对账缺口、越权或额度不足时查看对应项的 `reason`，独立项照常处理。

已核对为无业务影响的整理，可写入 `.product-docs/inputs/maintenance-closeout-review.json` 的 `no_business_impact` 数组。每项包含对账返回的 `source_id`、当前 `source_version` 和来源内相对 `path`。确认只对该版本生效。

同一批仅首次返回一组 `questions`。逐项展示选项的后果，拿到明确答复后把 `{ "answers": { "<项编号>": "allow" } }` 写入 `.product-docs/inputs/maintenance-decisions.json`，再运行 `maintenance closeout decide <批次编号> --yes --json`。每个询问项都用 `allow`、`deny` 或 `defer` 记录。无答复时保留待审核。

`finish` 和 `decide` 在首次生成短摘要时返回 `presentation.summary`。同一批次后续收尾返回空的摘要。宿主拿到实际展示回执后，用 `maintenance closeout acknowledge <批次编号> <presentation.id> --yes --json` 确认展示。只有生成回执时，展示状态保持 `generated`。重启时，Hook 重新核对当前工作树、授权和发布状态，同一待办批次最多提醒一次。项目设置 `delivery_summary: "off"` 时关闭摘要和这类提醒，只读授权也不会生成或确认展示记录。

用 `maintenance closeout status [批次编号] --json` 查看本工作树的历史批次。指定批次时，`delivery.submitted` 表示独立查证已提交，`delivery.awaiting_review` 表示已登记范围候选、待独立审核。待用户决定的事项在 `delivery.awaiting_decision`。正式发布后，`delivery.published` 保留范围、发布回执和知识修订，`delivery.published_count` 按修订计数。`delivery.current` 只列出当前仍有效的已发布修订摘要。要回看其中一条历史结论，可沿发布回执取得修订号，再用 `locate <记录编号> --revision <知识修订号> --json` 查阅当时的结论。

## 知识维护独立查证

从正式收尾的 `processing` 项取得批次编号和 `request.id`。宿主在同一项目工作树使用下列命令，查证沿用项目已批准的准确模型。

```powershell
ontowick maintenance verification run <批次编号> <请求编号> <codex|claude> --json
ontowick maintenance verification status <批次编号> <请求编号> --json
ontowick maintenance verification candidate <回执编号> --json
ontowick maintenance verification handoff <回执编号> --json
ontowick maintenance verification settle <批次编号> <请求编号> --yes --json
```

`run` 在同批只有一个有效租约，取得租约后使用隔离会话。交接含短任务、获准材料的项目相对路径、版本、差异、规则和测试索引。查证人读取固定原件，返回条件、例外、逐行引用、测试结果和待查项。`submitted` 向主窗口返回摘要与回执编号。同一请求重放读回原回执。`candidate` 供具备当前读取授权的审核方查阅版本 1 候选，并核对项目、工作树、批次、授权修订、固定来源及宿主调用记录。

`paused` 保留原因、先前证据和剩余维护额度。接续时运行原 `run` 命令。租约过期可以接续，旧持有者的提交会被拒绝。启动一次查证占用一个本地维护单位，完成后按累计使用量结算。本地维护单位不代表服务商计费金额。请求用完预留额度时保留断点，宿主不自动替换模型。

主窗口交付时用 `handoff` 读取紧凑证据。它保留按来源分组的新旧行号、条件、例外、测试状态和待查项。`applicability` 标记当前适用或需复查，`publication` 区分待审核、受阻、已发布及状态无法确认。完整测试标识可从对应 `candidate` 回查。每次读取校验当前授权，无需启动模型。

撤权或授权修订变化后，用 `settle` 核对该请求的原预留。已确认结账会返回 `settled` 或 `released`，并附原预留编号和本地已用单位。正在执行或执行情况未核实会返回 `pending_review`，保留原预留。该入口只处理账本，查证和发布继续校验当前授权。见[撤权后的查证结账](知识维护授权.md#撤权后的查证结账)。

Codex 使用新建的临时 App Server 线程。启动前仅取本机 MCP 注册项的合法服务名，并在本次进程逐项禁用。只有列出的服务均明确禁用、线程没有可用 MCP 工具或资源、其余隔离条件均通过时才启动模型回合。未知定义、有效配置仍启用或附加指令来源均阻止启动。做宿主验收时可将 `ONTOWICK_CODEX_VERIFICATION_HOME` 设为已单独准备的 Codex 配置目录，必要时用 `ONTOWICK_CODEX_VERIFICATION_BIN` 指定原生可执行文件的绝对路径。Claude Code 使用限制模式及单独的临时工作目录，仅开放读取工具。查证人提交的是知识候选，独立审核和发布由后续流程执行。

### 独立审核与知识发布

项目可信审核人在收到查证回执后，到同一项目和工作树核对原件。先用入口、写入两路盘点归并独立问题集，并为新来源建立调查计划。调查范围默认沿用维护批次中的编号。批次使用中文编号时，在调查范围中填写 `maintenance_scope`，例如将 `stock` 对应到「普通仓收货」。然后把审核发现、2.0 知识候选、结构化回答及可用的运行观察放入 `.product-docs/inputs/maintenance-scope-review.json`。字段沿用范围调查候选的 `findings`、`knowledge`、`answers`、`observations` 和可选 `graph`。受维护的原件须用查证回执里的新版本定位。审核人的记录取自已固定的两路盘点归并，由项目可信操作者用 `--yes` 确认。

```powershell
ontowick knowledge review-maintenance stock $verificationReceipt --yes --json
ontowick knowledge check stock --json
ontowick knowledge publish-scope stock --json
ontowick knowledge maintenance-status $verificationReceipt --json
```

未通过检查时，根据待办补齐输入后由可信审核人用同一回执重提。来源、工作树或授权修订发生变化时，按当前版本重新登记维护任务。关键测试必须出现在正式收尾和查证回执中。发布时使用维护批次绑定的发布授权，并在知识修订正式生效前复核固定来源。部署或角色验证尚未完成时，维护回执仍保留待查项。

交付汇总可用 `knowledge maintenance-status <查证回执> --json` 读取状态。用 `project_id`、`worktree_id`、`batch_id`、`request_id` 和 `receipt_id` 关联同一事项。返回 `submitted` 表示已查证，`awaiting_review` 表示已进入独立审核流程，`blocked` 带阻断原因，`published` 带实际 `knowledge_revision`、`knowledge_digest`、`publication_receipt` 和 `current`。用 `publication_receipt` 去重，只有 `current: true` 的发布可计为当前可用。授权撤销或回执不属于当前工作树时仅返回阻断信息。

## Agent 任务分流

用户可直接说「切换协作模式」「先暂停」「继续」「现在做到哪了」或「先帮我处理普通仓超收」。宿主在当前项目运行 `ontowick flow status --json` 找到原分流，技术参数由宿主填写。项目内各工作树单独保留清单、检查点、答复及提醒。

下列操作都接在 `ontowick flow` 后，除列出工作流的 `status` 外，均再传同一个分流编号。需输入的操作统一读 `flow-分流编号.json`。多个宿主可能同时操作时，各自用 `--attempt 提交编号` 读取独立的 `flow-分流编号.提交编号.json`。除 `start` 外须提供上一份回执的 `revision`。提交冲突时先读回状态。无输入操作可直接执行，输入文件即使还在也不会被读取。

| 操作 | 输入和结果 |
| --- | --- |
| `start` | 输入 `items` 和正整数 `budget`。每项提供稳定的 `id`、`goal` 和已授权写入的项目相对路径 `paths`。只读填空数组。原清单和预算在同一编号下固定。 |
| `mode` | 输入 `mode`，可选 `auto`、`collaborative`、`professional`。已有授权和项目偏好继续生效。 |
| `status`、`pause`、`continue` | 读回完整清单、活动项、进度与剩余预算。暂停后保留活动项。用户明确要求继续时可打开下一个已约定预算的工作窗口。 |
| `take` | 返回下一项 `step` 并扣一份预算，优先安排急件，再按原顺序检查未完成项。已有活动项时先读回该项。预算耗尽或只剩待决项时给出原因。 |
| `record` | 输入活动项的 `id` 和 `checkpoint` 摘要，可带原任务、批次或复核收据编号。核验完成后可填 `done: true`。仍需使用原工具核对来源、锁、质量与权限。 |
| `interrupt` | 在安全断点记好进度后输入急件的 `id`、`goal` 和 `paths`。写入范围须在原清单已授权路径内。可用同一编号提升已有任务。用可选的 `prerequisites` 列出需要先完成的已有事项。 |
| `question` | 输入问题 `id`、适用 `scope`、影响 `version`、受影响项 `items`、业务 `prompt`、两个至四个带 `id` 和 `consequence` 的 `options`，以及 `recommendation`。受影响项等待决定，独立工作可继续。 |
| `ask`、`answer` | `ask` 一次返回尚需展示的问题。用户明确选择后，用问题返回的 `key` 和所选 `option` 记录。未答复的事项仍可从 `status` 查看。版本或决定范围变化时重新核对。 |
| `notice`、`close` | 常规保存和无业务影响的变化用 `kind: "quiet"`。已确认重要影响用 `kind: "impact"`，附业务对象 `object`、影响 `version` 和 `summary`。收尾用 `close` 取得本次通知，同一对象和版本只提醒一次。 |

已授权维护原交接清单时，直接运行 `ontowick flow close <编号> --artifacts --json`。它沿用 `impact --artifacts` 的只读检查，为受影响的已登记制品生成复核提示，保留已知页码、章节或场景。先前仅查看影响的结果无需保存成提醒草稿。收尾在当前工作树原有的提醒台账中去重，返回的 `notifications` 只供当前会话展示，空数组表示本轮没有新提醒。选择普通 `flow close` 时仍只处理已排入的提醒。若影响检查受阻，先核对登记和知识来源，原队列可在恢复后继续。只读调查使用 `impact --artifacts` 查看影响。

例如维护入库资料时，查到普通仓订单 100 件、实收 108 件在需求的 5% 上限下会被拦截，在当前实现的 10% 上限下可入库。确认两侧依据后，只询问采用哪项生效规则，暂停对应教学步骤，继续核对出库等独立内容。宿主按用户选项记录答复。业务决定收据不授予额外访问、安装、采购、外传、发布或写入权限。

## 按结论核验

在可重置的环境中，用 `verify --runner web --json` 或 `verify --runner http --json` 执行。将独立核验目标写入 `verify.json` 的 `target`，将原执行器流程请求写入 `plan`。示例在 [OW-14 样例](../fixtures/ow-14/export-server.mjs)。

- `target` 包含 `conclusion` 和 `input` 的编号及修订（分别为 `{id, revision}`），还需给出 `scope`、`runner`、`journey`、`environment`、`role`、`build`、`configuration`、完整的 `sources` 和必验的 `assertions`。每条断言引用执行计划中的 `{step_id, assertion_id}`。编号用可移交的别名，不填写客户名称、凭据或本机路径。
- `plan.observation_for` 固定 `{scope, conclusion, input}`。例如项目导出计划只绑定 `single-project`。计划的流程、角色、环境、构建和来源需与目标一致。按已评审的版本维护输入，业务参数或预期结果有变化时更新输入修订。
- 版本探测地址需返回构建字段及 `observation_context: {role, configuration, sources}`，由实际执行环境按同一会话和有效配置返回这些值。缺失探测能力时保留待办，不能把计划值复制为探测结果。
- 网页结果须在相关点击后出现，结果元素需显示精确的预期文字，并通过 `data-observation-scope` 提供从业务结果读到的范围。HTTP 须执行写请求再检查业务结果，可在后续读回步骤核对 JSON 值。对应响应的顶层 `scope` 必须是实际结果范围。

观察写入 `.product-docs/observations/`，记录每条断言、实际范围和素材摘要。网页原始截图留在本机 `.product-docs/evidence/`；移交前审查可公开的编号和摘要。执行条件缺失可显式提交 `"plan": null`，得到受阻记录。复核历史时提交 `{target, observation_id}`，当前范围不同或构建、来源过期时返回受阻，原观察可按其原目标复核。

## 独立盘点

`inventory.json` 每次只提交一份清单。三份清单都填写范围编号 `scope`（小写字母、数字和连字符）和 `base_digest`（该清单上次的摘要，首次为 `null`）。保存后可从资料目录的 `inventory/` 或 `inventory read` 找回修订。基于过期摘要的写入会停止，现有修订可继续读回。

### 从入口和写入分别调查

用 `run create` 固定业务范围内的原始材料。把同一任务的授权来源分别交给两次调查，入口路线从菜单、动作向实现追踪，写入路线从实际写入、拒绝、事务和测试向调用方反查。两边分别记录原件，调查输入中排除本轮待审知识、评分答案和对方尚未冻结的结果。程序核验固定输入、来源摘要和引用关系。材料是否确实独立、线索归并是否符合业务含义，由审核者按原件抽查。

1. 依次执行 `inventory save entry` 和 `inventory save write`。每次在固定输入填写 `scope, base_digest, run_id, views, clues, unavailable_sources`，可登记实际使用的 `model_versions`。两路都登记完整八个视角。遗留原因用状态 `unreachable`、`uninvestigated` 或 `permission_limited` 表达。确有依据的不适用用 `not_applicable`，同时填写 `reason, recheck, evidence`。其中 `evidence` 包含 `source_id, path, locator`，用固定原文定位。
2. 每条路线线索填写 `id, view, source_id, path, locator, note, goal, object, action, phase, dimension`。两路编号全局唯一。目标、对象、动作和阶段采用相同的业务名称，归并按这四项核对。维度可填 `entry`（一般入口）、`submit`（提交入口）、`requirement`（需求）、`implementation`（实现）、`persistence`（实际写入）、`rejection`（拒绝）或 `transaction`（事务）。提交入口只在入口路线登记。保存时工具从固定快照获取文件摘要。
3. 用 `inventory save candidates` 归并。输入包含 `scope, base_digest, routes, reviewer, decisions`。`routes` 的 `entry` 和 `write` 分别填写对应的 `{revision, digest}`。每个决定用线索 `id` 引用已冻结的原件，填处置和理由。同源转述用 `merged`、`into` 和 `derived_from` 归入原件所在的候选。排除项须在决定里加 `recheck`，以该线索的直接原件作为依据。
4. 随后保存 `expected` 和 `questions`。核对待审知识时，仍运行 `inventory audit`。缺项会回指目标、对象、动作和阶段。提交入口缺写入线索显示 `WRITE_PATH_MISSING`，反查到写入或拒绝却缺提交入口显示 `ENTRY_PATH_MISSING`。

审计中的 `discovery` 保留两路各自的视角。截断按文件计并列出缺失字节区间，不可达按来源和视角分别计，未调查、权限受限及有据不适用按视角记录计数。截断、证据缺失、两路未能对上或空应检清单都将范围标为 `unproven`。任一路产生新版后，最新审计提示报告已过期。历史问题集仍可按原修订重放。

### 按操作类型补查阶段

归并时按目标、对象和动作冻结操作模板。在线索中用 `operation_kind` 声明 `read` 或 `write`。提交入口和实际持久化线索可识别写操作。类型未知、线索互相矛盾或缺少可用的原件时，审计列出范围待查的操作。

| 模板 | 核查阶段 |
| --- | --- |
| 读操作 | 权限 `permission`、筛选 `filter`、数据时效 `freshness`、可见结果 `visible_result` |
| 写操作 | 权限 `permission`、输入和回显 `input`、前置状态 `state`、提交复核 `submit`、实际写入 `write`、副作用 `side_effect`、失败处理 `exception`、并发和幂等 `concurrency`、撤销 `undo`、例外 `special_case` |

独立原件可用 `check` 指明对应阶段。原有 `submit` 和 `persistence` 维度也分别计入提交复核和实际写入。确有不适用的阶段时，用原件线索的 `check` 标明阶段，同时填 `applicability: "not_applicable"`，归并时用 `excluded` 登记理由及复核条件。排除依据失效时，该阶段重新标为待查，报告保留冻结时的分母。

`discovery.template` 给出模板版本、适用分母、各阶段的核查状态以及可追溯的线索编号。已知写操作即使没有任何提交原件，也会列出提交复核待查项。模板中若有阶段待查，整个范围保留 `unproven`。操作类型未知或模板分母为空时返回 `scope_unknown`。补查时依次保存对应路线、候选、应有对象及问题集的新修订。按旧问题集编号审计时，仍使用原模板和应有对象分母。

### 三份清单与历史格式

- `candidates` 提供 `run_id`、`views`、`clues`、`unavailable_sources`。每项视角用 `{view, status, reason}` 登记，八项分别为 `menu`、`permission`、`interface`、`configuration`、`background`、`test`、`requirement`、`runtime`。状态可填 `inspected`、`not_applicable` 或 `unreachable`。不可达来源用 `{source_id, reason}` 登记，整份来源从未取得时也登记一个稳定的本地编号。
- 每条 `clue` 填写 `id, view, source_id, path, locator, note, disposition, reason`。用来源内相对文件路径，`locator` 填固定正文内可查到的一段原文。纳入用 `included`，排除用 `excluded`。合并用 `merged` 并用 `into` 指向归并后的候选编号。待业务负责人决定用 `pending`，另填 `owner_question`。由需求、摘要等材料转述的线索可用 `derived_from` 数组链接原始线索编号。
- `expected` 填写 `candidates_revision` 和 `targets`。每个对象写 `{id, key, kind, clue_id}`，分别是稳定对象编号、业务键、预期类型和纳入候选的编号。一项能力可登记多个应有对象。
- `questions` 填写 `expected_revision` 和 `questions`。每题写 `id, revision, domain, target_keys, role, prompt, prerequisites, model_versions, expected, required_clues, forbidden_inferences, variants`。适用对象和所需线索分别用业务键及线索编号数组，前置数据、禁止推断及变体为字符串数组，版本为名称到版本号的对象。暂未制定问题时可保存空数组。问题集及其答案只用于验收。

审计的已建模、未覆盖能力按已确认纳入的候选计算。未覆盖对象按独立应有对象清单计算。待确认按归并后的全部候选计算，排除项在此分母中保留。不可达按登记来源计算。使用旧格式时，正文只恢复了部分的来源延用原不可达统计，调查独立性显示为 `unknown`。空分母在 JSON 中以 `ratio: null` 表示，在普通输出中写为「未定义」。核验问题执行数在此入口保持为 0，后续验收分别记录。只有 `business_questions` 中的差异交给业务负责人。

报告固定三份清单的修订、摘要及当次知识候选的摘要。默认读最新问题集。其引用落后于候选清单或应有对象时，返回 `stale: true`。重现历史报告可指定原问题集修订并提供同一知识候选。若固定任务的正文遗失，审计保留原分母并标出受影响的原件及其派生线索；恢复对应内容摘要后，可用相同输入重跑。

## 检索用途与续查

```powershell
ontowick locate '普通 A 仓超收上限' --purpose development --max-tokens 800 --json
ontowick locate '普通 A 仓超收上限' --purpose development --max-tokens 1600 --cursor $cursor --json
```

开发视图显示当前授权范围内的条件、依据和冲突。读者视图使用 `--purpose delivery`，材料须经可信宿主批准。请求中的 `--role` 只能缩小宿主已授予的范围。直接运行 CLI 时，开发、维护和原始回放使用本机账号的文件访问权限。独立 CLI 没有读者授权时，读者视图返回空结果。

`search` 和 `locate` 接受自然表达、已确认别名、业务键及来源位置。自然表达会按权限范围检索中文全文，候选须回看适用条件和依据。需要双时点回放特定名称时，使用该时点登记的名称或稳定编号。本地维护查询若实际走了模糊全文检索，`index.full_text` 显示 `fts5` 或 `scan`。旧查询缓存可自动重建，也可运行 `ontowick knowledge rebuild-index`，已发布修订保持原样。若回退改变结果顺序，原查询游标失效，请重新开始。

本地向量召回暂缓启用。当前查询使用混合检索，安装与重建索引均无需模型。见 [KR-26 向量评估](validation/KR-26.md)。

宿主接入时调用 `queryKnowledge(root, request, host)`（构建后位于 `dist/core/query/index.js`）。宿主在用户请求之外固定项目目录和调用者身份，按对象编号及修订提供 `records`、已审读者材料 `delivery` 和可选的 `roles`。完整正文、别名、来源路径和定位器都属于该修订的授权范围，须在授权前核对。游标使用宿主专用的至少 32 字节密钥 `cursorKey`。权限调整时更新 `permissionVersion`，并传入适用的 `sourceVersions` 和 `checkProfile`。受限调用者通过此查询入口检索和回放。

`budget.estimated_tokens` 按完整紧凑 JSON 的 UTF-8 字节数除以 3 后向上取整。输出优先保留完整的适用条件、反例、冲突、时效和依据，可省略较长的描述和扩展关系。`total` 只统计可见命中。使用 `next_cursor` 继续读取，使用 `detail_cursor` 以更大的预算查看当前页详情。预算连一条完整摘要也放不下时，只返回精简状态和续查位置，此时状态本身可能超过预算。

续查时保留原问题、用途、角色和查询范围，可以提高预算。历史续查须同时固定 `--valid-at` 和 `--known-at`。游标失效后重新发起原问题。对于带预算的 `overview`，`results` 按行返回可见的领域、来源、统计或范围条目。

## 查询前对账和业务判断

查询现行知识时会比对已登记依据与本地文件的摘要。文件改动、缺失或已知来源版本不同时，`reconciliation.code` 返回 `RECONCILE_REQUIRED`，保留已采纳修订，并指出要复核的来源、路径和定位。使用输出预算时，相关位置随命中项的 `source_review` 返回。先前的游标在可见依据变化后会失效。显式指定 `--revision` 或使用双时点回放时，采用已采纳的固定依据。

```powershell
$receipt = @{ ordered = '100'; received = '60'; incoming = '50'; unit = 'piece'
  conditions = @{ warehouse = 'A'; warehouse_type = 'ordinary'; policy = 'allow_overage' }
} | ConvertTo-Json -Compress
ontowick rules 'wms:max_overage' --receipt $receipt --json
$operationJson = @{ actor = '人员甲'; warehouse = 'A'; case_id = '入库样例'
  state_id = $stateId; action_id = $actionId; at = '2026-12-12T09:00:00+08:00'
  operation_key = '审核-001'; fields = @{ quality = 'passed' }
} | ConvertTo-Json -Compress
ontowick flows $workflowId --operation $operationJson --json
ontowick locate 'src/warehouse/receipt.ts' --impact-from $runId --json
```

- `--receipt` 采用查询命中且有依据的比例规则计算。数量和单位按原规则解释，已收量未知时可省略 `received`。需求、实现和已登记的运行观察各有依据。查看 `match_status` 判断是否找到相关规则，查看每条 `decision` 判断允许、拒绝、未知、冲突或不适用。`comparison: deviation` 表示需求与实现给出了不同的上限或判断。`verification: recorded_observation` 表示有一条已登记且适用的观察，观察材料说明其实际运行范围。
- `--operation` 使用与 `knowledge trace` 相同的流程追踪输入。`at` 是判断该动作和授权是否有效的业务时点。`--revision` 可以锁定采用的流程版本。只有有据可查的授权才可用于放行，只有完整覆盖明确默认拒绝的本地视图才可按清单缺项判定无权。受限宿主无法确认全部授权时返回未知。
- `--impact-from` 使用 `run create` 已固定的本地来源任务。任务来源须与已采纳的依据或集合登记同版。结果列出当前文件变化、原引用及下游复核路径。新增文件以集合登记指出待查范围，具体业务作用由复核确认。该参数用于本地维护，读取完整影响清单时单独发起当前查询。
- JSON 中的业务判断和待复核状态随成功查询返回，进程退出码为 0。无效收货场景、无效流程场景及无效影响参数分别返回 `INVALID_RECEIPT_QUERY`、`INVALID_OPERATION_QUERY` 和 `INVALID_IMPACT_QUERY`，进程退出码为 1。

## 分域调查

先用 `run create` 固定来源，并保存同一任务的候选清单和应有对象。创建调查计划时，在 `investigation.json` 写入如下内容。按积压顺序列出全量范围，前置范围排在依赖它的范围之前。

```json
{
  "run_id": "run_<固定来源任务编号>",
  "inventory_scope": "full",
  "max_items": 2,
  "lease_seconds": 600,
  "scopes": [
    {"id": "stock", "title": "库存查询"},
    {"id": "sales", "title": "销售订单"},
    {"id": "returns", "title": "销售退货", "requires": ["sales"]}
  ]
}
```

执行 `knowledge create` 后，宿主用 `knowledge claim codex` 或 `knowledge claim claude` 领取下一项。认领回执带固定来源任务号、范围、当前令牌、到期时间和专用输入文件名。宿主可用回执中的来源任务号读回固定证据，分析时间较长时用 `knowledge renew 范围 令牌` 延长原租约。

紧急采购到来时，将 `investigation.json` 改为 `{"id":"purchase","title":"紧急采购","requires":["stock"]}` 并执行 `knowledge prioritize`。可对既有范围只写 `id`。已认领的同一范围共享已有进度，已提交且版本相符的候选可直接读回。紧急调查有一个保留名额，优先前置范围。该紧急范围提交后，下一个可领取名额优先服务最早可推进的全量范围。若常规预算已用完，先等常规认领收尾，再执行 `knowledge resume` 开启下一轮。

宿主在回执的 `result_input` 位置创建 JSON 文件。顶层填写 `findings` 数组，每项填写 `kind`、`title`、`detail`、`state` 和 `sources`。类别为 `rule`、`field_linkage`、`decision_table`、`state` 或 `workflow`。说明可使用 Markdown，包括决策表的输入、条件、命中结果和空档。已有依据时填 `supported`，用 `{source_id,path,locator}` 引用固定原文。尚无依据时填 `unknown` 并说明缺口，不适用时填 `not_applicable` 并说明原因。已有依据的决策表还须填写 `hit_policy`，可选 `Unique`、`Any`、`First`、`Collect`。

执行 `knowledge submit 范围 令牌` 保存候选。重复提交同一份内容返回原收据。用 `knowledge investigation 范围` 查阅候选。全量进度中的 `completed` 表示已收到的全量范围候选数。待确认的内容随候选保留，正式采纳和业务运行核验仍各有验收流程。

`knowledge pause` 保存队列位置和预算并释放认领。切换宿主后在同一工作树执行 `knowledge resume`，无需手工查找计划号。进程强退时，其他宿主可领取独立范围，原范围在租约到期后重新开放。来源、盘点或知识修订漂移时，旧候选仍可查阅。需先核对变更，暂停原计划，再用新固定版本创建计划。

### 按独立范围审核和发布

要采用调查结果，由盘点方先固定应有对象和问题集。为 `questions` 中的每道题添加 `checks`，其中 `base` 对应原题，其他键与 `variants` 的编号一致。每一项写 `{judgment, required_clues}`。`judgment` 用结构化值列出角色和条件对应的业务判断，`required_clues` 填直接引用的原始线索编号。原题引用与该题的 `required_clues` 一致。禁推项通过明确的判断字段和隐藏反例控制。例如无运行回执的题目只接受 `{"observation":"unverified"}`，增加现场已验证字段会判错。盘点方持有判分标准，宿主答题只接收给定条件和材料。

在 `investigation.json` 增加 `questions_revision`，并为每个范围填写 `target_keys`。若该范围有待确认线索，用 `pending_clues` 登记。每个应有对象和待确认线索都归入一个范围，问题引用的对象同属一个范围。依赖另一个范围时使用 `requires`。审核计划中，依赖方在前置范围通过发布后才能认领。可选的 `operations` 使用 `{id, required, target}`。其中 `target` 与 `verify` 目标同格式，绑定该范围对象的修订、固定输入、角色、环境、构建、来源和断言；`required` 决定观察缺口是否阻止该范围发布。

宿主在自己的 `result_input` 按原方式写 `findings`，另写 `knowledge` 和 `answers`。`knowledge` 是 2.0 结构的候选模型，所纳入对象应有调查发现引用盘点原文。已发布的前置对象可按原摘要带入。若本次范围审核还要发布读者正文，在同一份 `knowledge` 中附上 `scopes`、`dependencies` 和 `documents`。`scopes` 必须包含当前审核范围编号，不能声明尚未审核的其他范围；字段含义与下文「评审和采纳知识」相同。未附这些字段的旧候选仍可发布，并保留已采纳正文。`answers` 每项形如 `{"question_id":"CQ-02","variant":"base","judgment":{"decision":"allow","total":110},"citations":["receipt-total"]}`。`citations` 填原始线索编号。已有运行观察时另写 `observations`，以计划中的操作编号对应 `verify` 返回的观察编号。

`knowledge check <范围>` 单列答题、建模和操作核验结果，并按问题编号列出失败变体。用 `knowledge investigation <范围>` 追查宿主提交的候选及各方依据。补查时向 `investigation.json` 写 `{base_digest, answers}`，`base_digest` 取上一次审核或补查输出的 `answer_digest`。执行 `knowledge retry <范围> <问题>`，只更新该题上次失败的变体。其他题及已通过的变体继续使用原回答。修改来源和独立清单需要重新固定输入，等待业务确认的线索由盘点方记录确认后升版。

使用独立双路盘点时，`knowledge check <范围>` 同时核对操作模板。写操作还需在盘点方保存的问题中用 `relation_check` 固定 `action`、`phase`、`conditions` 和独立的 `expected` 检查项。每个应检项填写 `{id, conditions}`。宿主可在候选顶层提交 `graph`，填写 `risks`、`phases`、`checks`、`relations`。边的依据须引用候选中的有效依据对象。

缺少独立应检对象时，在 `investigation.json` 写 `{base_digest, record}`，执行 `knowledge retry <范围> <应检业务键>`。检查项缺少通向规则的关系时，可写 `{base_digest, relation}` 后执行 `knowledge retry <范围> <检查项编号>`，追加该项的 `checks_rule` 关系。两种补查都使用最近一次检查或补查的 `answer_digest`，保留原始候选。模板范围或原件变化时先更新独立盘点，再建立调查计划。

`knowledge publish-scope <范围>` 通过后，独立双路审核的报告和对应知识一起生效。候选里绑定当前审核范围的范围声明、依赖和读者 Markdown 随同一修订写入；人工稿冲突会阻止发布。`knowledge read` 的 `coverage_reports` 展示仍适用于当前修订的报告。`knowledge released <范围>` 读取本调查已采纳的对象。发布中断后重跑原命令，已生效的结果可原样读回。来源、盘点、检查集或工作树版本变化后，重新核对相应范围。启用独立范围审核后，旧版 `knowledge save` 和普通 `knowledge submit` 会提示使用范围发布入口。旧式盘点仍可读回调查收据，供后续复核。

## 固定来源与恢复任务

在 `product-docs.config.json` 的 `sources` 中，可给某个来源登记需要读取的业务目录。例如，服务代码位于 `backend`，业务规则放在 `backend/rules/out` 时，使用以下配置。

```json
{"schema_version":"1.0","docs_dir":"docs/product","sources":[{"path":"backend","include_directories":["rules/out"]},{"path":"rules"}]}
```

路径相对于该来源，用 `/` 分隔。默认排除生成的 `out/`。显式纳入的目录可读取 Git 忽略但尚未跟踪的业务文件。凭据、受管资料输出、符号链接和无关二进制仍会列入排除记录。固定 Git 版本比较只读取指定提交中存在的文件。

任务返回的 `task.source_vector` 记录每个来源的范围、Git 提交、清单摘要、来源选择规则版本和配置摘要。Git 工作区另记暂存区改动及其摘要。PR 报告保留实际 base、head 和比较时采用的合并基线。生成文件改变时，Git 提交可以前进，纳入内容摘要保持原值。

`run create --json` 返回固定正文。另开会话后，用 `run resume <编号> --json` 取回旧输入。大于 1 MiB 的 UTF-8 文件保留首尾片段和中间缺口，区间以从零开始的字节偏移记录，结束位置不包含在内。正文按内容摘要共享保存在本机 `.product-docs/source-content`，任务清单保存引用。若缓存遗失或损坏，恢复结果标记 `degraded`。缺少完整正文的文件只能做文件级比较，完全无法读取的路径标为未知。恢复核对原任务的固定策略，`impact` 比较当前项目时采用当前策略，并提示规则变动。

## 预检旧版项目

在旧项目根目录执行。

```powershell
ontowick migrate plan --json
```

预检沿用旧配置中的资料目录，输出来源和对象编号的对应关系、历史来源版本、依赖锁、待办、宿主资产归属及前后文件摘要。旧正文块带着原编号、位置和历史依据进入待复核清单。业务生效时点未知，候选核验状态为未执行。资料放在项目根目录时，预检读取旧资料清单、功能、素材、历史制品和依据等约定位置，以及根目录的 Markdown。

`completed` 表示盘点完成。`blocked` 表示有待核对的事项，进程返回 1，标准输出仍包含完整计划。查看 `findings` 里的原件位置和原因。计划还列出空间估算、同卷备份和回退要求。

## 切换到新知识格式

先停用旧客户端、旧脚本以及其他工作树和宿主中的写入者。用旧版入口处理未完成的事务，停用已登记的旧 Hook，然后重新预检。确认这些条件后，在原项目执行以下命令。`paused` 是操作者对停写的确认。旧客户端需要继续停写，新入口可使用前须先读回收据。

```powershell
ontowick migrate apply <计划编号> --legacy-writers paused --json
```

切换前再次核对原件摘要、写锁、事务和新旧目标冲突。旧资料目录包含新修订位置、或放在项目根目录时，预检仍可盘点，切换会停止并提示核对目录布局。人工改稿、缺基线和用户接管记录可随原件迁移并继续复核。

收据列出原件摘要、知识修订、备份清单和读者预览。新入口 `ontowick knowledge read` 和 `ontowick search` 读取 2.0 修订，`pdocs validate` 仍读取旧配置指向的资料包。功能和角色可按原编号导航。无法确认结构或适用条件的旧流程、关系和结论保留原件、编号及待复核事项。读者预览仅显示已核对且允许提供的材料。可用 `ontowick knowledge rebuild-index` 按需重建本机查询缓存。

`.product-docs/migrations/<计划编号>` 保存同卷备份、清单和事务记录。首个 2.0 修订写入成功后，同一计划直接返回初次收据。发现未完成事务时，保留现场和两版原件。向外提供验收记录时，只使用脱敏后的检查结果。

## 评审和采纳知识

从 `knowledge read --json` 取得当前 `digest`，填入 `knowledge.json` 的 `base_digest`。首次发布 2.0 知识时填写 `null`。为候选填写唯一的 `submission_id`，只用小写字母、数字和连字符。并行候选可依次提交评审，提交后使用各自编号发布。两个候选基于同一修订时，先发布的生效，另一份需要按新基线复核。

在常规知识候选字段之外提供以下内容。

- `dependencies` 是采纳后整份知识的依赖清单。每项包含依赖方 `owner: {id, revision}`、使用理由 `reason` 和适用时间 `valid_time: {from, to}`，时间须带时区，开放终点用 `null`。
  - `kind: "direct"` 的 `target: {id, revision}` 指向精确的知识对象。文件片段、配置等原件通过指向该原件的证据对象登记。
  - `kind: "collection"` 登记 `scope_id`、来源及版本 `sources`、对象类型 `object_kind`、筛选条件对象 `conditions` 和匹配结果 `results`。每项结果填写 `{id, revision}`，无匹配时显式填写 `[]`。
  - `kind: "model"` 的 `target: {namespace, version, definition}` 固定所用模型版本及具体定义。核心根据本次知识内容补充摘要。
- `scopes` 只列本次复核的范围，每项包含 `id`、`inventory_revision`、来源及版本 `sources`、`completeness` 和 `pending`。完整时填 `complete` 且待办为空。仍有缺口时填 `partial` 并列明待办，已采纳的来源水位停在上次完整版本。未列的范围沿用已有声明。
- `documents` 可省略。每项包含正文编号 `id`、人工稿 Markdown 相对路径 `draft_path` 及建议全文 `proposed`。全新生成的正文可将路径设为 `null`。已有人工稿会与上次生成基线及建议稿对照，人工补充保留在采纳的 Markdown 中。已绑定路径的正文继续使用同一人工稿。查看并继续编辑时，可先从 `knowledge read` 取回最新合并稿。

执行 `knowledge submit --json` 得到候选差异和合并预览。成功时返回 `prepared`，正式读回仍停留在旧修订。遇到同段冲突、缺基线或缺草稿时，评审保留原稿和建议，处理后用新编号提交。确认预览后执行 `knowledge publish <候选编号> --json`。知识、依赖、范围和 Markdown 用同一个修订摘要读回。

中断后执行 `knowledge recover <候选编号> resume --json`，工具从固定候选及日志重试。发布决定写入前也可用 `discard` 撤销候选。决定写入后可在输入仍匹配时继续发布。基线、依据或人工稿已变化时，按当前内容重新评审并提交新编号。已发布的候选可重复查询原收据。使用过评审流程的项目继续走 `submit` 和 `publish`。

## 回放业务生效时间与当时所知

```powershell
ontowick knowledge replay claim_eb128569-8afa-4d77-8fea-d6f47126a08f --valid-at 2026-12-03T12:00:00+08:00 --known-at 2026-12-06T09:00:00+08:00 --json
```

`--valid-at` 选业务时点，`--known-at` 选知识库当时已采纳的说法。都接受带时区的时间，省略时使用本次请求开始时间。按具体场景核对时，用 `--conditions` 传入 JSON 对象，填写结论中有具体值的限定项，并在需要时补充其他条件。例如 A 仓普通收货的条件为 `{"warehouse":"A","warehouse_type":"ordinary","policy":"allow_overage","supplier":"甲"}`。省略条件时按编号读回结论及其适用范围。

补录时分别填写 `valid_time` 和 `record_time`。追溯更正沿用结论编号，提高结论修订号，并用确认更正的记录时间作为新的 `record_time.from`。前一修订到此时结束，若前一修订登记了更早的终点则保留该终点。两个区间都包含起点、排除终点，`to: null` 表示开放终点。整个业务有效期未知时填写 `"valid_time": {"state":"unknown"}`，提交、迁移和采纳时间均不能填补这个缺口。

`answer: "known"` 表示找到了对应结论，响应保留前提、原值、知识修订摘要和已登记的依据链。原始文件要按登记的来源版本和摘要核对。时点或适用条件缺少依据、记录时间有冲突、历史修订缺失时返回 `answer: "unknown"` 和原因，未发布候选和当前文件不会填入历史。乙缺少适用依据时，仍需补查乙的规则。

## 开发后的复核接续

开发会话首查后及代码改动后执行 `ontowick review status --json`。宿主离线时，本地监听只记录来源变化。没有监听时，下次查询补对账。查询可以供只读会话使用，复核意见由有权限的会话提交。

收到 `pending` 后运行 `ontowick review claim codex --json` 或 `ontowick review claim claude --json`。只有返回自己的 `token` 才可以提交。认领默认有效 300 秒，可在宿主名后传入 1–900 秒。会话中断后，等待租约到期再认领。状态会显示已有的人工草稿及待执行的运行核验。直接从固定版本和变化入口核对业务条件；来源全量对账失败时保留待办。

把复核意见写入 `review-令牌.json`，再运行 `ontowick review submit <复核编号> <令牌> --json`。例如：

```json
{
  "disposition": "changed",
  "reason": "policy.ts 中普通仓的入库上限从 5% 调到 10%，特殊仓分支保持原条件。",
  "runtime": null
}
```

- `disposition` 可使用 `unchanged`（业务不变）、`changed`（结论变化）、`discovery`（新发现）、`retire_candidate`（建议停用）或 `decision_required`（需要业务决定）。在 `reason` 中说明版本依据及变化对谁有影响。
- 仅做源码复核时，`runtime: null` 会产生 `unverified` 收据。需要验证业务操作时，填写 `runtime: { target, observation_id }`。目标沿用本页的结论核验格式，使用认领返回的完整 `source_versions`。尚未运行时可先省略观察编号，待办会保留。只有匹配目标和版本的实际运行观察才会通过。
- 来源、分支或知识修订变化会要求重新认领，原稿可从返回的 `draft` 位置查阅。复核意见和收据保存在当前工作树的 `.product-docs/`，提交代码时保留在本地。需要采纳团队知识时，仍按知识候选与正式发布流程处理。

## 受限分题查询与受控选集

仓管员核对同一项收货要求时，终端、SDK 和 MCP 都从 `.product-docs/inputs/task-编号.json` 读取只读分题任务。每题保留自己的用途。源码能支持实现判断。要确认线上行为，还需要匹配部署版本、角色和配置的运行观察。

- CLI 沿用 `ontowick context "目标" --task-id 编号 --max-tokens 预算 --json`。宿主可用 `ONTOWICK_QUERY_POLICY_FILE` 指定项目外的授权文件。启用授权文件后，这个 `context` 入口只读，不保存任务检查点。
- SDK 先用 `openQuery` 固定项目和授权，再调用 `client.context({ taskId, goal, maxTokens, cursor })`。需要让长连接随撤权更新时，由宿主提供 `refreshAuthorization`，在同一个主体下返回当前授权。使用固定授权的会话通过关闭旧客户端并重开来应用撤权。
- MCP 先用 `tools/list` 查找 `ontowick_context`，再传入与 SDK 相同的请求。原有 `ontowick_query` 仍用于普通知识查询。文件授权模式在同一连接内重新读取原主体的授权，换主体须重新连接。启动时内联的 `ONTOWICK_MCP_POLICY` 仍可用，换授权时重新连接。两种授权方式各自独立，只配置一种。

授权文件由宿主保管，通过原子替换更新。`subject` 和 `permissionVersion` 标识调用身份及授予版本。`records` 登记可见的对象和修订，`delivery` 进一步限定交付用途。`checkReports` 按 `id` 和 `bundleDigest` 登记可读的范围报告。`taskContexts` 按任务 `id` 和输入文件的 `sha256` 登记可读的分题任务。改写任务后需要更新文件摘要。`evaluationAuthority` 由独立评测发布方提供。CLI 文件中还需包含 `cursor_secret`，取值为宿主生成的 32 字节随机密钥的十六进制形式。MCP 文件模式用连接密钥。分页时使用原入口和授权，撤权后从第一页重查。只有本机文件维护者才使用所有者模式。CLI 授权变量只作用于上述 `context`，宿主负责约束受限角色可调用的命令和文件权限。

### 在交付答复中显示知识贡献

在 `product-docs.config.json` 设置 `delivery_summary`。`helpful`（默认）在有据可用或仍有待办时展示一至两行，`risks` 仅提示待核实事项，`off` 关闭附加摘要。关闭后仍把影响判断的证据缺口写进主答复。

Codex 和 Claude Code 可在已配置授权 MCP 的会话中调用 `ontowick_context`，再于发出正式答复前用同一连接和原有的 `taskId`、`goal` 调用 `ontowick_delivery_summary`。只展示非空的 `summary`，并把有内容的 `required_gap` 写进主答复。需要核对某项统计时，再调用 `ontowick_delivery_details` 查看当前仍获授权的回执及引用。每轮会话使用自己的连接。服务端固定授权和项目，分题回执保留在连接内存中。普通工具调用只提交任务编号和目标。采用数由持有真实终稿引用或开发收尾回执的受信宿主通过 SDK 提供。

宿主即使关闭 Hook，也可以用此路径正常交付。只用 CLI 临时查询或本机所有者模式时，在主答复中直接交代证据缺口。SDK 接入流程和用量字段见 [SDK 查询](SDK查询.md#在正常交付时生成摘要)。

受控选集沿用 `.product-docs/inputs/select.json`。授权方先撤掉同一绑定的旧授权，再在 `.product-docs/selection-grants-v2.json` 登记 `version: 2` 和 `grants`。每份授权仍绑定范围、角色、用途、语言、产品版本、知识修订和双时点，并登记正文摘要和可用配图。条目另用 `decision` 固定交付范围审核，包括 `report`、`bundleDigest`、`domain`、`action`、`phase` 和 `conditions`。审核及独立评测的用途为 `delivery`。只有当前判断允许采用、所选条目属于该范围、且正文和依据仍有效时，才会输出读者材料。独立范围发布后的 RAG 选集可用 `node fixtures/rg-01/authorize-rag-selection.mjs <CLI>` 按当前修订写入上述授权。受影响的成品批次须重新核对并预览。独立材料仍可交给外部技能制作。

旧授权格式适用于尚未启用范围审核或可信回执的老项目。回退时保留第二版授权、知识修订、评测和待办，旧版程序不会读取第二版授权。如果宿主没有发现分题能力，应显示能力缺失，并重新核对所需依据。恢复新版后重新检查当前授权、评测和材料，再继续交付。此前已经交出的离线副本由交付方管理，撤权在再次查询、预览或发布时生效。

## 独立裁定与评测报告

评测发布方在项目根执行 `ontowick evaluation <动作> --json`。每次从标准输入读取一个 UTF-8 JSON 对象。PowerShell 可用 `Get-Content -Raw -Encoding UTF8 <输入文件> | node dist/index.js evaluation <动作> --json`，运行前确认管道输出使用 UTF-8。

- `ONTOWICK_EVALUATION_TRUST` 指向项目外的当前授权文件。发布服务可写，查询宿主、选集和 CI 只读。受限宿主同时读取最新授权文件和本身持有的评测授权，旧副本无法继续放行。
- `ONTOWICK_EVALUATION_LEDGER` 指向另一个项目外的文件，每份台账用于一个项目的一个评测范围。题库、首次回执、独立依据、补查结果和历史版本保存在这里。普通查询只需授权文件。两个文件的父目录须已存在，访问权限由操作系统或宿主控制。
- `ONTOWICK_EVALUATION_ACTOR` 由评测发布方的执行环境配置。独立裁定人与提交首次结果的身份须分开。受测 Agent 接收题目，评测发布方代收其结果。仅独立裁定人领取盲评材料。身份标签供流程核对，文件访问和发布授权由宿主或操作系统执行。

| 动作 | 输入及结果 |
| --- | --- |
| `open` | 固定 `id`、递增的 `revision`、`baseline`、`scope`、`risk`、`review_digest`、`benchmark`、`policy`、`adjudicator`、`expires_at` 与 `cases`。基线、范围、风险和版本摘要沿用可信回执格式。范围审核没有旧式评测引用时，使用正式范围审核的摘要关联报告。 |
| `freeze` | 提交 `sample`、`answer`、`citations`、`level`、`gaps`、`next_action`、`may_rely_on_scope` 和单题首次回执的 SHA-256 `receipt_digest`。可以原样重试。更换用例编号或修订后再次提交同一反馈回执，返回 `EVALUATION_FEEDBACK_DUPLICATE`。 |
| `blind` | 提交 `{"sample":"用例编号"}`。独立裁定人看到题目、预期行为、独立依据摘要、待评答复和引用。提交答复时避免将等级或直接采用状态写进正文。范围仍暂停时，可加 `revision` 读旧修订中已标记的疑似误放。 |
| `judge` | 提交 `sample`、`blind_digest`、`usable`、`factual_error`、遗漏项数 `omissions` 和 `defect_detected`。只有注入样本可以登记故障识别。判为不可用时可另填 `failure_layers`，从 `knowledge`（建库）、`retrieval`（检索）、`judgment`（判定）、`host`（宿主执行）中选择已查明的原因，可以多选。裁定旧修订的疑似误放时，沿用 `blind` 中的 `revision`。 |
| `follow-up` | 使用与 `freeze` 相同的输入记录补查后的结果。 |
| `summary` / `report` | 用 `{}` 读取当前修订，或用 `{"revision":1}` 读取指定修订。`summary` 返回脱敏统计，`report` 另返回发布时的报告快照。采用权限以当前授权文件为准。 |
| `flag --yes` | 用 `{"sample":"用例编号"}` 暂停疑似关键 A 级误判影响的范围。独立裁定发现关键 A 级误判时也会触发暂停。 |
| `publish --yes` / `revoke --yes` | 输入 `{}`。发布写入当前授权，返回有限范围的报告及汇总摘要。撤回暂停该范围的采用权限。若写入中断，重跑原命令。 |

每个 `cases` 条目登记 `id`、`unit`、`question`、`origin`、`critical` 以及独立依据文件的 SHA-256 数组 `evidence`。`unit` 固定业务场景 `scenario`、阶段 `phase`、条件 `conditions` 和预期行为 `expected`。同一单元的改写只计一次。用 `benchmark`、`feedback` 和 `injection` 区分基准题、真实反馈与故障注入。公开汇总保留 A/B/C/D 分层、待裁定、误判、误拦、遗漏、直接采用覆盖和故障识别。比例分母为零时返回 `null`。样本结果适用于登记的试点范围。

试点发布前须裁定全部关键样本，确认关键缺陷没有被放行，并至少有一个完整的 A 级正例和一个被识别的注入反例。尚有疑似误放待裁定时，替代报告发布返回 `EVALUATION_ADJUDICATION_PENDING`。用原修订裁定首次回执，再从新修订提交复验结果。

恢复时复验原题，并用来自不同场景和独立依据的保留正反例通过裁定。原题复验和保留题都须提交新执行产生的单题回执。发布替代报告后，重新查询第一页。若开发任务已固定旧报告，使用新任务编号重新核对当前范围并完成回归。交付材料须重新预览。源码、运行和交付用途各自核对对应范围。

### 独立校准与概率

有独立抽样方案时，可在 `evaluation open` 中额外登记 `calibration`。运行首次预测前固定以下字段。

| 字段 | 用途 |
| --- | --- |
| `version` | 取 `1` |
| `development_before`、`calibration_before` | 严格递增且带时区的时间边界。观测时间依次落入开发、校准和最终保留集，应早于本次登记时间 |
| `sampling_protocol` | 独立抽样方案的 SHA-256。方案须留在受控评测环境，由独立评测方核对抽样单位、代表性、独立性和同分布假设 |

参加校准的基准题加上 `calibration: { "project": "项目标识", "observed_at": "预先固定且带时区的时间", "family": "同源业务单元的 SHA-256" }`。每个项目只能分到一组，最终保留集只取目标项目。共享场景或依据的改写优先保留登记靠前的样本，跨组重用会使登记失败。故障注入、真实反馈和未登记的回归题仍可用于确定性评测。曾在本台账暴露的样本或首次回执不可再用作最终保留题。

`summary.calibration` 包含分组样本量、待裁定、A 级校准误差、分级结果、风险覆盖曲线，以及各自带单侧 95% 二项上界的首次 A 级关键误判和实际关键误放。校准拟合只用校准组，误差和风险只用保留组。分母为零时返回 `null`。汇总中的比例用于回顾已采样的结果。

第 1 版只对 A 级试点展示概率。校准组至少有 30 个独立裁定的 A 级样本，保留组至少有 299 次已独立裁定的实际放行，全部拟合和保留样本完成裁定，保留组无首次 A 级关键误判，实际放行不可用率的单侧 95% 上界低于 1%，且 A 级校准误差不高于 5 个百分点。满足条件后，评测报告将“该用途下结论可用且无关键遗漏”的 A 级估计随报告摘要发布。该估计使用校准组 A 级可用率的加一平滑。确定性报告可按原有发布条件用于等级判断。

评测范围须固定宿主、模型及指引版本。查询宿主通过自身受控配置设置 `ONTOWICK_EVALUATION_ACTIVE_MODEL`，值为当前实际模型版本，和范围中的 `scope.host.model` 一致时才可能返回 `confidence.assessment.calibration`。只有获准采用、依据完整的 A 级回执返回该字段。样本不足、模型变化、领域版本变化、报告失效或暂停时仅保留原等级及适用的评测状态。发现领域分布发生变化时立即撤回当前评测，恢复概率须用新的保留题重新达到上述统计门槛。
