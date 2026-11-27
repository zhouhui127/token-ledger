// Token Ledger 桌面挂件（原生 WinForms，无边框圆角 / 鼠标穿透 / 贴右上角 / 不抢焦点 / 不占任务栏）
// 编译：scripts/build-widget.ps1（Windows 自带 csc，.NET Framework 4.x，C# 5 语法）
// 数据：http://127.0.0.1:7789/api/mini.txt（key=value 纯文本，免 JSON 依赖）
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

    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint a, uint b, ref RECT r, uint c);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] static extern bool ShellExecute(IntPtr h, string op, string file, string par, string dir, int show);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }

    readonly bool interactive;
    readonly float scale;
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
        BackColor = Color.FromArgb(28, 32, 28);   // 卡片底色；圆角由 Region 裁出（不用 TransparencyKey，避免抗锯齿文本出边纹）
        ClientSize = new Size((int)(300 * scale), (int)(132 * scale));
        Text = "Token Ledger Widget";   // 不可见标题，仅用于窗口查找/探针
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.SupportsTransparentBackColor, true);
        Region = RoundedRegion(ClientSize.Width, ClientSize.Height, (int)(16 * scale));
        Timer timer = new Timer();
        timer.Interval = 60000;
        timer.Tick += delegate { RefreshData(); Invalidate(); };
        timer.Start();
        Shown += delegate { ApplyStyles(); DockTopRight(); RefreshData(); };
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

    static Region RoundedRegion(int w, int h, int r)
    {
        GraphicsPath p = new GraphicsPath();
        int d = r * 2;
        p.AddArc(0, 0, d, d, 90, 180);
        p.AddArc(w - d, 0, d, d, 270, 180);
        p.AddArc(w - d, h - d, d, d, 0, 180);
        p.AddArc(0, h - d, d, d, 180, 180);
        p.CloseFigure();
        return new Region(p);
    }

    string Get(string k) { string v; return data.TryGetValue(k, out v) ? v : ""; }
    double GetD(string k) { double v; return double.TryParse(Get(k), out v) ? v : 0; }

    static string FmtTok(double n)
    {
        if (n >= 1e8) return (n / 1e8).ToString("N2") + " 亿";
        if (n >= 1e4) return (n / 1e4).ToString("N1") + " 万";
        return n.ToString("N0");
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
        g.Clear(BackColor);
        float s = scale;
        int w = ClientSize.Width, h = ClientSize.Height;

        // 卡片底
        RectangleF card = new RectangleF(1, 1, w - 2, h - 2);
        using (Pen pen = new Pen(Color.FromArgb(70, 255, 255, 255), Math.Max(1f, s)))
        {
            g.DrawPath(pen, RoundedPath(card, 15 * s));
        }

        Color ink = Color.FromArgb(233, 231, 223);
        Color muted = Color.FromArgb(160, 167, 155);
        Color faint = Color.FromArgb(113, 120, 110);

        using (Font fTitle = new Font("Segoe UI", 8.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("今日 token", fTitle, b, 14 * s, 9 * s);

        using (Font fDate = new Font("Segoe UI", 7.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(faint))
            g.DrawString(Get("date"), fDate, b, w - 62 * s, 10 * s);

        if (status.Length > 0)
        {
            using (Font fBig = new Font("Segoe UI", 17f, FontStyle.Bold))
            using (SolidBrush b = new SolidBrush(ink))
                g.DrawString(status, fBig, b, 14 * s, 38 * s);
            using (Font fTip = new Font("Segoe UI", 7.5f, FontStyle.Regular))
            using (SolidBrush b = new SolidBrush(faint))
                g.DrawString("打开主看板后自动恢复刷新", fTip, b, 14 * s, 92 * s);
            return;
        }

        double tokens = GetD("tokens");
        using (Font fBig = new Font("Segoe UI", 20f, FontStyle.Bold))
        using (SolidBrush b = new SolidBrush(ink))
            g.DrawString(FmtTok(tokens), fBig, b, 12 * s, 26 * s);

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
        using (Font fSmall = new Font("Segoe UI", 8f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(deltaCol))
            g.DrawString(deltaTxt, fSmall, b, 14 * s, 68 * s);

        // 四分迷你条
        double[] vals = { GetD("input"), GetD("cache"), GetD("write"), GetD("output") };
        Color[] cols = {
            Color.FromArgb(91, 132, 168), Color.FromArgb(168, 197, 184),
            Color.FromArgb(217, 164, 65), Color.FromArgb(47, 107, 90) };
        double tot = 0; foreach (double v in vals) tot += v;
        if (tot <= 0) tot = 1;
        float x = 14 * s, y = 90 * s, bw = w - 28 * s, bh = 7 * s;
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
        using (Font fSmall2 = new Font("Segoe UI", 8f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(muted))
            g.DrawString("费用 " + cost.ToString("C2"), fSmall2, b, 14 * s, 102 * s);

        using (Font fTiny = new Font("Segoe UI", 7.5f, FontStyle.Regular))
        using (SolidBrush b = new SolidBrush(faint))
            g.DrawString("更新 " + Get("time"), fTiny, b, w - 62 * s, 103 * s);
    }

    static GraphicsPath RoundedPath(RectangleF r, float radius)
    {
        GraphicsPath p = new GraphicsPath();
        float d = radius * 2;
        p.AddArc(r.X, r.Y, d, d, 90, 180);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 180);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 180);
        p.AddArc(r.X, r.Bottom - d, d, d, 180, 180);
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
