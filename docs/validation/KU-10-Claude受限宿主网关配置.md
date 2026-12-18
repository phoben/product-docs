# KU-10 Claude 受限宿主网关配置

[#119](https://github.com/phoben/product-docs/issues/119) 本轮补齐了进程网关认证的离线预检。Windows 干净安装用合成端点和测试占位凭据读回 `ready`，模型回合为 0。实际网关认证及主子查证仍待复测。

## 宿主管理者如何配置

1. 在承载试跑脚本的同一 Windows 进程环境中，由宿主管理者注入已获准的 `ANTHROPIC_BASE_URL`，以及网关要求的**一种**认证变量。Bearer 令牌用 `ANTHROPIC_AUTH_TOKEN`，接受 `x-api-key` 的网关用 `ANTHROPIC_API_KEY`。凭据由宿主在进程启动前提供，无需放入命令、工程目录或授权文件。[Claude Code 网关连接说明](https://code.claude.com/docs/en/llm-gateway-connect)
2. 在**尚未使用名额**的隔离试次上，登记当前已获准的认证方式和端点摘要。以管理者确认的准确 URL 计算 UTF-8 SHA-256，包括路径和尾部斜杠。端点应为无账号、查询串或片段的完整 HTTP(S) URL。以下片段放入保留原归档、夹具和历史预算审计绑定的单次授权文件。

   ```json
   {
     "account": "process_gateway",
     "gateway": {
       "endpoint_sha256": "<管理员从已批准端点计算的64位小写SHA-256>",
       "authentication": "bearer"
     }
   }
   ```

   `authentication` 随管理者确认的认证改为 `bearer` 或 `api_key`。在 PowerShell 中，可把已批准的无凭据 URL 放入 `$approvedEndpoint` 后计算摘要。

   ```powershell
   node -e "process.stdout.write(require('node:crypto').createHash('sha256').update(process.argv[1], 'utf8').digest('hex'))" $approvedEndpoint
   ```

   沿用默认既有 CLI 认证时保留 `"account": "existing_cli"`，省略 `gateway`，并在没有进程认证覆盖的环境下执行。组织的受管设置继续生效。[Claude Code 认证优先级](https://code.claude.com/docs/en/authentication#authentication-precedence) [Claude Code 限制模式](https://code.claude.com/docs/en/cli-reference)
3. 从已完成注入的环境执行下面的预检。它与 `run-once` 共用授权、端点、已占名额、冻结材料和候选状态检查。仅执行本地只读检查，预检不启动 Claude。成功时只显示 `ready`、模型、认证方式、端点摘要及 `model_turns: 0`。这里的 `ready` 表示进程配置和试次门槛满足，凭据是否被网关接受要在获准的原生试次中核对。

   ```powershell
   node scripts/validate-ku-10-claude-pair.mjs $sampleRoot $archive $sha $previousMainSummary $claudeExe preflight-once
   ```

之前认证失败的试次已占用一个子会话名额。即使改写它的授权文件或更换认证方式，原目录的启动标记仍会阻止复跑。下一次原生试次使用独立且已获准的未启动目录。历史用量未核实的预算审计继续有效。配置检查通过后，后续获准的原生试次使用同一注入环境和 `run-once`。

## 本轮零模型验证

基线 `1e294d8`。先通过命令入口复现配置无法预检，再实现并复验。默认 CLI 模式下注入网关、端点漂移、空凭据、两种认证混用、云供应商或认证目录覆盖、URL 携带查询和已消耗名额均被拒绝。Bearer 和 API key 例分别只用一种注入凭据。预检输出及错误信息未包含测试凭据，本地 Git 和冻结包的只读 CLI 使用剥离网关认证变量的环境。

真实安装路径的预检使用上轮固定 `202d1af` 归档 `f7311d506a5d4701d150c0170c67e6b3733d1442b805c92732e19bdd7a61c4b7` 准备，并以不存在的宿主可执行文件验证没有启动宿主。它返回合成端点的 SHA-256 `cf7c6a6bac41aa7f7f58f686a7b3422a247b1c1ecf43fa3687829ec2a3090eae` 和 `model_turns: 0`。无启动标记和宿主事件文件。集成基线的构建产物 KU-04 回归 29 项通过，配置与候选报告专项 6 项通过。类型检查、构建、脚本语法及差异检查通过。

```powershell
node --test tests/ku-10-gateway.test.ts tests/ku-10.test.ts
npm run check
npm run build
$env:KU04_ENTRY = 'dist/index.js'
node --test tests/ku-04.test.ts
git diff --check
```

新终端的启动入口、固定候选及原生设置零模型结果见 [Claude 新终端试跑准备](KU-10-Claude新终端试跑准备.md)。
