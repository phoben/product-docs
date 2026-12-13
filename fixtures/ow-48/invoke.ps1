#Requires -Version 7.0
param(
    [Parameter(Mandatory)][string]$Fixture,
    [Parameter(Mandatory)][ValidateSet('codex', 'claude')][string]$HostName,
    [Parameter(Mandatory)][ValidateSet('pdf', 'external', 'course', 'auto', 'manual')][string]$Scenario,
    [Parameter(Mandatory)][string]$Turn,
    [Parameter(Mandatory)][string]$Prompt,
    [string]$Resume,
    [ValidatePattern('^[a-z0-9-]+$')][string]$ProjectName,
    [string]$CliBin
)

$ErrorActionPreference = 'Stop'
$Fixture = (Resolve-Path -LiteralPath $Fixture).Path
if (!$ProjectName) { $ProjectName = "$HostName-$Scenario" }
$project = Join-Path $Fixture $ProjectName
$log = Join-Path $Fixture "$HostName-$Scenario-$Turn"
$originalPath = $env:Path
$originalBrowserPath = $env:PLAYWRIGHT_BROWSERS_PATH
$originalEncoding = $OutputEncoding
if (!$CliBin) { $CliBin = Join-Path $Fixture 'bin' }
$env:Path = "$((Resolve-Path -LiteralPath $CliBin).Path);$env:Path"
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $project 'print-browser-cache'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Push-Location -LiteralPath $project
try {
    if ($HostName -eq 'codex') {
        if ($Resume) {
            $Prompt | codex exec --disable hooks -s workspace-write resume --skip-git-repo-check --json $Resume - 1> "$log.jsonl" 2> "$log.err"
        } else {
            $Prompt | codex exec --disable hooks -s workspace-write --skip-git-repo-check --json - 1> "$log.jsonl" 2> "$log.err"
        }
    } else {
        $flags = @('-p', '--settings', (Join-Path $Fixture 'claude-settings.json'),
            '--strict-mcp-config', '--output-format', 'stream-json',
            '--verbose', '--permission-mode', 'acceptEdits', '--disallowedTools', 'Agent,WebFetch,WebSearch',
            '--allowedTools', 'Bash(node:*)', 'Bash(npm:*)', 'Bash(ontowick:*)', 'Bash(ls:*)', 'Bash(cat:*)',
            'Bash(mkdir:*)', 'Bash(pwd:*)')
        if ($Resume) { $flags += @('--resume', $Resume) }
        $Prompt | claude @flags 1> "$log.jsonl" 2> "$log.err"
    }
    exit $LASTEXITCODE
} finally {
    Pop-Location
    $env:Path = $originalPath
    $env:PLAYWRIGHT_BROWSERS_PATH = $originalBrowserPath
    $OutputEncoding = $originalEncoding
}
