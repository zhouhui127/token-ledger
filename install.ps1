# Token Ledger 一键安装（朋友双击 install.cmd 触发）
# 流程：检测/下载便携 Node -> 复制应用到 %LOCALAPPDATA%\TokenLedger\app -> 快捷方式 -> 自启 -> 开窗
param([string]$InstallDir = "$env:LOCALAPPDATA\TokenLedger")

$ErrorActionPreference = 'Stop'
$scriptPath = $MyInvocation.MyCommand.Path
if (-not $scriptPath) { $scriptPath = Join-Path $PSScriptRoot 'install.ps1' }
$src = Split-Path -Parent $scriptPath

Write-Output '== Token Ledger 安装 =='

# 1) Node >= 22 检测，否则下载便携版（npmmirror，国内友好）
$node = $null
$c = Get-Command node -ErrorAction SilentlyContinue
if ($c) {
  try {
    $major = & $c.Source -e 'console.log(process.versions.node.split(".")[0])'
    if ([int]$major -ge 22) { $node = $c.Source }
  } catch {
    $node = $null
  }
}
if (-not $node) {
  $nodeDir = Join-Path $InstallDir 'node'
  $node = Join-Path $nodeDir 'node.exe'
  if (-not (Test-Path $node)) {
    Write-Output '未检测到 Node >= 22，下载便携 Node v24.18.0（约 30MB，npmmirror）...'
    $zip = Join-Path $env:TEMP 'node-v24.18.0-win-x64.zip'
    Invoke-WebRequest -Uri 'https://registry.npmmirror.com/-/binary/node/v24.18.0/node-v24.18.0-win-x64.zip' -OutFile $zip -UseBasicParsing
    New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null
    Expand-Archive -Path $zip -DestinationPath $nodeDir -Force
    $inner = Join-Path $nodeDir 'node-v24.18.0-win-x64'
    if (Test-Path $inner) {
      Get-ChildItem $inner | Move-Item -Destination $nodeDir -Force
      Remove-Item $inner -Recurse -Force
    }
    Remove-Item $zip -Force
  }
  Write-Output "便携 Node: $node"
} else {
  Write-Output "系统 Node: $node"
}

# 2) 复制应用到固定目录（解压目录之后可删）
$app = Join-Path $InstallDir 'app'
New-Item -ItemType Directory -Force -Path $app | Out-Null
Copy-Item -Path (Join-Path $src '*') -Destination $app -Recurse -Force
Write-Output "应用目录: $app"

# 3) 快捷方式（用选定的 node）
& powershell -NoProfile -File (Join-Path $app 'scripts\install-shortcut.ps1') -nodeExe $node

# 4) 升级场景：停旧 web 与旧守护，否则 autostart/launch 见"已在跑"会跳过、旧代码继续服务
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'index\.mjs web' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
& $node (Join-Path $app 'src\index.mjs') autostart off | Out-Null

# 5) 开机自启 + 立即开窗（新代码）
& $node (Join-Path $app 'src\index.mjs') autostart on
& $node (Join-Path $app 'scripts\launch.mjs')

Write-Output ''
Write-Output '安装完成。桌面 / 开始菜单的 Token Ledger 图标即可打开。'
Write-Output "数据目录: $env:USERPROFILE\.token-dashboard（仅本机，不上传）"
Write-Output "卸载: 运行 $app\scripts\uninstall.ps1"