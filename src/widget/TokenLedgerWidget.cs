// Token Ledger 桌面挂件（原生 WinForms，无边框 / 鼠标穿透 / 贴右上角 / 不抢焦点 / 不占任务栏）
// 编译：scripts/build-widget.ps1（Windows 自带 csc，.NET Framework 4.x，C# 5 语法）
// 数据：http://127.0.0.1:7789/api/mini.txt（key=value 纯文本，免 JSON 依赖）
//   设置行 enabled / topmost / size 由服务端下发，挂件每分钟自应用（改设置无需重启）
//
// 渲染：实心不透明卡片（早期用 TransparencyKey 圆角，缺口=透明区透出后窗，已改实心）
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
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
    [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint a, uint b, ref RECT r, uint c);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] static extern bool ShellExecute(IntPtr h, string op, string file, string par, string dir, int show);

    readonly bool interactive;
    readonly float scale;
    readonly Color cardBg = Color.FromArgb(28, 32, 28);
    readonly Dictionary<string, string> data = new Dictionary<string, string>();
    readonly List<KeyValuePair<int, double>> hours = new List<KeyValuePair<int, double>>();
    readonly List<KeyValuePair<string, double>> tools = new List<KeyValuePair<string, double>>();
    string status = "";
    bool big = false;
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
        ClientSize = SizeFor(false);
        Text = "Token Ledger Widget";   // 不可见标题，仅用于窗口查找/探针
        BackColor = cardBg;            // 实心卡片：背景不外露，视觉上无缺口
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint, true);

        Timer timer = new Timer();
        timer.Interval = 30000;        // 30s 一次：数据刷新 + 设置生效
        timer.Tick += delegate { RefreshData(); ApplySettings(); Invalidate(); };
        timer.Start();
        Shown += delegate { ApplyStyles(); DockTopRight(); RefreshData(); ApplySettings(); Invalidate(); };
        FormClosed += delegate { timer.Stop(); };
    }

    Size SizeFor(bool large)
    {
        // 大窗 = 竖版长方形（窄而高）
        return large ? new Size((int)(280 * scale), (int)(400 * scale)) : new Size((int)(300 * scale), (int)(132 * scale));
    }

    void ApplyStyles()
    {
        int style = GetWindowLong(Handle, GWL_EXSTYLE);
        style |= WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        if (!interactive) style |= WS_EX_TRANSPARENT;   // 穿透版：鼠标事件穿透
        SetWindowLong(Handle, GWL_EXSTYLE, style);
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
        bool b = Get("size") == "large";
        if (b != big)
        {
            big = b;
            ClientSize = SizeFor(big);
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

    /// 文字宽度自适应：超出可用宽度就逐级缩字号，绝不溢出卡片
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

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
        g.Clear(cardBg);
        float s = scale;
        int w = ClientSize.Width, h = ClientSize.Height;
        float pad = big ? 16 * s : 14 * s;

        Color ink = Color.FromArgb(233, 231, 223);
        Color muted = Color.FromArgb(160, 167, 155);
        Color faint = Color.FromArgb(113, 120, 110);

        using (Font fTitle = FitFont(g, "今日 token", w - pad * 2 - 90 * s, big ? 10f : 8.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("今日 token", fTitle, b, pad, big ? 12 * s : 9 * s);

        string dateTxt = Get("date");
        using (Font fDate = FitFont(g, dateTxt, 86 * s, big ? 9f : 7.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(faint))
        {
            SizeF sz = g.MeasureString(dateTxt, fDate);
            g.DrawString(dateTxt, fDate, b, w - pad - sz.Width, big ? 13 * s : 10 * s);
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

        double tokens = GetD("tokens");
        double delta = GetD("delta");
        double cost = GetD("exact") + GetD("est");

        using (Font fBig = FitFont(g, FmtTok(tokens), w - pad * 2 - 30 * s, big ? 30f : 20f, FontStyle.Bold))
        using (SolidBrush b = new SolidBrush(ink))
            g.DrawString(FmtTok(tokens), fBig, b, pad, big ? 30 * s : 26 * s);

        string deltaTxt;
        Color deltaCol;
        if (tokens > 0 && Get("delta").Length > 0)
        {
            bool up = delta >= 0;
            deltaCol = up ? Color.FromArgb(200, 110, 88) : Color.FromArgb(96, 168, 124);
            deltaTxt = (up ? "↑ " : "↓ ") + Math.Abs(delta * 100).ToString("0") + "% 较昨日";
        }
        else
        {
            deltaCol = muted;
            deltaTxt = "暂无用量（昨日 " + FmtTok(GetD("yest")) + "）";
        }
        using (Font fSmall = FitFont(g, deltaTxt, w - pad * 2, big ? 9.5f : 8f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(deltaCol))
            g.DrawString(deltaTxt, fSmall, b, pad, big ? 76 * s : 68 * s);

        // 四分占比条
        double[] vals = { GetD("input"), GetD("cache"), GetD("write"), GetD("output") };
        Color[] cols = {
            Color.FromArgb(91, 132, 168), Color.FromArgb(168, 197, 184),
            Color.FromArgb(217, 164, 65), Color.FromArgb(47, 107, 90) };
        double tot = 0; foreach (double v in vals) tot += v;
        if (tot <= 0) tot = 1;
        float barY = big ? 96 * s : 90 * s;
        float barH = big ? 9 * s : 7 * s;
        float x = pad, bw = w - pad * 2;
        for (int i = 0; i < 4; i++)
        {
            double seg = vals[i] / tot * bw;
            if (seg > 0)
            {
                using (SolidBrush b = new SolidBrush(cols[i])) g.FillRectangle(b, x, barY, (float)seg, barH);
                x += (float)seg;
            }
        }

        if (big)
        {
            // 图例：窄宽度 → 两列两行
            string[] names = { "新输入", "缓存读", "缓存写", "输出" };
            float legColW = (w - pad * 2) / 2f;
            using (Font fLg = new Font("Segoe UI", 8.5f, FontStyle.Regular))
            for (int i = 0; i < 4; i++)
            {
                float lx = pad + (i % 2) * legColW;
                float ly = barY + barH + (6 + (i / 2) * 18) * s;
                using (SolidBrush b = new SolidBrush(cols[i])) g.FillRectangle(b, lx, ly + 2 * s, 8 * s, 8 * s);
                using (SolidBrush b = new SolidBrush(muted))
                    g.DrawString(names[i] + " " + FmtTok(vals[i]), fLg, b, lx + 12 * s, ly);
            }
            // 费用拆分
            string costTxt = "费用 " + cost.ToString("C2") + "（精确 " + GetD("exact").ToString("C2") + " · 估算 " + GetD("est").ToString("C2") + "）";
            using (Font fC = FitFont(g, costTxt, w - pad * 2 - 90 * s, 9.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(muted))
                g.DrawString(costTxt, fC, b, pad, barY + barH + 48 * s);
            using (Font fT = new Font("Segoe UI", 8f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(faint))
                g.DrawString("更新 " + Get("time"), fT, b, w - pad - 62 * s, barY + barH + 49 * s);

            // 24 小时分布
            float chartTop = barY + barH + 76 * s;
            float chartH = 120 * s;
            using (Font fH = new Font("Segoe UI", 8.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(muted))
                g.DrawString("24 小时分布", fH, b, pad, chartTop - 4 * s);
            double hmax = 1;
            for (int i = 0; i < hours.Count; i++) if (hours[i].Value > hmax) hmax = hours[i].Value;
            float colW = (w - pad * 2) / 24f;
            for (int hr = 0; hr < 24; hr++)
            {
                double v = 0;
                for (int i = 0; i < hours.Count; i++) if (hours[i].Key == hr) v = hours[i].Value;
                float bh = (float)(v / hmax * chartH);
                if (bh > 0)
                {
                    using (SolidBrush b = new SolidBrush(Color.FromArgb(90, 130, 168)))
                        g.FillRectangle(b, pad + colW * hr + 1, chartTop + chartH - bh, colW - 2, bh);
                }
                if (hr % 4 == 0)
                {
                    using (Font fX = new Font("Segoe UI", 7.5f, FontStyle.Regular))
                    using (SolidBrush b = new SolidBrush(faint))
                        g.DrawString(hr.ToString(), fX, b, pad + colW * hr, chartTop + chartH + 2 * s);
                }
            }

            // Top 工具
            float ty = chartTop + chartH + 22 * s;
            double tmax = 1;
            for (int i = 0; i < tools.Count; i++) if (tools[i].Value > tmax) tmax = tools[i].Value;
            for (int i = 0; i < tools.Count && i < 3; i++)
            {
                float ry = ty + i * 17 * s;
                string label = tools[i].Key == "claude-code" ? "Claude Code" : tools[i].Key == "workbuddy" ? "WorkBuddy" : tools[i].Key;
                using (Font fT2 = new Font("Segoe UI", 8.5f, FontStyle.Regular))
                using (SolidBrush b = new SolidBrush(muted))
                    g.DrawString(label, fT2, b, pad, ry);
                using (SolidBrush b = new SolidBrush(Color.FromArgb(40, 60, 52)))
                    g.FillRectangle(b, pad + 88 * s, ry + 2 * s, (w - pad * 2 - 160 * s), 8 * s);
                float tw = (float)(tools[i].Value / tmax * (w - pad * 2 - 160 * s));
                using (SolidBrush b = new SolidBrush(Color.FromArgb(47, 107, 90)))
                    g.FillRectangle(b, pad + 88 * s, ry + 2 * s, tw, 8 * s);
                using (Font fT3 = new Font("Segoe UI", 8.5f, FontStyle.Regular))
                using (SolidBrush b = new SolidBrush(ink))
                    g.DrawString(FmtTok(tools[i].Value), fT3, b, w - pad - 56 * s, ry);
            }
        }
        else
        {
            string costTxt = "费用 " + cost.ToString("C2");
            using (Font fSmall2 = FitFont(g, costTxt, w - pad * 2 - 88 * s, 8f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(muted))
                g.DrawString(costTxt, fSmall2, b, pad, 102 * s);

            string upd = "更新 " + Get("time");
            using (Font fTiny = FitFont(g, upd, 86 * s, 7.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(faint))
            {
                SizeF sz = g.MeasureString(upd, fTiny);
                g.DrawString(upd, fTiny, b, w - pad - sz.Width, 103 * s);
            }
        }
    }

    protected override void OnMouseClick(MouseEventArgs e)
    {
        base.OnMouseClick(e);
        if (interactive)
            ShellExecute(Handle, "open", "http://127.0.0.1:7789/", "", "", 1);
    }
}
