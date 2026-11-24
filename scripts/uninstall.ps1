# Token Ledger 卸载：停自启 + 删快捷方式（数据目录保留，手动删可选）
$scriptPath = $MyInvocation.MyCommand.Path
if (-not $scriptPath) { $scriptPath = Join-Path $PSScriptRoot 'uninstall.ps1' }
$app = Split-Path -Parent (Split-Path -Parent $scriptPath)
$installDir = Split-Path -Parent $app

$node = $null
$c = Get-Command node -ErrorAction SilentlyContinue
if ($c) { $node = $c.Source }
$portable = Join-Path $installDir 'node\node.exe'
if (-not $node -and (Test-Path $portable)) { $node = $portable }

if ($node) {
  & $node (Join-Path $app 'src\index.mjs') autostart off
} else {
  Remove-Item (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\TokenDashboardDaemon.vbs') -Force -ErrorAction SilentlyContinue
}

$ws = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
  $lnk = Join-Path $dir 'Token Ledger.lnk'
  if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Output "removed: $lnk" }
}
Write-Output '自启与快捷方式已移除。'
Write-Output "应用目录可手动删除: $installDir"
Write-Output "数据目录(用量库/设置)如不再需要可手动删除: $env:USERPROFILE\.token-dashboard"