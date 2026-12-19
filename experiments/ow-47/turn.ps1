param(
    [Parameter(Mandatory)][ValidateSet('codex','claude')][string]$Agent,
    [Parameter(Mandatory)][string]$Project,
    [Parameter(Mandatory)][string]$PromptFile,
    [Parameter(Mandatory)][string]$Log,
    [string]$Resume,
    [switch]$LocalPath,
    [switch]$Write,
    [switch]$Install,
    [ValidateRange(4, 30)][int]$Turns = 16
)
$ErrorActionPreference = 'Stop'
$location = (Resolve-Path -LiteralPath $Project).Path
$promptText = Get-Content -LiteralPath $PromptFile -Encoding utf8 -Raw
$logPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Log)
if (Test-Path -LiteralPath $logPath) { throw '使用新日志，保留上次证据' }
$initialPath = $env:Path
$timer = [Diagnostics.Stopwatch]::StartNew()
Push-Location -LiteralPath $location
try {
    if ($LocalPath) { $env:Path = (Join-Path $location 'node_modules/.bin') + [IO.Path]::PathSeparator + $initialPath }
    if ($Agent -eq 'codex') {
        $sandbox = if ($Write) { 'workspace-write' } else { 'read-only' }
        $options = @('--json', '--ignore-user-config', '--disable', 'hooks', '--disable', 'plugins',
            '-c', 'approval_policy="never"', '-c', 'windows.sandbox="unelevated"',
            '-c', ('sandbox_mode="' + $sandbox + '"'), '-c', 'model_reasoning_effort="medium"', '-m', 'gpt-6.2-sol')
        $launch = if ($Resume) { @('exec', 'resume') + $options + @($Resume, '-') } else { @('exec') + $options + @('-') }
        $promptText | codex @launch > $logPath 2> "$logPath.stderr"
    } else {
        $tools = 'Read,Glob,Grep,Bash(ontowick *),PowerShell(ontowick *),Bash(./node_modules/.bin/ontowick *),Bash(npm exec --offline *),PowerShell(npm exec --offline *),Bash(node --test *),Bash(git status *),Bash(git diff *),Bash(git rev-parse *),Bash(git log *),Bash(git show *),Bash(pwd),Bash(ls *),Bash(cat *)'
        # 项目内入口可能由宿主直接交给 Node。只补允只读查询和清单状态。
        $direct = 'node ./node_modules/product-docs-workspace/dist/index.js'
        foreach ($shellTool in 'Bash', 'PowerShell') {
            $tools += ",${shellTool}($direct context * --read-only --json),${shellTool}($direct flow status --json),${shellTool}($direct flow status purchase --json)"
        }
        $permission = if ($Write) { 'acceptEdits' } else { 'default' }
        $available = 'Read,Glob,Grep,Bash,PowerShell'
        if ($Write) { $tools += ',Edit,Write'; $available += ',Edit,Write' }
        if ($Install) { $tools += ',Bash(tar *),Bash(sha256sum *),Bash(npm install *),PowerShell(tar *),PowerShell(Get-FileHash *),PowerShell(npm install *)' }
        $launch = @('-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--settings',
            '{"disableAllHooks":true}', '--permission-mode', $permission, '--tools', $available, '--allowedTools', $tools,
            '--disallowedTools', 'Agent,WebFetch,WebSearch', '--max-turns', "$Turns", '--effort', 'medium')
        if ($Resume) { $launch += @('--resume', $Resume) }
        claude @launch -- $promptText > $logPath 2> "$logPath.stderr"
    }
    $code = $LASTEXITCODE
} finally {
    Pop-Location
    $env:Path = $initialPath
    $timer.Stop()
}
$events = Get-Content -LiteralPath $logPath -Encoding utf8 | ForEach-Object {
    try { $_ | ConvertFrom-Json -ErrorAction Stop } catch { }
}
$session = if ($Agent -eq 'codex') {
    ($events | Where-Object type -eq 'thread.started' | Select-Object -First 1).thread_id
} else {
    ($events | Where-Object subtype -eq 'init' | Select-Object -First 1).session_id
}
[ordered]@{ exit = $code; session = $session; seconds = [Math]::Round($timer.Elapsed.TotalSeconds, 3) } | ConvertTo-Json -Compress
exit $code
