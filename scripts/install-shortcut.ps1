# 创建桌面 + 开始菜单快捷方式（wscript 隐藏控制台启动 launch.mjs）
param([string]$nodeExe = '')
$scriptPath = $MyInvocation.MyCommand.Path
if (-not $scriptPath) { $scriptPath = Join-Path $PSScriptRoot 'install-shortcut.ps1' }
$repo = Split-Path -Parent (Split-Path -Parent $scriptPath)
$node = if ($nodeExe) { $nodeExe } else { (Get-Command node).Source }
$desktopDir = Join-Path $repo 'desktop'
New-Item -ItemType Directory -Force -Path $desktopDir | Out-Null
$vbs = Join-Path $desktopDir 'launch.vbs'
$ico = Join-Path $desktopDir 'token-ledger-v2.ico'

$vbsContent = @(
  'Set sh = CreateObject("WScript.Shell")',
  "sh.CurrentDirectory = `"$repo`"",
  ('sh.Run """' + $node + '"" ""' + $repo + '\scripts\launch.mjs""", 0, False'),
  ''
) -join "`r`n"
Set-Content -Path $vbs -Value $vbsContent -Encoding ASCII

$ws = New-Object -ComObject WScript.Shell

# app-mode 窗口快捷方式（供 launch.mjs 经 explorer 委托开窗）
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$browserExe = if (Test-Path $edge) { $edge } elseif (Test-Path $chrome) { $chrome } else { $null }
if ($browserExe) {
  $appLnk = $ws.CreateShortcut((Join-Path $desktopDir 'app-window.lnk'))
  $appLnk.TargetPath = $browserExe
  $appLnk.Arguments = '--app=http://127.0.0.1:7789 --window-size=1440,960'
  $appLnk.WorkingDirectory = $repo
  if (Test-Path $ico) { $appLnk.IconLocation = "$ico,0" }
  $appLnk.Save()
  Write-Output "app-window lnk: $(Join-Path $desktopDir 'app-window.lnk')"
}

$targets = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('Programs')
)
foreach ($dir in $targets) {
  $lnk = $ws.CreateShortcut((Join-Path $dir 'Token Ledger.lnk'))
  $lnk.TargetPath = 'wscript.exe'
  $lnk.Arguments = "`"$vbs`""
  $lnk.WorkingDirectory = $repo
  if (Test-Path $ico) { $lnk.IconLocation = "$ico,0" }
  $lnk.Description = '本机 AI 工具 token 账本'
  $lnk.Save()
  Write-Output "shortcut: $(Join-Path $dir 'Token Ledger.lnk')"
}