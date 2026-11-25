# 外部覆写 Edge app 窗口 HICON 为品牌 64px 光栅。
# 根因: 200% DPI 下任务栏需 64 物理像素, Edge 供 32 小图光栅被最近邻放大=马赛克;
# favicon sizes / URL 版本号 / Explorer 缓存 / AUMID pin 均绕不开 → WM_SETICON 直供 64。
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class WinIcon {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr LoadImageW(IntPtr hInst, string path, uint type, int cx, int cy, uint flags);
  public static bool Apply(string title, string icoPath) {
    IntPtr hwnd = FindWindowW(null, title);
    if (hwnd == IntPtr.Zero) return false;
    IntPtr h64 = LoadImageW(IntPtr.Zero, icoPath, 1, 64, 64, 0x00000010 | 0x00008000);
    if (h64 == IntPtr.Zero) return false;
    SendMessage(hwnd, 0x0080, (IntPtr)1, h64); // ICON_BIG
    SendMessage(hwnd, 0x0080, (IntPtr)0, h64); // ICON_SMALL 也供 64, 任何缩放都是缩小=清晰
    return true;
  }
}
'@
$ico = Join-Path (Split-Path -Parent $PSScriptRoot) 'desktop\token-ledger-v2.ico'
$ok = $false
for ($i = 0; $i -lt 6 -and -not $ok; $i++) {
  $ok = [WinIcon]::Apply('Token Ledger · 本机 token 账本', $ico)
  if (-not $ok) { Start-Sleep -Seconds 1 }
}
if (-not $ok) {
  # 标题可能带后缀差异, 枚举兜底
  Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;
public class WinEnum {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  public static List<IntPtr> Find(string substr) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowTextW(h, sb, 512);
      if (sb.ToString().Contains(substr)) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@
  foreach ($h in [WinEnum]::Find('Token Ledger')) {
    $h64 = [WinIcon]::LoadImageW([IntPtr]::Zero, $ico, 1, 64, 64, 0x00000010 -bor 0x00008000)
    if ($h64 -ne [IntPtr]::Zero) {
      [WinIcon]::SendMessage($h, 0x0080, [IntPtr]1, $h64) | Out-Null
      [WinIcon]::SendMessage($h, 0x0080, [IntPtr]0, $h64) | Out-Null
      $ok = $true
    }
  }
}
Write-Output ("icon-set:" + $ok)