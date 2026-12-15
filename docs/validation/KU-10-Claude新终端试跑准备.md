# KU-10 Claude 新终端试跑准备

[#119](https://github.com/phoben/product-docs/issues/119) 的新候选和隔离批次已准备。Claude 原生设置路径可读回已登录，实际服务路由、目标模型和宿主能力仍缺启动前证据。试跑保持关闭，本轮模型回合为零。

## 冻结候选和名额

从认证诊断修复提交 `1e294d8af7629d748ba33b377268146e237aed4c` 的独立检出构建，归档 SHA-256 为 `40bf9468be01cbd00e8005235afd415381af437ca4fefb9a552406707cb60f6d`。Windows 核心门禁 57 项、已安装 KU-04 回归 29 项和离线试跑相关测试 8 项均通过。类型检查、构建和差异检查通过。

归档、已安装程序和新隔离项目位于 `E:/ku10-pair-1e294d8-ready`。用相同的脱敏仓储材料和显式收尾，查证状态读回 `ready`。目录含单次授权模板，范围固定为同一完整型号 `deepseek-flash[1m]`、一个子会话、一个主会话及 180,000 tokens。正式授权文件尚未落地，没有主子会话启动标记。新预算记录引用旧审计和已消费的单次授权摘要。旧目录的预算记录、授权文件和暂停回执保留。

## 新 PowerShell 里的零模型命令

在选定终端执行。入口仅返回脱敏结果。

```powershell
$entry = 'E:/Develop/orca/workspaces/wiki-docs/ontowick-ku-10/scripts/start-ku-10-claude-once.ps1'
$trial = 'E:/ku10-pair-1e294d8-ready'
& $entry -TrialDirectory $trial -Mode NativeProbe
& $entry -TrialDirectory $trial -Mode Probe
```

- `NativeProbe` 使用 Claude 原生 `--restricted --safe-mode --settings <本机现有设置>` 调用 `auth status`。设置只由 Claude 解析；脚本只对正规文件字节和其本地解析路径计算摘要，预检前后核对一致。本机实测登录为真，宿主报告 `firstParty`。该命令未提供有效网关端点、准确型号或本次会话允许的工具和 MCP 清单。因此不能把登录结果用于放行脱敏材料。原生设置方式只开放授权绑定和零模型预检，运行入口明确拦截。现有 `Read` 限定、MCP 与 Hook 隔离条件继续作为原生验收门槛。[Claude Code 命令与限制模式](https://code.claude.com/docs/en/cli-reference)
- `Probe` 只显示进程中的网关端点摘要、已设置的认证变量名称和其他路由覆盖数量。当前协调环境没有网关变量。探测不读取变量中的凭据值，也不调用 Claude。用户终端若带有管理者注入的网关，需要由协调者确认该摘要、认证方式仍属于同一获准账户。CLI 对进程网关的认证行为见 [Claude Code 网关连接说明](https://code.claude.com/docs/en/llm-gateway-connect)。

确认后的授权记录写在新试次根目录，绑定归档、夹具和历史预算审计。进程网关还要绑定端点摘要与唯一认证变量类型。原生设置方式另检查本机正规文件的路径及字节摘要，拒绝漂移和环境覆盖，配置文件本身不进入样例。仅需复核已落地的授权时，运行以下命令，仍为零模型。

```powershell
& $entry -TrialDirectory $trial -Mode Preflight
```

只有协调者确认后，且同一终端的已获准进程网关通过 `Preflight`，才可用同一入口的 `Run`。目前原生设置路径仍缺有效服务路由、模型和宿主隔离能力的预先核实，未发送脱敏材料。

本机零模型投影留在 `build/ku10-1e294d8-native-probe.json`，SHA-256 为 `135790ea89a369492885dbd901cdd888276031dc98141a530c9cfe0b2e65f72f`。完整矩阵、其他宿主与 #120 待验。

采用获准的同账户进程网关后，实际候选、主答复和用量见 [Claude 同账号主子复测](KU-10-Claude同账号主子复测.md)。
