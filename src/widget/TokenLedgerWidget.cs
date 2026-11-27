// Token Ledger 桌面挂件（原生 WinForms：真圆角 + 角外透明 + 鼠标穿透 + 贴右上角 + 不抢焦点）
// 编译：scripts/build-widget.ps1（Windows 自带 csc，.NET Framework 4.x，C# 5 语法）
// 数据：http://127.0.0.1:7789/api/mini.txt（key=value 纯文本，免 JSON 依赖）
//   设置行 enabled / topmost / size 由服务端下发，挂件每 30s 自应用（改设置无需重启）
//
// 透明实现：窗口形状交给 Win32 原生圆角区域 CreateRoundRectRgn（角外由 OS 裁掉 → 透明、无光晕）。
// 注：本机 CreateDIBSection 恒返回 0（逐像素 alpha 不可用），故卡片本体为实心而非半透明。
// GDI+ 圆弧角度以 3 点钟为 0°、顺时针递增：左上 180°、右上 270°、右下 0°、左下 90°（各扫 90°）
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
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
        foreach (string a in args)
        {
            if (a == "--interactive") interactive = true;
        }
        Application.Run(new WidgetForm(interactive));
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
    const uint SPI_GETWORKAREA = 0x0030;

    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("gdi32.dll")] static extern IntPtr CreateRoundRectRgn(int left, int top, int right, int bottom, int w, int h);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("user32.dll")] static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);
    [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint a, uint b, ref RECT r, uint c);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] static extern bool ShellExecute(IntPtr h, string op, string file, string par, string dir, int show);

    readonly bool interactive;
    readonly float scale;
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


    public WidgetForm(bool interactive)
    {
        this.interactive = interactive;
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

        Timer timer = new Timer();
        timer.Interval = 30000;
        timer.Tick += delegate { RefreshData(); ApplySettings(); Invalidate(); };
        timer.Start();
        Shown += delegate
        {
            ApplyStyles();
            ApplyRegion();
            DockTopRight();
            RefreshData();
            ApplySettings();
            Invalidate();
        };
        FormClosed += delegate
        {
            timer.Stop();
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

    void DockTopRight()
    {
        RECT wa = new RECT();
        SystemParametersInfo(SPI_GETWORKAREA, 0, ref wa, 0);
        int x = wa.Right - ClientSize.Width - (int)(10 * scale);
        int y = wa.Top + (int)(10 * scale);
        SetWindowPos(Handle, new IntPtr(-1), x, y, ClientSize.Width, ClientSize.Height, SWP_NOACTIVATE);
    }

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
            DockTopRight();
        }
    }


    void RefreshData()
    {
        data.Clear();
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

    /// 内容绘制（画在托管 ARGB 位图上；圆角卡片半透明 → 直通 alpha）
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

        // 卡片底（半透明深色 + 圆角 + 细描边）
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

    /// 绘制 → 预乘 alpha → 写 DIB → UpdateLayeredWindow

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
        g.Clear(Color.FromArgb(26, 30, 26));
        DrawContent(g, ClientSize.Width, ClientSize.Height);
        try
        {
            using (Bitmap shot = new Bitmap(ClientSize.Width, ClientSize.Height))
            {
                DrawToBitmap(shot, new Rectangle(0, 0, ClientSize.Width, ClientSize.Height));
                shot.Save(Path.Combine(Path.GetTempPath(), "tl-widget-paint.png"), System.Drawing.Imaging.ImageFormat.Png);
            }
        }
        catch { }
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

    protected override void OnMouseClick(MouseEventArgs e)
    {
        base.OnMouseClick(e);
        if (interactive)
            ShellExecute(Handle, "open", "http://127.0.0.1:7789/", "", "", 1);
    }
}
