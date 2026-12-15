#requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('Login', 'Preflight')]
    [string] $Mode = 'Login'
)

$ErrorActionPreference = 'Stop'
$verificationHome = Join-Path $env:LOCALAPPDATA 'OntoWick-KU119-Codex-cc365b7d'
$folder = Get-Item -LiteralPath $verificationHome
if (-not $folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw '独立验证目录不可用。'
}
$manifest = Get-Content -LiteralPath (Join-Path $verificationHome 'verification-profile.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$config = Get-Item -LiteralPath (Join-Path $verificationHome 'config.toml')
if ($manifest.profile_id -cne 'ku119-cc365b7d' -or ($config.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    (Get-FileHash -LiteralPath $config.FullName).Hash.ToLowerInvariant() -cne $manifest.config_sha256) {
    throw '本机验证配置与冻结摘要不符。'
}

$start = New-Object Diagnostics.ProcessStartInfo
$start.WorkingDirectory = $verificationHome
$start.UseShellExecute = $false
foreach ($key in @($start.EnvironmentVariables.Keys)) {
    if ($key -match '^(CODEX_|OPENAI_|CHATGPT_|ONTOWICK_CODEX_|ORCA_|GIT_|BROWSER$)') {
        $start.EnvironmentVariables.Remove($key)
    }
}
$start.EnvironmentVariables['CODEX_HOME'] = $verificationHome
$start.EnvironmentVariables['ONTOWICK_CODEX_VERIFICATION_HOME'] = $verificationHome
$start.EnvironmentVariables['ONTOWICK_CODEX_VERIFICATION_BIN'] = $manifest.codex_executable

if ($Mode -eq 'Login') {
    if (Test-Path -LiteralPath (Join-Path $verificationHome 'auth.json')) {
        throw '独立配置已生成登录记录，请由协调者核对现有登录。'
    }
    $start.FileName = $manifest.codex_executable
    $start.Arguments = 'login'
    # 官方程序负责打开浏览器。丢弃登录过程的终端输出，避免把授权链接或账户信息写入收据。
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    Write-Host '请在 Codex 打开的官方浏览器页面选择原 ChatGPT 账户并完成授权。'
    $process = [Diagnostics.Process]::Start($start)
    $discardOutput = $process.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    $discardError = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    $process.WaitForExit()
    $null = $discardOutput.GetAwaiter().GetResult()
    $null = $discardError.GetAwaiter().GetResult()
    if ($process.ExitCode -ne 0) { throw '官方浏览器登录未完成。' }
    Write-Host '官方登录进程已成功结束，请通知协调者复核隔离账户。'
} else {
    $start.FileName = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $runner = Join-Path $PSScriptRoot 'preflight-ku-10-codex-profile.mjs'
    $start.Arguments = '"' + $runner + '"'
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    $projection = $process.StandardOutput.ReadToEndAsync()
    $discardError = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    $process.WaitForExit()
    $null = $discardError.GetAwaiter().GetResult()
    if ($process.ExitCode -ne 0) { throw '隔离预检未通过。' }
    Write-Output ($projection.GetAwaiter().GetResult())
}
