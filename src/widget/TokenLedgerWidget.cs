// Token Ledger 桌面挂件（原生 WinForms：真圆角 + 角外透明 + 鼠标穿透 + 可拖动 + 不抢焦点）
// 编译：scripts/build-widget.ps1（Windows 自带 csc，.NET Framework 4.x，C# 5 语法）
// 数据：http://127.0.0.1:7789/api/mini.txt（key=value 纯文本，免 JSON 依赖）
//   设置行 enabled / topmost / size / posx / posy 由服务端下发，挂件每 30s 自应用（改设置无需重启）
//
// 透明实现：窗口形状交给 Win32 原生圆角区域 CreateRoundRectRgn（角外由 OS 裁掉 → 透明、无光晕）。
// 注：本机 CreateDIBSection 恒返回 0（逐像素 alpha 不可用），故卡片本体为实心而非半透明。
// GDI+ 圆弧角度以 3 点钟为 0°、顺时针递增：左上 180°、右上 270°、右下 0°、左下 90°（各扫 90°）
//
// 拖动实现（v1.9.0）：
//   卡片默认带 WS_EX_TRANSPARENT（鼠标穿透 → 收不到鼠标事件，无法直接拖）。
//   故卡片顶部画一条"抓手"（三个小点）；光标移入把手 → 运行时摘掉 WS_EX_TRANSPARENT（窗口变为可命中）
//   → 按下即可拖动整卡；拖完/移开 → 挂回 WS_EX_TRANSPARENT 恢复穿透。
//   实测（探针）：动态摘挂 WS_EX_TRANSPARENT 立即生效；透明父窗口的子窗口收不到鼠标（故用抓手而非子控件）。
//   位置回写服务端（POST /api/widget {posX,posY}）→ settings.widget 持久化 → 重启恢复；
//   服务端清空位置（dashboard 复位按钮）→ 挂件回到右上角默认位。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

internal static class Program
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main(string[] args)
    {
        SetProcessDPIAware();               // 无清单 exe → 生效（200% 下文字清晰、尺寸正确）
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool interactive = false;
        string shot = null;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--interactive") interactive = true;
            else if (args[i] == "--shot" && i + 1 < args.Length) shot = args[i + 1];
        }
        var form = new WidgetForm(interactive, shot);
        Application.Run(form);
    }
}

internal sealed class WidgetForm : Form
{
    const int GWL_EXSTYLE = -20;
    const int WS_EX_LAYERED = 0x00080000;
    const int WS_EX_TRANSPARENT = 0x00000020;   // 鼠标穿透
    const int WS_EX_TOOLWINDOW = 0x00000080;    // 不占任务栏/Alt-Tab
    const int WS_EX_NOACTIVATE = 0x08000000;     // 不抢焦点
    const int SWP_NOACTIVATE = 0x0010;
    const int SWP_NOSIZE = 0x0001;
    const int SWP_NOZORDER = 0x0004;
    const int SWP_NOMOVE = 0x0002;
    const int SWP_FRAMECHANGED = 0x0020;
    const uint SPI_GETWORKAREA = 0x0030;
    const int SM_XVIRTUALSCREEN = 76;
    const int SM_YVIRTUALSCREEN = 77;
    const int SM_CXVIRTUALSCREEN = 78;
    const int SM_CYVIRTUALSCREEN = 79;

    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }

    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int n);
    [DllImport("gdi32.dll")] static extern IntPtr CreateRoundRectRgn(int left, int top, int right, int bottom, int w, int h);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("user32.dll")] static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);
    [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint a, uint b, ref RECT r, uint c);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] static extern bool ShellExecute(IntPtr h, string op, string file, string par, string dir, int show);

    readonly bool interactive;
    readonly float scale;
    readonly Timer hoverTimer = new Timer();     // 60ms 轮询光标，判断是否悬停在把手上
    readonly Timer dataTimer = new Timer();     // 30s 拉数据 + 应用服务端设置

    bool inputLive;       // 卡片当前是否接受鼠标（穿透模式下仅悬停把手时为 true）
    bool overGrip;        // 光标在抓手上（画高亮）
    bool dragging;        // 正在拖动
    bool dragMoved;       // 本次按下确实移动过（区分单击开看板）
    bool dataOk;          // 最近一次拉数据成功
    Point dragCursor0;    // 按下时的屏幕坐标
    Point dragOrigin0;    // 按下时窗口左上角屏幕坐标
    int curPosX, curPosY; // 当前窗口左上角（屏幕物理像素）
    int lastPosSeq = -1;  // 已应用的服务端位置序号（变了才重新定位）

    readonly Color ink = Color.FromArgb(240, 233, 231, 223);
    readonly Color muted = Color.FromArgb(235, 160, 167, 155);
    readonly Color faint = Color.FromArgb(215, 113, 120, 110);
    readonly Color lineCol = Color.FromArgb(70, 38, 46, 40);
    readonly Color[] splitColors = {
        Color.FromArgb(245, 91, 132, 168), Color.FromArgb(245, 168, 197, 184),
        Color.FromArgb(245, 217, 164, 65), Color.FromArgb(245, 47, 107, 90) };
    readonly Dictionary<string, string> data = new Dictionary<string, string>();
    readonly List<KeyValuePair<int, double>> hours = new List<KeyValuePair<int, double>>();
    readonly List<KeyValuePair<string, double>> tools = new List<KeyValuePair<string, double>>();

    string status = "";
    string mode = "small";
    bool wantTopmost = true;
    readonly string shotPath;      // 非空 → 绘制后导出 PNG 并退出（用于生成文档截图）

    public WidgetForm(bool interactive, string shotPath)
    {
        this.interactive = interactive;
        this.shotPath = shotPath;
        scale = Math.Max(1f, GetDpiForSystem() / 96f);
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        ClientSize = SizeFor("small");
        Text = "Token Ledger Widget";
        BackColor = Color.FromArgb(26, 30, 26);
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint, true);

        dataTimer.Interval = 30000;
        dataTimer.Tick += delegate { RefreshData(); ApplySettings(); ApplyServerPosition(); Invalidate(); };
        dataTimer.Start();

        hoverTimer.Interval = 60;
        hoverTimer.Tick += delegate { HoverTick(); };
        hoverTimer.Start();

        Shown += delegate
        {
            ApplyStyles();
            ApplyRegion();
            RefreshData();
            ApplySettings();
            ApplyServerPosition();
            Invalidate();
            if (shotPath != null)
            {
                // 文档截图：分层窗口无法被屏幕截图捕获（CopyFromScreen/BitBlt 都只拿到后面的窗口）
                // → 直接用同一个 DrawContent 自绘到离屏位图导出，所见即所得
                try
                {
                    using (Bitmap bmp = new Bitmap(ClientSize.Width, ClientSize.Height))
                    {
                        using (Graphics g = Graphics.FromImage(bmp))
                        {
                            g.SmoothingMode = SmoothingMode.AntiAlias;
                            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
                            g.Clear(Color.FromArgb(26, 30, 26));
                            DrawContent(g, ClientSize.Width, ClientSize.Height);
                        }
                        bmp.Save(shotPath, System.Drawing.Imaging.ImageFormat.Png);
                    }
                }
                catch { }
                Close();
            }
        };
        FormClosed += delegate
        {
            dataTimer.Stop();
            hoverTimer.Stop();
        };
    }

    Size SizeFor(string m)
    {
        if (m == "large") return new Size((int)(280 * scale), (int)(460 * scale));
        if (m == "medium") return new Size((int)(280 * scale), (int)(300 * scale));
        return new Size((int)(280 * scale), (int)(132 * scale));
    }

    void ApplyStyles()
    {
        int style = GetWindowLong(Handle, GWL_EXSTYLE);
        style |= WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        if (!interactive) style |= WS_EX_TRANSPARENT;
        SetWindowLong(Handle, GWL_EXSTYLE, style);
        inputLive = interactive;
    }

    /// 窗口形状用 Win32 原生圆角区域（设备像素）：角外由 OS 裁掉 → 真正透明且无色键光晕
    void ApplyRegion()
    {
        int w = ClientSize.Width, h = ClientSize.Height;
        if (w <= 0 || h <= 0) return;
        int r = (int)(16 * scale);
        IntPtr hrgn = CreateRoundRectRgn(0, 0, w, h, r * 2, r * 2);
        if (hrgn == IntPtr.Zero) return;
        if (SetWindowRgn(Handle, hrgn, true) == 0) DeleteObject(hrgn);   // 成功后区域归系统所有
    }

    // ── 穿透 / 可交互切换 ──────────────────────────────────────────
    // WS_EX_TRANSPARENT 让窗口整体收不到鼠标事件；动态摘掉它即可"局部可拖"，移开再挂回。
    void SetInputLive(bool live)
    {
        if (interactive) { inputLive = true; return; }   // 可点版始终可交互
        int style = GetWindowLong(Handle, GWL_EXSTYLE);
        bool transparent = (style & WS_EX_TRANSPARENT) != 0;
        if (live == !transparent) { inputLive = live; return; }
        if (live) style &= ~WS_EX_TRANSPARENT; else style |= WS_EX_TRANSPARENT;
        SetWindowLong(Handle, GWL_EXSTYLE, style);
        SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        inputLive = live;
    }

    /// 抓手命中区（客户区坐标，设备像素）：卡片顶部中央三个小点
    RectangleF GripRect()
    {
        float s = scale;
        float w = 30 * s, h = 13 * s;
        return new RectangleF((ClientSize.Width - w) / 2f, 4 * s, w, h);
    }

    void HoverTick()
    {
        if (dragging) return;
        POINT p;
        if (!GetCursorPos(out p)) return;
        // 不用 ScreenToClient：本进程是 system-DPI-aware，GetCursorPos 与 ScreenToClient
        // 的坐标空间不一致（实测客户区坐标完全错位）→ 直接用窗口矩形（物理像素）自己换算
        RECT wr;
        if (!GetWindowRect(Handle, out wr)) return;
        int cx = p.X - wr.Left, cy = p.Y - wr.Top;
        bool over = GripRect().Contains(cx, cy);
        if (over != overGrip)
        {
            overGrip = over;
            Invalidate();
        }
        SetInputLive(over);
    }

    // ── 位置 ──────────────────────────────────────────────────────
    void DockTopRight()
    {
        RECT wa = new RECT();
        SystemParametersInfo(SPI_GETWORKAREA, 0, ref wa, 0);
        int x = wa.Right - ClientSize.Width - (int)(10 * scale);
        int y = wa.Top + (int)(10 * scale);
        MoveCardTo(x, y);
    }

    /// 移动卡片到指定屏幕坐标（物理像素），并记录当前位置
    void MoveCardTo(int x, int y)
    {
        x = ClampX(x);
        y = ClampY(y);
        SetWindowPos(Handle, new IntPtr(-1), x, y, ClientSize.Width, ClientSize.Height, SWP_NOACTIVATE);
        curPosX = x; curPosY = y;
    }

    int ClampX(int x)
    {
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        if (x < vx) x = vx;
        if (x + ClientSize.Width > vx + vw) x = vx + vw - ClientSize.Width;
        return x;
    }

    int ClampY(int y)
    {
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (y < vy) y = vy;
        if (y + ClientSize.Height > vy + vh) y = vy + vh - ClientSize.Height;
        return y;
    }

    /// 应用服务端下发的位置（靠 posSeq 判定：序号变了才重新定位，避免拖动后被旧值拉回）
    /// 规则：posSeq 只在"复位位置"时 +1。
    ///   · 首次（启动）→ 恢复服务端记录的位置（无记录则贴右上角）
    ///   · posSeq 变化 → 说明被复位 → 贴右上角
    ///   · 其余情况     → 不动（各挂件实例互不干扰，拖到哪就待在哪）
    void ApplyServerPosition()
    {
        if (!dataOk)
        {
            // 服务不可用：至少落到右上角，别停在 (0,0)
            if (lastPosSeq < 0) { lastPosSeq = 0; DockTopRight(); }
            return;
        }
        int seq;
        if (!int.TryParse(Get("posseq"), out seq)) seq = 0;
        bool first = lastPosSeq < 0;               // 启动后的第一次定位
        bool reset = !first && seq != lastPosSeq;  // 服务端下发了复位信号
        if (!first && !reset) return;
        lastPosSeq = seq;
        string sx = Get("posx"), sy = Get("posy");
        int x, y;
        if (!reset && sx.Length > 0 && sy.Length > 0 && int.TryParse(sx, out x) && int.TryParse(sy, out y))
            MoveCardTo(x, y);
        else
            DockTopRight();
    }

    /// 把新位置上报服务端（持久化到 settings.widget.posX/posY）
    void PostPosition(int x, int y)
    {
        try
        {
            string body = "{\"posX\":" + x + ",\"posY\":" + y + "}";
            byte[] data = Encoding.UTF8.GetBytes(body);
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:7789/api/widget");
            req.Method = "POST";
            req.ContentType = "application/json";
            req.ContentLength = data.Length;
            req.Timeout = 4000;
            using (Stream s = req.GetRequestStream()) s.Write(data, 0, data.Length);
            using (WebResponse resp = req.GetResponse()) { }
        }
        catch (Exception ex)
        {
            Log("post-fail " + ex.GetType().Name + ": " + ex.Message);
        }
    }

    /// 诊断日志（仅异常路径写入），落在 %TEMP%\tl-widget.log
    static void Log(string msg)
    {
        try
        {
            File.AppendAllText(Path.Combine(Path.GetTempPath(), "tl-widget.log"),
                DateTime.Now.ToString("HH:mm:ss.fff") + " " + msg + Environment.NewLine);
        }
        catch { }
    }

    /// 挂件位置换算说明（踩坑记录，勿删）：
    /// 本进程是 system-DPI-aware（SetProcessDPIAware），GetCursorPos / GetWindowRect 都是物理像素，
    /// 但 ScreenToClient 返回的却是另一套坐标空间（实测客户区坐标完全错位）。
    /// 故命中判定一律用「光标物理坐标 - 窗口物理矩形」自行换算，不用 ScreenToClient / e.Location。

    /// 服务端下发的开关/置顶/尺寸，自应用（无需重启）
    void ApplySettings()
    {
        if (Get("enabled") == "0") { Close(); return; }
        bool t = Get("topmost") != "0";
        if (t != wantTopmost) { wantTopmost = t; TopMost = t; }
        string sz = Get("size");
        if (sz != "small" && sz != "medium" && sz != "large") sz = "small";
        if (sz != mode)
        {
            mode = sz;
            ClientSize = SizeFor(mode);
            ApplyRegion();
            // 尺寸变了：保持当前左上角（用户拖过的位置不丢），必要时拉回屏幕内
            RECT cur; GetWindowRect(Handle, out cur);
            MoveCardTo(cur.Left, cur.Top);
        }
    }

    void RefreshData()
    {
        data.Clear();
        dataOk = false;
        try
        {
            string txt;
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:7789/api/mini.txt");
            req.Timeout = 4000;
            req.ReadWriteTimeout = 4000;
            using (WebResponse resp = req.GetResponse())
            using (StreamReader sr = new StreamReader(resp.GetResponseStream()))
            {
                txt = sr.ReadToEnd();
            }
            foreach (string line in txt.Split('\n'))
            {
                int i = line.IndexOf('=');
                if (i > 0) data[line.Substring(0, i).Trim()] = line.Substring(i + 1).Trim();
            }
            status = "";
            dataOk = true;
        }
        catch (Exception)
        {
            status = "服务未运行";
        }
        ParseList(hours, Get("hours"));
        ParseList(tools, Get("tools"));
    }

    static void ParseList(List<KeyValuePair<int, double>> hours, string csv)
    {
        hours.Clear();
        if (string.IsNullOrEmpty(csv)) return;
        foreach (string part in csv.Split(','))
        {
            string[] kv = part.Split(':');
            int h; double v;
            if (kv.Length == 2 && int.TryParse(kv[0], out h) && double.TryParse(kv[1], out v))
                hours.Add(new KeyValuePair<int, double>(h, v));
        }
    }

    static void ParseList(List<KeyValuePair<string, double>> tools, string csv)
    {
        tools.Clear();
        if (string.IsNullOrEmpty(csv)) return;
        foreach (string part in csv.Split(','))
        {
            string[] kv = part.Split(':');
            double v;
            if (kv.Length == 2 && double.TryParse(kv[1], out v))
                tools.Add(new KeyValuePair<string, double>(kv[0], v));
        }
    }

    string Get(string k) { string v; return data.TryGetValue(k, out v) ? v : ""; }
    double GetD(string k) { double v; return double.TryParse(Get(k), out v) ? v : 0; }

    static string FmtTok(double n)
    {
        if (n >= 1e8) return (n / 1e8).ToString("N2") + " 亿";
        if (n >= 1e4) return (n / 1e4).ToString("N1") + " 万";
        return n.ToString("N0");
    }

    static Font FitFont(Graphics g, string text, float maxWidth, float startPt, FontStyle style)
    {
        float pt = startPt;
        while (pt > 6f)
        {
            Font f = new Font("Segoe UI", pt, style);
            if (g.MeasureString(text, f).Width <= maxWidth) return f;
            f.Dispose();
            pt -= 0.5f;
        }
        return new Font("Segoe UI", 6f, style);
    }

    void DrawContent(Graphics g, int w, int h)
    {
        float s = scale;
        float pad = mode == "small" ? 14 * s : 16 * s;

        double tokens = GetD("tokens");
        double delta = GetD("delta");
        double cost = GetD("exact") + GetD("est");
        double[] vals = { GetD("input"), GetD("cache"), GetD("write"), GetD("output") };
        double tot = 0; foreach (double v in vals) tot += v;
        if (tot <= 0) tot = 1;

        // 卡片底（实心深色 + 圆角 + 细描边）
        RectangleF card = new RectangleF(1, 1, w - 2, h - 2);
        using (GraphicsPath p = RoundedPath(card, 16 * s))
        using (SolidBrush b = new SolidBrush(Color.FromArgb(255, 26, 30, 26)))
            g.FillPath(b, p);
        using (Pen pen = new Pen(Color.FromArgb(60, 255, 255, 255), Math.Max(1f, s)))
            g.DrawPath(pen, RoundedPath(card, 16 * s));

        using (Font fTitle = FitFont(g, "今日 token", w - pad * 2 - 90 * s, mode == "small" ? 8.5f : 10f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("今日 token", fTitle, b, pad, mode == "small" ? 9 * s : 12 * s);

        string dateTxt = Get("date") + (mode != "small" ? "  " + Get("time") : "");
        using (Font fDate = FitFont(g, dateTxt, 96 * s, mode == "small" ? 7.5f : 9f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(faint))
        {
            SizeF sz = g.MeasureString(dateTxt, fDate);
            g.DrawString(dateTxt, fDate, b, w - pad - sz.Width, mode == "small" ? 10 * s : 13 * s);
        }

        // 抓手：三个小点（悬停变亮）—— 提示"这里可以拖动"
        if (!interactive)
        {
            RectangleF grip = GripRect();
            float dy = grip.Top + grip.Height / 2f;
            using (SolidBrush b = new SolidBrush(overGrip ? ink : faint))
                for (int i = -1; i <= 1; i++)
                    g.FillEllipse(b, grip.X + grip.Width / 2f + i * 7 * s - 1.6f * s, dy - 1.6f * s, 3.2f * s, 3.2f * s);
        }

        if (status.Length > 0)
        {
            using (Font fBig = FitFont(g, status, w - pad * 2, 17f, FontStyle.Bold))
            using (SolidBrush b = new SolidBrush(ink))
                g.DrawString(status, fBig, b, pad, 38 * s);
            using (Font fTip = FitFont(g, "打开主看板后自动恢复刷新", w - pad * 2, 7.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(faint))
                g.DrawString("打开主看板后自动恢复刷新", fTip, b, pad, 92 * s);
            return;
        }

        float bigSize = mode == "small" ? 20f : mode == "medium" ? 26f : 30f;
        float bigMaxW = mode == "small" ? 168 * s : w - pad * 2 - 26 * s;
        using (Font fBig = FitFont(g, FmtTok(tokens), bigMaxW, bigSize, FontStyle.Bold))
        using (SolidBrush b = new SolidBrush(ink))
            g.DrawString(FmtTok(tokens), fBig, b, pad, mode == "small" ? 22 * s : mode == "medium" ? 30 * s : 34 * s);

        string deltaTxt;
        Color deltaCol;
        if (tokens > 0 && Get("delta").Length > 0)
        {
            bool up = delta >= 0;
            deltaCol = up ? Color.FromArgb(245, 210, 118, 96) : Color.FromArgb(245, 104, 178, 132);
            deltaTxt = (up ? "↑ " : "↓ ") + Math.Abs(delta * 100).ToString("0") + "% 较昨日";
        }
        else
        {
            deltaCol = muted;
            deltaTxt = "暂无用量（昨日 " + FmtTok(GetD("yest")) + "）";
        }
        using (Font fSmall = FitFont(g, deltaTxt, mode == "small" ? 168 * s : w - pad * 2, mode == "small" ? 8f : 9.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(deltaCol))
        {
            if (mode == "small") g.DrawString(deltaTxt, fSmall, b, pad, 52 * s);
            else g.DrawString(deltaTxt, fSmall, b, pad, mode == "medium" ? 74 * s : 82 * s);
        }

        float barY = mode == "small" ? 84 * s : mode == "medium" ? 92 * s : 100 * s;
        float barH = mode == "small" ? 7 * s : mode == "medium" ? 9 * s : 10 * s;
        float x = pad, bw = w - pad * 2;
        for (int i = 0; i < 4; i++)
        {
            double seg = vals[i] / tot * bw;
            if (seg > 0)
            {
                using (SolidBrush b = new SolidBrush(splitColors[i])) g.FillRectangle(b, x, barY, (float)seg, barH);
                x += (float)seg;
            }
        }

        if (mode == "small")
        {
            // 近 5 小时曲线（右侧）
            float cx0 = pad + 176 * s, cx1 = w - pad;
            float cy0 = 20 * s, cy1 = 72 * s;
            int nowHour = DateTime.Now.Hour;
            double[] pts = new double[5];
            for (int i = 0; i < 5; i++)
            {
                int hr = nowHour - 4 + i;
                double v = 0;
                for (int k = 0; k < hours.Count; k++) if (hours[k].Key == hr) v = hours[k].Value;
                pts[i] = v;
            }
            double cmax = 0.0001;
            for (int i = 0; i < 5; i++) if (pts[i] > cmax) cmax = pts[i];
            using (Pen pFrame = new Pen(Color.FromArgb(90, 60, 78, 68), Math.Max(1f, s)))
                g.DrawLine(pFrame, cx0, cy1, cx1, cy1);
            using (Font fLab = new Font("Segoe UI", 7f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(faint))
                g.DrawString("近5小时", fLab, b, cx0, cy1 + 3 * s);
            List<PointF> line = new List<PointF>();
            for (int i = 0; i < 5; i++)
            {
                float px = cx0 + (cx1 - cx0) * i / 4f;
                float py = cy1 - (float)(pts[i] / cmax) * (cy1 - cy0 - 4 * s);
                line.Add(new PointF(px, py));
            }
            if (line.Count == 5)
            {
                GraphicsPath area = new GraphicsPath();
                area.AddCurve(line.ToArray(), 0.5f);
                using (SolidBrush b = new SolidBrush(Color.FromArgb(70, 47, 107, 90)))
                    g.FillPath(b, area);
                using (Pen pLine = new Pen(Color.FromArgb(235, 47, 107, 90), Math.Max(1.4f, s)))
                    g.DrawCurve(pLine, line.ToArray(), 0.5f);
                using (SolidBrush b = new SolidBrush(Color.FromArgb(245, 47, 107, 90)))
                    g.FillEllipse(b, line[4].X - 2.5f * s, line[4].Y - 2.5f * s, 5 * s, 5 * s);
            }
            string costTxt = "费用 " + cost.ToString("C2");
            using (Font fC = FitFont(g, costTxt, w - pad * 2 - 80 * s, 8f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(muted))
                g.DrawString(costTxt, fC, b, pad, 104 * s);
            using (Font fU = new Font("Segoe UI", 7.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(faint))
            {
                string upd = "更新 " + Get("time");
                SizeF sz = g.MeasureString(upd, fU);
                g.DrawString(upd, fU, b, w - pad - sz.Width, 105 * s);
            }
            return;
        }

        // 中/大档：图例 + 费用卡 + 24h 图 (+ Top 工具)
        string[] names = { "新输入", "缓存读", "缓存写", "输出" };
        float legColW = (w - pad * 2) / 2f;
        using (Font fLg = new Font("Segoe UI", 8.5f, FontStyle.Regular))
        for (int i = 0; i < 4; i++)
        {
            float lx = pad + (i % 2) * legColW;
            float ly = barY + barH + (6 + (i / 2) * 18) * s;
            using (SolidBrush b = new SolidBrush(splitColors[i])) g.FillRectangle(b, lx, ly + 2 * s, 8 * s, 8 * s);
            using (SolidBrush b = new SolidBrush(muted))
                g.DrawString(names[i] + " " + FmtTok(vals[i]), fLg, b, lx + 12 * s, ly);
        }

        float divY = barY + barH + 48 * s;
        using (Pen p = new Pen(lineCol, Math.Max(1f, s))) g.DrawLine(p, pad, divY, w - pad, divY);
        using (Font fC1 = FitFont(g, "费用 " + cost.ToString("C2"), w - pad * 2, mode == "medium" ? 11f : 13f, FontStyle.Bold))
        using (SolidBrush b = new SolidBrush(ink))
            g.DrawString("费用 " + cost.ToString("C2"), fC1, b, pad, divY + 10 * s);
        using (Font fC2 = FitFont(g, "精确 " + GetD("exact").ToString("C2") + " · 估算 " + GetD("est").ToString("C2"), w - pad * 2, 8.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("精确 " + GetD("exact").ToString("C2") + " · 估算 " + GetD("est").ToString("C2"), fC2, b, pad, divY + 30 * s);

        float chartLabelY = divY + 46 * s;
        using (Pen p = new Pen(lineCol, Math.Max(1f, s))) g.DrawLine(p, pad, chartLabelY - 4 * s, w - pad, chartLabelY - 4 * s);
        using (Font fH = new Font("Segoe UI", 8.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("24 小时分布", fH, b, pad, chartLabelY + 8 * s);

        float chartTop = chartLabelY + 16 * s;
        float chartH = mode == "medium" ? 58 * s : 118 * s;
        float colW = (w - pad * 2) / 24f;
        double hmax = 1;
        int hmaxHour = -1;
        for (int i = 0; i < hours.Count; i++)
            if (hours[i].Value > hmax) { hmax = hours[i].Value; hmaxHour = hours[i].Key; }
        using (Pen pBase = new Pen(Color.FromArgb(80, 90, 80), Math.Max(1f, s)))
            g.DrawLine(pBase, pad, chartTop + chartH, w - pad, chartTop + chartH);
        for (int hr = 0; hr < 24; hr++)
        {
            double v = 0;
            for (int i = 0; i < hours.Count; i++) if (hours[i].Key == hr) v = hours[i].Value;
            float bh = (float)(v / hmax * chartH);
            if (bh > 0)
            {
                using (SolidBrush b = new SolidBrush(hr == hmaxHour ? Color.FromArgb(235, 120, 160, 205) : Color.FromArgb(210, 70, 115, 155)))
                    g.FillRectangle(b, pad + colW * hr + 1, chartTop + chartH - bh, Math.Max(2, colW - 2), bh);
            }
            if (hr % 4 == 0)
            {
                using (Font fX = new Font("Segoe UI", 7f, FontStyle.Regular))
                using (SolidBrush b = new SolidBrush(faint))
                    g.DrawString(hr.ToString(), fX, b, pad + colW * hr, chartTop + chartH + 3 * s);
            }
        }
        if (hmaxHour >= 0)
        {
            using (Font fPk = new Font("Segoe UI", 7.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(faint))
                g.DrawString("峰值 " + hmaxHour + "时", fPk, b, w - pad - 46 * s, chartLabelY + 8 * s);
        }

        if (mode == "medium") return;

        float divY2 = chartTop + chartH + 18 * s;
        using (Pen p = new Pen(lineCol, Math.Max(1f, s))) g.DrawLine(p, pad, divY2, w - pad, divY2);
        using (Font fT = new Font("Segoe UI", 8.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("Top 工具", fT, b, pad, divY2 + 12 * s);

        double tmax = 1;
        for (int i = 0; i < tools.Count; i++) if (tools[i].Value > tmax) tmax = tools[i].Value;
        float barX = pad + 86 * s;
        float barMax = w - pad - 58 * s - barX;
        for (int i = 0; i < tools.Count && i < 3; i++)
        {
            float ry = divY2 + 24 * s + i * 17 * s;
            string label = tools[i].Key == "claude-code" ? "Claude Code" : tools[i].Key == "workbuddy" ? "WorkBuddy" : tools[i].Key;
            using (Font fL = FitFont(g, label, 82 * s, 8.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(muted))
                g.DrawString(label, fL, b, pad, ry);
            using (SolidBrush b = new SolidBrush(Color.FromArgb(70, 34, 44, 38)))
                g.FillRectangle(b, barX, ry + 2 * s, barMax, 7 * s);
            float tw = (float)(tools[i].Value / tmax * barMax);
            using (SolidBrush b = new SolidBrush(Color.FromArgb(235, 47, 107, 90)))
                g.FillRectangle(b, barX, ry + 2 * s, tw, 7 * s);
            using (Font fV = FitFont(g, FmtTok(tools[i].Value), 56 * s, 8.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(ink))
                g.DrawString(FmtTok(tools[i].Value), fV, b, w - pad - 52 * s, ry);
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
        g.Clear(Color.FromArgb(26, 30, 26));
        DrawContent(g, ClientSize.Width, ClientSize.Height);
    }

    /// 圆角矩形路径：GDI+ 角度以 3 点钟方向为 0°、顺时针递增（y 向下）。
    /// 四个角依次：左上 180°→270°、右上 270°→360°、右下 0°→90°、左下 90°→180°。
    static GraphicsPath RoundedPath(RectangleF r, float radius)
    {
        GraphicsPath p = new GraphicsPath();
        float d = radius * 2;
        p.AddArc(r.X, r.Y, d, d, 180, 90);                 // 左上
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);         // 右上
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);   // 右下
        p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);          // 左下
        p.CloseFigure();
        return p;
    }

    // ── 鼠标交互 ─────────────────────────────────────────────────
    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (e.Button != MouseButtons.Left) return;
        // 穿透版只有把手上才可拖；可点版整卡可拖
        if (!interactive)
        {
            POINT hp;
            GetCursorPos(out hp);
            RECT wr;
            GetWindowRect(Handle, out wr);
            if (!GripRect().Contains(hp.X - wr.Left, hp.Y - wr.Top)) return;
        }
        dragging = true;
        dragMoved = false;
        POINT p;
        GetCursorPos(out p);
        dragCursor0 = new Point(p.X, p.Y);
        dragOrigin0 = new Point(curPosX, curPosY);
        Capture = true;
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        if (!dragging) return;
        POINT p;
        if (!GetCursorPos(out p)) return;
        int dx = p.X - dragCursor0.X, dy = p.Y - dragCursor0.Y;
        if (!dragMoved && (Math.Abs(dx) > 3 || Math.Abs(dy) > 3)) dragMoved = true;
        if (!dragMoved) return;
        MoveCardTo(dragOrigin0.X + dx, dragOrigin0.Y + dy);
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        base.OnMouseUp(e);
        if (!dragging) return;
        dragging = false;
        Capture = false;
        if (dragMoved) PostPosition(curPosX, curPosY);     // 位置持久化
        dragMoved = false;                                  // 复位放最后：WinForms 里 Click 先于 MouseUp 触发
        SetInputLive(overGrip);
    }

    protected override void OnMouseClick(MouseEventArgs e)
    {
        base.OnMouseClick(e);
        // 注意：WinForms 中 MouseClick 先于 MouseUp 触发 → 这里不能清 dragMoved（否则 MouseUp 判定不出"拖过"）
        if (dragMoved) return;                              // 拖过就不当点击
        if (interactive)
            ShellExecute(Handle, "open", "http://127.0.0.1:7789/", "", "", 1);
    }
}
