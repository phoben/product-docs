#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $TrialDirectory,
    [ValidateSet('Probe', 'NativeProbe', 'Preflight', 'Run')]
    [string] $Mode = 'Probe'
)

$ErrorActionPreference = 'Stop'
$trial = (Resolve-Path -LiteralPath $TrialDirectory).Path
$launch = Get-Content -LiteralPath (Join-Path $trial 'launch.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($launch.archive_sha256 -cnotmatch '^[0-9a-f]{64}$') {
    throw '候选摘要无效。'
}

$approval = $null
if ($Mode -in @('Preflight', 'Run')) {
    $approval = Get-Content -LiteralPath (Join-Path $trial 'one-time-authorization.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}
$runnerMode = switch ($Mode) {
    'Probe' { 'probe-gateway' }
    'NativeProbe' { 'probe-settings' }
    'Preflight' { 'preflight-once' }
    'Run' {
        if ($approval.account -ceq 'native_settings') {
            throw '原生设置路径仍待核对有效路由、目标模型和宿主能力。'
        }
        if ($approval.account -cne 'process_gateway') {
            throw '此试次须由协调者确认当前进程的获准网关及一次性名额。'
        }
        'run-once'
    }
}

# 离线入口使用哨兵路径，连宿主命令都无需解析。
$claudeEntry = Join-Path $trial 'offline-no-claude.exe'
if ($Mode -in @('Run', 'NativeProbe') -or $approval.account -ceq 'native_settings') {
    $claudeEntry = (Get-Command claude.exe -CommandType Application).Source
}

$runnerArgs = @(
    (Join-Path $PSScriptRoot 'validate-ku-10-claude-pair.mjs')
    $trial
    (Join-Path $trial 'product-docs-workspace-0.0.0.tgz')
    $launch.archive_sha256
    (Join-Path $trial 'previous-main-summary.json')
    $claudeEntry
    $runnerMode
)
& node @runnerArgs
if ($LASTEXITCODE -ne 0) {
    throw "试跑入口已停止，退出码 $LASTEXITCODE。"
}
