<#
.SYNOPSIS
  Export Windows Trusted Root CAs into tunnel/cloudflared/ca-bundle.pem.
.DESCRIPTION
  Windows builds of cloudflared may not automatically load the Windows system root store
  when verifying upstream HTTPS origins (such as Tailscale Serve Let's Encrypt certs).
  Run this script once on the tunnel relay machine, then reference ca-bundle.pem in config.yml.
#>
param(
  [string]$OutputPath = (Join-Path $PSScriptRoot '..\tunnel\cloudflared\ca-bundle.pem')
)

$ErrorActionPreference = 'Stop'
$resolvedOut = [System.IO.Path]::GetFullPath($OutputPath)
$outDir = Split-Path -Parent $resolvedOut
if (-not (Test-Path $outDir)) {
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

$seen = @{}
$pemBlocks = New-Object System.Collections.Generic.List[string]

foreach ($storePath in @('Cert:\LocalMachine\Root', 'Cert:\CurrentUser\Root')) {
  if (-not (Test-Path $storePath)) { continue }
  Get-ChildItem $storePath | ForEach-Object {
    $thumb = $_.Thumbprint
    if ($seen.ContainsKey($thumb)) { return }
    $seen[$thumb] = $true
    $b64 = [Convert]::ToBase64String($_.RawData, 'InsertLineBreaks')
    $pemBlocks.Add("-----BEGIN CERTIFICATE-----`n$b64`n-----END CERTIFICATE-----")
  }
}

$content = ($pemBlocks -join "`n") + "`n"
[System.IO.File]::WriteAllText($resolvedOut, $content, (New-Object System.Text.UTF8Encoding($false)))
Write-Output "Exported $($pemBlocks.Count) root certificates to: $resolvedOut"
