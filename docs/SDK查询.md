# 用 SDK 查询项目知识

在自己的 Node.js 应用中，从 `product-docs-workspace/sdk` 导入 `openQuery`。打开时由宿主指定项目绝对目录及本次授权。随后用 `client.query(request)` 查业务规则、流程、术语等已采纳知识，在 `finally` 中调用 `await client.close()`。

## 项目和权限

- 宿主根据已验证的身份和当前权限选择项目目录，提供 `subject`、`permissionVersion` 和允许读取的对象编号及修订 `records`。规则、引用和其他对象分别授权。若要让读者查到依据，授权范围需包含相应依据及其可见内容。
- 使用 `role` 时，查询范围是基础授权与 `roles[role]` 的交集。指定 `purpose: 'delivery'` 还须与 `delivery` 清单取交集。缺少对应清单时不会扩大访问范围。
- 游标密钥由宿主持有，至少 32 字节。同一身份、同一授权的续查须沿用同一把密钥。新授权、撤销权限或切换项目时，关闭旧客户端并按最新授权打开新客户端。
- 一个客户端固定到一个项目目录。宿主负责该目录及其中知识和索引的文件访问权限，SDK 提供的是同进程的对象级查询。把查询请求交给外部用户时，项目目录、授权和密钥须由宿主控制。

## 返回值与恢复

| 情况 | 返回及处理 |
| --- | --- |
| 查询完成 | `status: 'completed'`。按结果中的判断和引用字段使用记录。业务规则明确拒绝某次操作时，查询仍可成功完成。无命中或依据不足时，保留未知状态。 |
| 返回内容超过预算 | 增加 `maxTokens`，或保持原条件并以 `next_cursor` 续页。若有 `detail_cursor`，可用它重新读取精简条目所在页。 |
| `CURSOR_INVALID` | 丢弃旧游标，从第一页查询。查询条件、授权、来源、修订、目录变化及游标损坏都可能使旧游标失效。 |
| `QUERY_UNAVAILABLE` 或 `index.status: 'degraded'` | 受限查询保留通用错误，避免泄露内部路径。若只是索引不可用，SDK 会直接读取已采纳资料。宿主核对资料，必要时由有本地维护权限的人执行 `ontowick knowledge rebuild-index`，随后重试。 |
| `QUERY_SCOPE_CHANGED` 或 `QUERY_CLOSED` | 核对目录和授权后重新打开。已关闭客户端拒绝新请求，关闭调用会等待已接收的查询释放资源。 |
| 请求或打开参数无效 | `query` 返回 `status: 'blocked'` 及相应 `code` 或 `diagnostics`。例如预算、游标或历史时点不合法。打开失败时 Promise 拒绝，项目目录和授权配置问题分别为 `INVALID_QUERY_ROOT`、`INVALID_QUERY_AUTHORIZATION`。 |

查询和 CLI 共用核心判断、时点、引用及分页规则。SDK 按宿主授权裁剪结果，CLI 本地查询按操作系统权限读取项目。对账时比较同一可见范围内的业务字段。游标签名与各自入口的身份和权限绑定，应在签发它的入口继续使用。依赖本地维护权限的任务影响追踪使用 CLI 的 `locate --impact-from`。

## 干净项目中运行样例

使用 Node.js 24 和 npm。以下 PowerShell 命令从源码仓库根目录执行，在临时目录打包和安装本地候选版本。已有候选包时，可从安装步骤开始并使用已核对摘要的包。安装 SDK 查询只需要包的运行依赖，无需媒体工具或 MCP。

```powershell
$source = (Get-Location).Path
$scratch = Join-Path ([System.IO.Path]::GetTempPath()) ('OntoWick SDK ' + [guid]::NewGuid())
$consumer = Join-Path $scratch '调用项目'
$project = Join-Path $scratch '仓储样例'
New-Item -ItemType Directory -Path $consumer, (Join-Path $project '.product-docs/inputs') | Out-Null
npm run build
if ($LASTEXITCODE -ne 0) { throw '构建失败' }
$file = npm pack --ignore-scripts --silent --pack-destination $scratch
if ($LASTEXITCODE -ne 0) { throw '打包失败' }
$tarball = Join-Path $scratch $file
Get-FileHash -LiteralPath $tarball -Algorithm SHA256

Push-Location $consumer
try {
  '{"name":"ontowick-sdk-consumer","private":true,"type":"module"}' |
    Set-Content -Encoding ascii package.json
  npm install --ignore-scripts --omit=dev --save-exact --prefer-offline --no-audit --no-fund $tarball
  if ($LASTEXITCODE -ne 0) { throw '安装候选包失败' }
} finally {
  Pop-Location
}

$cli = Join-Path $consumer 'node_modules/product-docs-workspace/dist/index.js'
Copy-Item fixtures/ow-03/agreement.md $project
Copy-Item fixtures/ow-03/warehouse.json (Join-Path $project '.product-docs/inputs/knowledge.json')
Copy-Item examples/sdk/consume.mjs $consumer
Push-Location $project
try {
  node $cli knowledge save --json
  if ($LASTEXITCODE -ne 0) { throw '样例知识保存失败' }
  $receipt = @{
    conditions = @{ warehouse = 'A'; warehouse_type = 'ordinary'; policy = 'allow_overage' }
    ordered = '100'; received = '0'; incoming = '106'; unit = 'piece'
  } | ConvertTo-Json -Compress
  $env:OW41_EXAMPLE_RECEIPT = $receipt
  try {
    # 由 Node 传递 JSON 参数，兼容 Windows PowerShell 5.1 的引号规则。
    node -e "require('node:child_process').execFileSync(process.execPath, [process.argv[1], 'rules', 'wms:max_overage', '--valid-at', '2026-12-10T00:00:00Z', '--known-at', '2026-12-06T00:00:00Z', '--receipt', process.env.OW41_EXAMPLE_RECEIPT, '--json'], { stdio: 'inherit' })" $cli
    if ($LASTEXITCODE -ne 0) { throw 'CLI 查询失败' }
  } finally {
    Remove-Item Env:OW41_EXAMPLE_RECEIPT
  }
} finally {
  Pop-Location
}
node (Join-Path $consumer 'consume.mjs') $project
```

预期 CLI 和 SDK 均从修订 1 读到普通 A 仓累计超收上限 5%。订单 100 件、已收 0 件且拟收 106 件时，两边都返回 `decision.status: rejected` 和 `limit: 105`，引用 `agreement.md` 中的「普通 A 仓收货约定」，来源版本为 2。业务有效时点为 2026 年 12 月 10 日 00:00 UTC，系统记录时点为 12 月 6 日 00:00 UTC。样例调用方授权来自脚本内固定的三个对象修订。

SDK 使用 ESM，支持的 Node.js 版本范围与候选包一致，为 `>=24 <25`。TypeScript 项目可将模块解析设为 `NodeNext`，从同一个子入口导入 `OpenQueryOptions`、`QueryClient`、`QueryAuthorization`、`SdkQueryRequest` 和 `SdkQueryResult`。当前包名为 `product-docs-workspace`，候选版本为 `0.0.0`，实际使用时以交付记录中的提交和包摘要锁定版本。
