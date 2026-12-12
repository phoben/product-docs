param(
    [Parameter(Mandatory)][string]$Project,
    [Parameter(Mandatory)][string]$Log,
    [string]$KnowledgeEntry
)
$ErrorActionPreference = 'Stop'
$projectPath = (Resolve-Path -LiteralPath $Project).Path
$logPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Log)
$before = git -C $projectPath rev-parse HEAD
if ($before -ne '835041c951e2b8e33c6c8c7362a16b704d6232ec' -or
    (git -C $projectPath status --porcelain --untracked-files=no)) {
    throw '调查必须使用固定且无受管改动的 ERPNext 副本'
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'ow46-read.mjs') -Destination $projectPath
$prompt = Get-Content -Raw -Encoding utf8 (Join-Path $PSScriptRoot 'task.txt')
if ($KnowledgeEntry) {
    $entryPath = (Resolve-Path -LiteralPath $KnowledgeEntry).Path
    $prompt += "`n知识辅助入口可执行：node '$entryPath' search '超收' --json。先调用它，再按需核对源码。"
}
$timer = [Diagnostics.Stopwatch]::StartNew()
$codexArgs = @('-a', 'never', 'exec', '--json', '--ephemeral', '--ignore-user-config',
    '-s', 'read-only', '-c', 'windows.sandbox="unelevated"', '-c', 'model_reasoning_effort="medium"',
    '-m', 'gpt-6.2-sol', '-C', $projectPath, '-')
$prompt | codex @codexArgs > $logPath
$exitCode = $LASTEXITCODE
$timer.Stop()
$events = @(Get-Content -Encoding utf8 -LiteralPath $logPath | ForEach-Object { $_ | ConvertFrom-Json })
$turn = $events | Where-Object type -eq 'turn.completed' | Select-Object -Last 1
$commands = @($events | Where-Object { $_.type -eq 'item.completed' -and $_.item.exit_code -eq 0 -and
    $_.item.type -eq 'command_execution' } | ForEach-Object { $_.item })
$reads = @($commands | ForEach-Object {
    [regex]::Matches($_.aggregated_output, '(?m)^OW46_READ (erpnext/[^\r\n]+)') |
        ForEach-Object { $_.Groups[1].Value }
} | Sort-Object -Unique)
$grepRows = @($commands | Where-Object command -match 'git grep' | ForEach-Object {
    [regex]::Matches($_.aggregated_output, '(?m)^(?:(?:HEAD|[0-9a-f]{7,40}):)?(erpnext/[^:\r\n]+)(?::(\d+):[^\r\n]*)?\r?$')
})
$snippets = @($grepRows | Where-Object { $_.Groups[2].Success } | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
$locations = @($grepRows | Where-Object { -not $_.Groups[2].Success } | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
[ordered]@{
    model = 'gpt-6.2-sol'
    effort = 'medium'
    source_commit = $before
    exit = $exitCode
    elapsed_ms = $timer.ElapsedMilliseconds
    usage = $turn.usage
    source_reads = @(($reads + $snippets) | Sort-Object -Unique)
    reader_files = $reads
    grep_location_count = $locations.Count
    successful_shell_calls = $commands.Count
    answer = ($events | Where-Object { $_.type -eq 'item.completed' -and $_.item.type -eq 'agent_message' } |
        Select-Object -Last 1).item.text
} | ConvertTo-Json -Depth 8
exit $exitCode
