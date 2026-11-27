// Token Ledger 桌面挂件（原生 WinForms，无边框 / 鼠标穿透 / 贴右上角 / 不抢焦点 / 不占任务栏）
// 编译：scripts/build-widget.ps1（Windows 自带 csc，.NET Framework 4.x，C# 5 语法）
// 数据：http://127.0.0.1:7789/api/mini.txt（key=value 纯文本，免 JSON 依赖）
//   设置行 enabled / topmost / size 由服务端下发，挂件每 30s 自应用（改设置无需重启）
//
// 三档尺寸（统一宽 280，贴屏幕右缘成一列）：
//   small  280×132  今日概览：大数 + 环比 + 四分条 + 费用
//   medium 280×300  概览 + 图例 + 费用卡 + 24h 迷你图
//   large  280×460  medium 全部 + 大幅 24h 图 + Top 工具榜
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
    readonly Color ink = Color.FromArgb(233, 231, 223);
    readonly Color muted = Color.FromArgb(160, 167, 155);
    readonly Color faint = Color.FromArgb(113, 120, 110);
    readonly Color line = Color.FromArgb(38, 46, 40);
    readonly Color[] splitColors = {
        Color.FromArgb(91, 132, 168), Color.FromArgb(168, 197, 184),
        Color.FromArgb(217, 164, 65), Color.FromArgb(47, 107, 90) };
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
        string sz = Get("size");
        if (sz != "small" && sz != "medium" && sz != "large") sz = "small";
        if (sz != mode)
        {
            mode = sz;
            ClientSize = SizeFor(mode);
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
        float pad = mode == "small" ? 14 * s : 16 * s;

        double tokens = GetD("tokens");
        double delta = GetD("delta");
        double cost = GetD("exact") + GetD("est");
        double[] vals = { GetD("input"), GetD("cache"), GetD("write"), GetD("output") };
        double tot = 0; foreach (double v in vals) tot += v;
        if (tot <= 0) tot = 1;

        // ── 头部：标题 + 日期(+大窗带更新时间)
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

        // ── 大数字
        float bigSize = mode == "small" ? 20f : mode == "medium" ? 26f : 30f;
        float bigMaxW = mode == "small" ? 168 * s : w - pad * 2 - 26 * s;
        using (Font fBig = FitFont(g, FmtTok(tokens), bigMaxW, bigSize, FontStyle.Bold))
        using (SolidBrush b = new SolidBrush(ink))
            g.DrawString(FmtTok(tokens), fBig, b, pad, mode == "small" ? 22 * s : mode == "medium" ? 30 * s : 34 * s);

        // ── 环比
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
        float deltaY = mode == "medium" ? 74 * s : 82 * s;
        using (Font fSmall = FitFont(g, deltaTxt, mode == "small" ? 168 * s : w - pad * 2, mode == "small" ? 8f : 9.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(deltaCol))
        {
            if (mode == "small")
            {
                g.DrawString(deltaTxt, fSmall, b, pad, 52 * s);   // 大数下方（左列）
            }
            else
            {
                g.DrawString(deltaTxt, fSmall, b, pad, deltaY);
            }
        }

        // ── 四分占比条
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
            // 小窗右侧：近 5 小时曲线（左列为大数/环比/占比条）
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
            using (Pen pFrame = new Pen(Color.FromArgb(40, 60, 52), Math.Max(1f, s)))
                g.DrawLine(pFrame, cx0, cy1, cx1, cy1);
            using (Font fLab = new Font("Segoe UI", 7f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(faint))
                g.DrawString("近5小时", fLab, b, cx0, cy1 + 3 * s);   // 图下方，避免与日期重叠
            List<PointF> line = new List<PointF>();
            for (int i = 0; i < 5; i++)
            {
                float px = cx0 + (cx1 - cx0) * i / 4f;
                float py = cy1 - (float)(pts[i] / cmax) * (cy1 - cy0 - 4 * s);
                line.Add(new PointF(px, py));
            }
            // 面积填充 + 折线 + 端点
            if (line.Count == 5)
            {
                GraphicsPath area = new GraphicsPath();
                area.AddCurve(line.ToArray(), 0.5f);
                using (SolidBrush b = new SolidBrush(Color.FromArgb(38, 47, 107, 90)))
                    g.FillPath(b, area);
                using (Pen pLine = new Pen(Color.FromArgb(47, 107, 90), Math.Max(1.4f, s)))
                    g.DrawCurve(pLine, line.ToArray(), 0.5f);
                using (SolidBrush b = new SolidBrush(Color.FromArgb(47, 107, 90)))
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

        // ── 图例（2×2）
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

        // ── 费用卡（两行：金额 + 拆分）
        float divY = barY + barH + 48 * s;
        using (Pen p = new Pen(line, Math.Max(1f, s))) g.DrawLine(p, pad, divY, w - pad, divY);
        using (Font fC1 = FitFont(g, "费用 " + cost.ToString("C2"), w - pad * 2, mode == "medium" ? 11f : 13f, FontStyle.Bold))
        using (SolidBrush b = new SolidBrush(ink))
            g.DrawString("费用 " + cost.ToString("C2"), fC1, b, pad, divY + 10 * s);
        using (Font fC2 = FitFont(g, "精确 " + GetD("exact").ToString("C2") + " · 估算 " + GetD("est").ToString("C2"), w - pad * 2, 8.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("精确 " + GetD("exact").ToString("C2") + " · 估算 " + GetD("est").ToString("C2"), fC2, b, pad, divY + 30 * s);

        // ── 24 小时分布
        float chartLabelY = divY + 46 * s;
        using (Pen p = new Pen(line, Math.Max(1f, s))) g.DrawLine(p, pad, chartLabelY - 4 * s, w - pad, chartLabelY - 4 * s);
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
        using (Pen pBase = new Pen(Color.FromArgb(60, 90, 80), Math.Max(1f, s)))
            g.DrawLine(pBase, pad, chartTop + chartH, w - pad, chartTop + chartH);
        for (int hr = 0; hr < 24; hr++)
        {
            double v = 0;
            for (int i = 0; i < hours.Count; i++) if (hours[i].Key == hr) v = hours[i].Value;
            float bh = (float)(v / hmax * chartH);
            if (bh > 0)
            {
                using (SolidBrush b = new SolidBrush(hr == hmaxHour ? Color.FromArgb(120, 160, 205) : Color.FromArgb(70, 115, 155)))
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

        // ── 大窗：Top 工具榜
        float divY2 = chartTop + chartH + 18 * s;
        using (Pen p = new Pen(line, Math.Max(1f, s))) g.DrawLine(p, pad, divY2, w - pad, divY2);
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
            using (SolidBrush b = new SolidBrush(Color.FromArgb(34, 44, 38)))
                g.FillRectangle(b, barX, ry + 2 * s, barMax, 7 * s);
            float tw = (float)(tools[i].Value / tmax * barMax);
            using (SolidBrush b = new SolidBrush(Color.FromArgb(47, 107, 90)))
                g.FillRectangle(b, barX, ry + 2 * s, tw, 7 * s);
            using (Font fV = FitFont(g, FmtTok(tools[i].Value), 56 * s, 8.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(ink))
                g.DrawString(FmtTok(tools[i].Value), fV, b, w - pad - 52 * s, ry);
        }
    }

    protected override void OnMouseClick(MouseEventArgs e)
    {
        base.OnMouseClick(e);
        if (interactive)
            ShellExecute(Handle, "open", "http://127.0.0.1:7789/", "", "", 1);
    }
}
