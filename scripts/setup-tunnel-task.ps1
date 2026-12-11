<#
.SYNOPSIS
  Register a Windows Scheduled Task for mcp-tunnel (logon autostart + 5-min watchdog).
.DESCRIPTION
  Uses tunnel/run-hidden.vbs via wscript.exe so the tunnel runs silently in the background,
  survives IDE restarts, and auto-recovers after sleep/wake.
#>
param(
  [string]$TaskName = 'mcp-tunnel',
  [string]$TunnelDir = (Join-Path $PSScriptRoot '..\tunnel'),
  [int]$WatchdogMinutes = 5
)

$ErrorActionPreference = 'Stop'
$resolvedDir = [System.IO.Path]::GetFullPath($TunnelDir)
$vbsPath = Join-Path $resolvedDir 'run-hidden.vbs'
if (-not (Test-Path $vbsPath)) {
  throw "run-hidden.vbs not found at: $vbsPath"
}

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument """$vbsPath""" -WorkingDirectory $resolvedDir
$triggerLogon = New-ScheduledTaskTrigger -AtLogOn
$triggerWatchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $WatchdogMinutes)
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 2)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger @($triggerLogon, $triggerWatchdog) `
  -Settings $settings `
  -Description 'Auto-start and keep-alive watchdog for tailscale-mcp-gateway Cloudflare tunnel' `
  -Force | Out-Null

Write-Output "Registered Scheduled Task '\$TaskName' (logon + every ${WatchdogMinutes}m watchdog)."
Write-Output "Run immediately with: Start-ScheduledTask -TaskName '$TaskName'"
