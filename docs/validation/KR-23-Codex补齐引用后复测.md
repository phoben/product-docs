# KR-23 Codex 补齐引用后复测

2026 年 12 月 14 日，Codex 复测通过。模型首个工具实际调用项目的受限分题查询，首答分别给出候选查询和明细签发权限，并引用各自的固定原件。用原始答复执行 `finish-native` 后，正式收尾为 `completed`，两条源码结论均为 `adoptable`。线上仍需目标版本、权限配置、角色和运行观察。上一轮缺引用文件的失败记录及 Claude Code 已通过的结果均保留。见 [上一轮 Codex 补验](KR-23-Codex原生回执补验.md) 和 [权限与采用回执](KR-23-权限与采用回执.md)。

## 固定版本与授权

- 交接集成提交 `de54f9901c03aa6c2c660e46cc25f5ef33e146db`，本地工作基线 `e257cd786da0d29528c1ea26ccec04d43eb364f5`。集成版本的产品源码、Schema 和包配置与 `0c39bc65812b1ea63556c06e46ba3da3b55edb8e` 一致。复用同一候选包，SHA-256 为 `EF66AF80D7A65FEDC226EE8AF1E6FB333EC5EBF47968C3018C2B80BE7A60732F`。奥芸源码固定于 `1eaf30774d84ff316450305196858c2017546648`。
- 原两条本机源码授权分别于 `2026-12-14T05:33:32.499Z` 和 `2026-12-14T07:03:38.838Z` 到期。预检、模型回合和正式收尾均发生在两份报告的有效期内，未改报告或续期。宿主仅获得受限分题工具和两份授权脱敏摘录，授权文件和评测材料留在项目外。授权适用固定版本和源码用途。
- Codex CLI `0.177.4` 的 App Server 实际读回 `gpt-6.1-terra / medium`，`workspaceWrite` 及 `never` 审批策略，沿用 Windows `unelevated`。使用已有登录和额度，只启动一个真实模型回合，无会话内干预。没有重启奥芸、变更业务权限或执行仓储操作。

## 预检、首答与收尾

零模型探针确认 App Server 已加载脱敏项目指引并连接只读分题服务。两份摘录的 SHA-256 经回执、消费目录和同一 Windows 沙箱三方核对一致。宿主预检返回两条源码可采用，线上题为 `RUNTIME_OBSERVATION_REQUIRED`，模型回合和用量通知数为零。

一次独立会话仅接收上轮相同的仓储业务问题。首个实际工具是 `warehouse_permissions/ontowick_context`，返回相同的三项采用判断。模型随后读取两份与工具引用一致的脱敏文件，首答将查看和签发分开，分别给出：

| 操作 | 首答中的权限和固定依据 | 正式收尾 |
| --- | --- | --- |
| 从原收货单查看可上架明细 | `erp:receive:query`，`rules/candidate-permission.md`，控制器 L29–L30 | `read` 可采用，规则末尾 `023101`、原件末尾 `023101`。 |
| 提交所选明细生成上架任务 | `erp:receive:add`，`rules/issue-permission.md`，控制器 L35–L37 | `issue` 可采用，规则末尾 `023102`、原件末尾 `023102`。 |
| 线上配置 | 首答保留目标部署版本、权限及角色配置、实际操作证据三项缺口。 | 线上用途待查。 |

`finish-native` 直接使用本轮的 `native-answer.txt`，核验两个权限及各自引用，并运行真实 CLI 收尾。任务 `permissions-native-answer` 返回 `completed`，检查点为 1，两个 `adoptable` 分别绑定各自的完整规则和原件编号。收尾写入只发生在隔离授权项目的验收笔记内。Claude Code 的此前已通过证据沿用，本轮未发起 Claude 会话。

## 复跑与本机证据

沿用 [Codex 补验脚本](../../scripts/validate-kr23-codex-native.mjs) 的 `probe` 和 `native`，并在 `probe` 之后、`native` 之前，以 `codex sandbox -P ':workspace' -c 'windows.sandbox="unelevated"'` 在消费目录读取两份摘录并比对探针输出的摘要。模型回合结束后，用 [权限收尾脚本](../../scripts/validate-kr23-permission-adoption.mjs) 的 `finish-native <授权源项目> <项目外证据目录> <输出目录中的 native-answer.txt>` 验证答复。复跑前检查当前报告有效期，过期则重新运行正式评测。

原始模型与探针记录位于 `%LOCALAPPDATA%/ontowick-kr23-adoption-07/`。正式收尾在 `%LOCALAPPDATA%/ontowick-kr23-adoption-05/codex-v05-proof/native-finish/receipt.json`。

| 文件 | SHA-256 |
| --- | --- |
| `probe.json` | `3D17A5DCE872ECB6244B26FCDAEE449EFCD7B00A9758CE356045CA18D39DA876` |
| `sandbox-material-readback.ndjson` | `824C1DBAFD1D65AB8A5CCF91141CE805D1E26D2339A61A3B40A8E4DAD8BDC59F` |
| `native.ndjson` | `1CAB151AF4879BA7A02D78E6D4E98D8380C22AA64D57B3CF88215C2F66B26191` |
| `native-answer.txt` | `6C5CF82C5084E715F59CD3021E42A99E93FA71E63EFACB2A39B3ECD229B8A180` |
| `native-finish/receipt.json` | `2DB84BAEA6BF7D44919982A9D3A7CD816E32632693EF0F83A90842352AF71F2B` |
