<#
.SYNOPSIS
  Quick local health check for Tailscale P2P link, MCP stdio bridge, and Cloudflare tunnel.
#>
param(
  [string]$TailscaleIp = '',
  [string]$BridgeLog = (Join-Path $PSScriptRoot '..\bridge\bridge.log'),
  [string]$TunnelDir = (Join-Path $PSScriptRoot '..\tunnel'),
  [int]$MetricsPort = 20241
)

Write-Output '=== TIME ==='
Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'

Write-Output '=== TAILSCALE STATUS ==='
if (Get-Command tailscale -ErrorAction SilentlyContinue) {
  tailscale status
} else {
  Write-Output 'tailscale CLI not found in PATH'
}

if ($TailscaleIp) {
  Write-Output "=== PING $TailscaleIp ==="
  ping.exe -n 3 -w 1000 $TailscaleIp
}

Write-Output '=== BRIDGE PROCESS ==='
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*bridge.mjs*' } |
  Select-Object ProcessId, CreationDate,
    @{N='RdMB';E={[math]::Round($_.ReadTransferCount/1MB,2)}},
    @{N='WrMB';E={[math]::Round($_.WriteTransferCount/1MB,2)}},
    WriteOperationCount |
  Format-Table -AutoSize

if (Test-Path $BridgeLog) {
  Write-Output '=== BRIDGE LOG (LAST 15) ==='
  Get-Content $BridgeLog -Tail 15
}

$tunnelScript = Join-Path $TunnelDir 'mcp-tunnel.js'
if (Test-Path $tunnelScript) {
  Write-Output '=== TUNNEL STATUS ==='
  Push-Location $TunnelDir
  node mcp-tunnel.js status
  Pop-Location

  Write-Output "=== PORT $MetricsPort OWNER ==="
  Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $MetricsPort -ErrorAction SilentlyContinue |
    Select-Object LocalAddress, LocalPort, State, OwningProcess |
    Format-Table -AutoSize
  Get-Process cloudflared -ErrorAction SilentlyContinue | Select-Object Id, StartTime | Format-Table -AutoSize
}
