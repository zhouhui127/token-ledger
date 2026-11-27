# 编译桌面挂件 exe（Windows 自带 csc / .NET Framework 4.x，无外部依赖）
# 产物：desktop/token-ledger-widget.exe
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$src = Join-Path $repo 'src\widget\TokenLedgerWidget.cs'
$out = Join-Path $repo 'desktop\token-ledger-widget.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
  $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path $csc)) { Write-Output 'widget-build:csc-missing'; exit 0 }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $out) | Out-Null
& $csc /nologo /target:winexe /optimize+ /out:"$out" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "$src"
if ($LASTEXITCODE -eq 0) {
  Write-Output "widget-build:ok $out"
} else {
  Write-Output "widget-build:failed code=$LASTEXITCODE"
}
