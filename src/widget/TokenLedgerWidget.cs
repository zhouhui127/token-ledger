// Token Ledger 桌面挂件（原生 WinForms，无边框圆角 / 鼠标穿透 / 贴右上角 / 不抢焦点 / 不占任务栏）
// 编译：scripts/build-widget.ps1（Windows 自带 csc，.NET Framework 4.x，C# 5 语法）
// 数据：http://127.0.0.1:7789/api/mini.txt（key=value 纯文本，免 JSON 依赖）
//
// 渲染：TransparencyKey 色键透明 + 自绘圆角卡片
//   不用 Form.Region 裁剪（200% DPI 下 Region 与客户区坐标空间错位会切出斜边缺口），
//   不用 UpdateLayeredWindow（alpha 通道在 GDI+ / DIB 组合下易出黑块），
//   卡片是画上去的不透明圆角矩形，圆角外的键色被透明化 → 无裁剪伪影、无文字色边。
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
    readonly Color key = Color.FromArgb(1, 0, 254);   // 保留常量（不再用于透明键）
    readonly Color cardBg = Color.FromArgb(28, 32, 28);
    readonly Dictionary<string, string> data = new Dictionary<string, string>();
    string status = "";

    public WidgetForm(bool interactive)
    {
        this.interactive = interactive;
        scale = Math.Max(1f, GetDpiForSystem() / 96f);
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        ClientSize = new Size((int)(300 * scale), (int)(132 * scale));
        Text = "Token Ledger Widget";   // 不可见标题，仅用于窗口查找/探针
        BackColor = cardBg;      // 不透明实心卡片：背景不外露，视觉上无缺口
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint, true);

        Timer timer = new Timer();
        timer.Interval = 60000;
        timer.Tick += delegate { RefreshData(); Invalidate(); };
        timer.Start();
        Shown += delegate { ApplyStyles(); DockTopRight(); RefreshData(); Invalidate(); };
        FormClosed += delegate { timer.Stop(); };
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
        g.Clear(cardBg);                               // 实心卡片
        float s = scale;
        int w = ClientSize.Width, h = ClientSize.Height;
        float pad = 14 * s;

        // 卡片：实心（圆角无法在二进制透明下实现，故用实心矩形，视觉干净无缺口）
        using (SolidBrush b = new SolidBrush(cardBg))
            g.FillRectangle(b, 0, 0, w, h);
        using (Pen pen = new Pen(Color.FromArgb(45, 255, 255, 255), Math.Max(1f, s)))
        {
            g.DrawLine(pen, 0, 0, w - 1, 0);
            g.DrawLine(pen, 0, h - 1, w - 1, h - 1);
        }

        Color ink = Color.FromArgb(233, 231, 223);
        Color muted = Color.FromArgb(160, 167, 155);
        Color faint = Color.FromArgb(113, 120, 110);

        using (Font fTitle = FitFont(g, "今日 token", w - pad * 2 - 80 * s, 8.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("今日 token", fTitle, b, pad, 9 * s);

        string dateTxt = Get("date");
        using (Font fDate = FitFont(g, dateTxt, 76 * s, 7.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(faint))
        {
            SizeF sz = g.MeasureString(dateTxt, fDate);
            g.DrawString(dateTxt, fDate, b, w - pad - sz.Width, 10 * s);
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
        string bigTxt = FmtTok(tokens);
        using (Font fBig = FitFont(g, bigTxt, w - pad * 2 - 30 * s, 20f, FontStyle.Bold))
        using (SolidBrush b = new SolidBrush(ink))
            g.DrawString(bigTxt, fBig, b, pad, 26 * s);

        double delta = GetD("delta");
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
        using (Font fSmall = FitFont(g, deltaTxt, w - pad * 2, 8f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(deltaCol))
            g.DrawString(deltaTxt, fSmall, b, pad, 68 * s);

        double[] vals = { GetD("input"), GetD("cache"), GetD("write"), GetD("output") };
        Color[] cols = {
            Color.FromArgb(91, 132, 168), Color.FromArgb(168, 197, 184),
            Color.FromArgb(217, 164, 65), Color.FromArgb(47, 107, 90) };
        double tot = 0; foreach (double v in vals) tot += v;
        if (tot <= 0) tot = 1;
        float x = pad, y = 90 * s, bw = w - pad * 2, bh = 7 * s;
        for (int i = 0; i < 4; i++)
        {
            double seg = vals[i] / tot * bw;
            if (seg > 0)
            {
                using (SolidBrush b = new SolidBrush(cols[i])) g.FillRectangle(b, x, y, (float)seg, bh);
                x += (float)seg;
            }
        }

        double cost = GetD("exact") + GetD("est");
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

    static GraphicsPath RoundedPath(RectangleF r, float radius)
    {
        GraphicsPath p = new GraphicsPath();
        float d = radius * 2;
        p.AddArc(r.X, r.Y, d, d, 90, 90);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        p.AddArc(r.X, r.Bottom - d, d, d, 180, 90);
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
