<#
.SYNOPSIS
    Installs or removes Windows Scheduled Tasks to run LocalTune for Alexa (and an optional Cloudflare Tunnel) automatically at login without elevation.

.EXAMPLE
    .\scripts\install-startup.ps1 -Action install
    .\scripts\install-startup.ps1 -Action install -TunnelName localtune
    .\scripts\install-startup.ps1 -Action remove
#>
param(
    [ValidateSet('install', 'remove')]
    [string]$Action = 'install',

    [string]$TunnelName = ''
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ServerTaskName = 'LocalTuneForAlexa-Server'
$TunnelTaskName = 'LocalTuneForAlexa-CloudflareTunnel'

if ($Action -eq 'remove') {
    foreach ($task in @($ServerTaskName, $TunnelTaskName)) {
        $existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
        if ($existing) {
            Unregister-ScheduledTask -TaskName $task -Confirm:$false
            Write-Host "Removed scheduled task: $task"
        } else {
            Write-Host "Task not present: $task"
        }
    }
    exit 0
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    throw "Node.js ('node') was not found on PATH."
}

$DistEntry = Join-Path $ProjectRoot 'dist\server.js'
if (-not (Test-Path $DistEntry)) {
    Write-Host "Building TypeScript project first..."
    Push-Location $ProjectRoot
    try {
        npm run build
    } finally {
        Pop-Location
    }
}

$ServerAction = New-ScheduledTaskAction `
    -Execute $NodeCmd.Source `
    -Argument "`"$DistEntry`"" `
    -WorkingDirectory $ProjectRoot

$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Days 0) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
    -TaskName $ServerTaskName `
    -Action $ServerAction `
    -Trigger $Trigger `
    -Settings $Settings `
    -Description "Self-hosted local music server and Alexa AudioPlayer webhook (LocalTune)" `
    -Force | Out-Null

Write-Host "Installed startup task: $ServerTaskName"

if ($TunnelName) {
    $CloudflaredCmd = Get-Command cloudflared -ErrorAction SilentlyContinue
    if (-not $CloudflaredCmd) {
        Write-Warning "cloudflared not found on PATH; skipping tunnel task. Install it via: winget install Cloudflare.cloudflared"
    } else {
        $TunnelAction = New-ScheduledTaskAction `
            -Execute $CloudflaredCmd.Source `
            -Argument "tunnel run $TunnelName" `
            -WorkingDirectory $ProjectRoot

        Register-ScheduledTask `
            -TaskName $TunnelTaskName `
            -Action $TunnelAction `
            -Trigger $Trigger `
            -Settings $Settings `
            -Description "Cloudflare Tunnel for LocalTune Alexa HTTPS endpoint" `
            -Force | Out-Null

        Write-Host "Installed startup task: $TunnelTaskName (tunnel: $TunnelName)"
    }
}

Write-Host "Done! Open http://127.0.0.1:52050 after login (or run 'npm start' now)."
