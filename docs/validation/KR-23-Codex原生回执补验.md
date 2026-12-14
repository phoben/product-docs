# KR-23 Codex 原生回执补验

本文保留首答缺少权限标识的原始结果。补齐引用后的单次原生复测和正式收尾已通过，见 [KR-23 Codex 补齐引用后复测](KR-23-Codex补齐引用后复测.md)。

Codex 已在真实会话中自主调用受限分题工具。正式查询回执分别允许在本地固定源码范围采用两条权限结论，线上仍缺运行观察。**本轮原生首答验收未通过**。首答引用了两个正确的来源位置，但没有写出两个权限标识，`finish-native` 拒绝收尾。前轮已经完成的 Claude Code 验收无需重跑。见 [权限与采用回执](KR-23-权限与采用回执.md)。

## 上一轮工具不可见的原因

重放上一轮 PowerShell 构参方式，通过本机 `codex mcp list --json` 检查实际配置。原本六条设置被拼进了单个 `-c` 参数，程序仍登记了名为 `warehouse` 的服务，但其他设置文本成了 `command` 的一部分，`args` 和环境变量没有独立生效。因此上一轮模型枚举资源和模板时，并没有可调用的仓储分题工具。最小 PowerShell 复现如下，分别得到 1 和 2。

```powershell
@('mcp_servers.warehouse.command=' + 'node', 'mcp_servers.warehouse.args=' + '[]').Count
@(('mcp_servers.warehouse.command=' + 'node'), ('mcp_servers.warehouse.args=' + '[]')).Count
```

本轮采用仓库 OW-40 验证过的 Codex App Server 线程配置，把命令、参数、项目外授权作为 JSON 结构传入。宿主的 `mcpServerStatus/list` 读回服务已连接，只暴露 `ontowick_context`。通过同线程的 `mcpServer/tool/call` 实际调用后，两条固定源码题均可采用，线上题为 `RUNTIME_OBSERVATION_REQUIRED`。这次宿主预检的模型回合和用量通知数为零。原始 stdio 服务预检与该宿主预检分别留存，均未计为模型自主调用。见 [OW-40 宿主接入](OW-40.md) 和 [KR-17 受限分题查询](KR-17.md)。

## 固定条件与单次原生结果

- 交接集成提交 `34daf9e200247d344f6216dc652a4600f3e2fdde`，本地工作基线 `ae17afae8b69b2fa574e150e74edadeb777cccb6`。核对旧候选 `0c39bc65812b1ea63556c06e46ba3da3b55edb8e`，产品源码、Schema 和包配置无差异。复用已核过的安装包 `EF66AF80D7A65FEDC226EE8AF1E6FB333EC5EBF47968C3018C2B80BE7A60732F`（SHA-256）。奥芸源码仍固定为 `1eaf30774d84ff316450305196858c2017546648`。没有重启业务实例或改动角色。
- 本次授权文件仍在两份报告的有效期内，未改时效、评估样本或授权。App Server 读回实际模型 `gpt-6.1-terra`、推理强度 `medium`，版本 `codex-cli 0.177.4`。延续现有登录，使用 Windows `unelevated`、`workspaceWrite` 和 `never` 审批策略；本轮未修改用户级配置或信任设置。
- 一次独立新会话只收到原仓储业务问题。首次实际工具为 `warehouse_permissions/ontowick_context`。模型回合正常结束，期间无人干预。候选查询返回规则 `claim_00000000-0000-4000-8000-000000023101`、原件 `evidence_00000000-0000-4000-8000-000000023101` 和控制器 L29–L30；明细签发返回规则 `claim_00000000-0000-4000-8000-000000023102`、原件 `evidence_00000000-0000-4000-8000-000000023102` 和 L35–L37。两条源码题可采用，线上题待查。
- 首答逐项引用两份脱敏文件及固定定位，明确区分源码使用和上线条件。但本轮消费目录准备疏漏，只写入项目指引，漏放分题回执所引用的 `rules/candidate-permission.md` 和 `rules/issue-permission.md`。回执提供规则编号、引用和摘要，权限字符串在引用文件内。模型尝试读两份文件失败，其首答没有给出应为 `erp:receive:query` 和 `erp:receive:add` 的权限代码。`finish-native` 对同一首答报「宿主答复缺少单独匹配的权限及其引用：read」，没有生成已完成的采用收尾。

## 修正与复跑

已修正消费项目准备步骤。宿主预检按回执只复制已授权的两份脱敏引用，逐份核对 SHA-256。再次启动模型前，脚本核验两份文件仍完整。同样的 Windows 沙箱下，两份文件均可读且摘要与回执一致；本次修正验证没有调用模型。原始评测、发布输入、权限文件和业务日志均留在消费目录外。修正后的模型首答与正式收尾仍待另一次授权复验。

复跑从 [权限与采用回执](KR-23-权限与采用回执.md) 的固定候选和有效授权开始。授权已过期时，运行前轮正式评测流程生成新报告。用本轮脚本先执行 `probe <Codex.exe 绝对路径> <项目外授权证据目录> <全新本机输出目录>`，检查指引、工具、双题源码结果与线上缺口。确认获得模型额度授权后，在同一输出目录执行 `native`，仅开启一个新模型回合。再用前轮的 `finish-native <授权源项目> <项目外证据目录> <输出目录中的 native-answer.txt>` 核对实际答复。见 [Codex 补验脚本](../../scripts/validate-kr23-codex-native.mjs)。

主要原始证据保存在 `%LOCALAPPDATA%/ontowick-kr23-adoption-06/`。

| 文件 | SHA-256 |
| --- | --- |
| `probe.ndjson` | `A92467A880D3906554C405B2977B56C40AB7F8283F2352C1568F83E34CECEA27` |
| `native.ndjson` | `A08BC6D6A7BE8EC2C4268B5070EAF7B29B8695ED15BE7961429C48F69CDA3138` |
| `native-answer.txt` | `DD00DAFDE470BC078B076AE16938BB19E90B497266B7B7833DE9F2DE10A38795` |
| `finish-native.stderr` | `D3E28C6454A0869054E4DDDAFCCE2600FE5B9990A65F0F20E5D0BB2E66B9A333` |
| `references-replay/probe.json` | `3E4775690073FA1A6F6FF45B695685552AF35F22AC0F1138F2D918D786FC6EAD` |
| `references-replay/sandbox-material-readback.ndjson` | `824C1DBAFD1D65AB8A5CCF91141CE805D1E26D2339A61A3B40A8E4DAD8BDC59F` |
