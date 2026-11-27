# 悬浮小窗定位与置顶：右上角 + 始终置顶 + 不抢焦点
# 标题匹配用纯 ASCII 片段 'Token Ledger Mini'（标题含中文，精确匹配对编码敏感）
# DPI：PowerShell 进程是 DPI-unaware（清单声明），SetProcessDPIAware 会失败，
#       因此按 GetDpiForWindow 的比例把虚拟化工作区换算成物理像素再用。
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class MiniWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int X, int Y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint a, uint b, ref RECT r, uint c);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static IntPtr FindByTitle(string marker) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      StringBuilder sb = new StringBuilder(512);
      GetWindowTextW(h, sb, 512);
      if (sb.ToString().Contains(marker)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static uint Dpi(IntPtr h) { return GetDpiForWindow(h); }
  public static void Restore(IntPtr h) { ShowWindow(h, 9); } // SW_RESTORE
}
'@

$W = 380
$H = 560
$MARGIN = 16
$hwnd = [MiniWin]::FindByTitle('Token Ledger Mini')
if ($hwnd -eq [IntPtr]::Zero) { Write-Output 'mini-window:not-found'; exit 0 }

[MiniWin]::Restore($hwnd) | Out-Null
Start-Sleep -Milliseconds 300

$scale = [MiniWin]::Dpi($hwnd) / 96.0
if ($scale -le 0) { $scale = 1 }
$rect = New-Object MiniWin+RECT
[MiniWin]::SystemParametersInfo(0x0030, 0, [ref]$rect, 0) | Out-Null  # SPI_GETWORKAREA（虚拟化）
$workRight = [int]($rect.Right * $scale)
$workTop = [int]($rect.Top * $scale)
$x = $workRight - $W - $MARGIN
$y = $workTop + $MARGIN
$TOPMOST = [IntPtr](-1)
$flags = 0x0010 -bor 0x0040   # SWP_NOACTIVATE | SWP_SHOWWINDOW
[MiniWin]::SetWindowPos($hwnd, $TOPMOST, $x, $y, $W, $H, $flags) | Out-Null
Write-Output "mini-window:positioned $x,$y ${W}x${H} topmost dpi-scale=$scale"
