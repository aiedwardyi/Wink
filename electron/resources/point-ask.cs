using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using System.Windows.Forms;

sealed class PointAsk : Form {
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr window, uint flag);
    [DllImport("user32")] static extern IntPtr GetShellWindow();
    [DllImport("user32")] static extern IntPtr GetDesktopWindow();
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr window, out Edges rect);
    [DllImport("user32")] static extern bool GetWindowDisplayAffinity(IntPtr window, out uint affinity);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32")] static extern IntPtr MonitorFromPoint(Point point, uint flags);
    [DllImport("shcore")] static extern int GetDpiForMonitor(IntPtr monitor, int kind, out uint x, out uint y);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int length);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int length);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, int message, IntPtr w, string text);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int SendMessage(IntPtr window, int message, int w, int l);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int SendMessage(IntPtr window, int message, int w, [In, Out] char[] line);
    [DllImport("user32")] static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    struct Edges { public int Left, Top, Right, Bottom; }

    static IntPtr Target(Point spot) {
        IntPtr window = GetAncestor(WindowFromPoint(spot), 2);
        var type = new StringBuilder(256);
        if (window == IntPtr.Zero || window == GetDesktopWindow() || window == GetShellWindow() ||
            GetClassName(window, type, type.Capacity) == 0) return IntPtr.Zero;
        switch (type.ToString()) {
            case "Progman": case "WorkerW": case "Shell_TrayWnd": case "Shell_SecondaryTrayWnd":
                return IntPtr.Zero;
        }
        return window;
    }

    static Rectangle BoundsOf(IntPtr window) {
        Edges rect;
        return GetWindowRect(window, out rect)
            ? Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom) : Rectangle.Empty;
    }

    static string ReadSpot(IntPtr window, Point spot) {
        try {
            var point = new System.Windows.Point(spot.X, spot.Y);
            var item = AutomationElement.FromPoint(point);
            var parent = item;
            while (parent != null && parent.Current.NativeWindowHandle == 0)
                parent = TreeWalker.RawViewWalker.GetParent(parent);
            if (parent == null || GetAncestor(new IntPtr(parent.Current.NativeWindowHandle), 2) != window ||
                item.Current.IsPassword || parent.Current.IsPassword) return "";
            // The legacy UI Automation edit proxy takes focus when expanding a line.
            var type = item.Current.ClassName;
            if (type == "Edit" || type.StartsWith("WindowsForms10.EDIT.")) {
                var edit = new IntPtr(item.Current.NativeWindowHandle);
                if (!ScreenToClient(edit, ref spot)) return "";
                int index = SendMessage(edit, 0xd7, 0, (spot.Y << 16) | (spot.X & 65535));
                if (index == -1) return "";
                var buffer = new char[240];
                buffer[0] = (char)buffer.Length;
                int length = SendMessage(edit, 0xc4, index >> 16, buffer);
                return new string(buffer, 0, length).Trim();
            }
            object pattern;
            if (item.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) {
                var range = ((TextPattern)pattern).RangeFromPoint(point);
                range.ExpandToEnclosingUnit(TextUnit.Line);
                string line = range.GetText(240).Trim();
                if (line.Length > 0) return line;
            }
            var name = item.Current.Name;
            return name.Length <= 240 ? name : name.Substring(0, 240);
        } catch (Exception) {
            return "";
        }
    }

    // PrintWindow asks just this window to paint, even when another window covers it.
    static byte[] Picture(IntPtr window, uint process, Rectangle bounds, Point spot, float scale) {
        uint current, affinity;
        if (!bounds.Contains(spot) || (long)bounds.Width * bounds.Height > 40000000 ||
            (GetWindowDisplayAffinity(window, out affinity) && affinity != 0) ||
            GetWindowThreadProcessId(window, out current) == 0 || current != process || BoundsOf(window) != bounds) return null;
        using (var source = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(source)) {
                var dc = g.GetHdc();
                try {
                    if (!PrintWindow(window, dc, 2)) return null;
                } finally { g.ReleaseHdc(dc); }
            }
            if (GetWindowThreadProcessId(window, out current) == 0 || current != process || BoundsOf(window) != bounds) return null;
            float ratio = Math.Min(1, 1920f / Math.Max(bounds.Width, bounds.Height));
            int width = Math.Max(1, (int)Math.Round(bounds.Width * ratio));
            int height = Math.Max(1, (int)Math.Round(bounds.Height * ratio));
            using (var image = new Bitmap(width, height, PixelFormat.Format24bppRgb))
            using (var bytes = new MemoryStream()) {
                using (var g = Graphics.FromImage(image)) {
                    g.DrawImage(source, 0, 0, width, height);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    float x = (spot.X - bounds.Left) * (float)width / bounds.Width;
                    float y = (spot.Y - bounds.Top) * (float)height / bounds.Height;
                    // Keep the line of text through the click unobstructed.
                    float r = Math.Max(16, 24 * scale * ratio);
                    using (var outer = new Pen(Color.White, 6))
                    using (var ring = new Pen(Color.FromArgb(14, 130, 247), 3)) {
                        foreach (var pen in new[] { outer, ring }) {
                            pen.StartCap = pen.EndCap = LineCap.Round;
                            g.DrawArc(pen, x - r, y - r, r * 2, r * 2, 33, 114);
                            g.DrawArc(pen, x - r, y - r, r * 2, r * 2, 213, 114);
                        }
                    }
                }
                image.Save(bytes, ImageFormat.Png);
                return bytes.ToArray();
            }
        }
    }

    readonly TextBox input = new TextBox { BorderStyle = BorderStyle.None, MaxLength = 4096, Visible = false };
    readonly Dictionary<string, string> labels;
    Rectangle send, workArea;
    Point anchor;
    bool expanded;
    float scale;
    string title = "", text = "", status = "";
    byte[] picture;
    bool picking = true, waiting;

    public PointAsk(Dictionary<string, string> labels) {
        this.labels = labels;
        Text = labels["title"];
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        TopMost = true;
        KeyPreview = true;
        Cursor = Cursors.Cross;
        Bounds = SystemInformation.VirtualScreen;
        BackColor = input.BackColor = Color.FromArgb(238, 242, 248);
        Opacity = 0.01;
        input.ForeColor = Color.FromArgb(81, 82, 89);
        input.AccessibleName = Text;
        input.Cursor = Cursors.IBeam;
        Controls.Add(input);
        SendMessage(input.Handle, 0x1501, new IntPtr(1), labels["placeholder"]);
        input.TextChanged += delegate { if (!picking && expanded != (input.TextLength > 0)) SizeBox(); };
    }

    int Px(int n) { return (int)Math.Round(n * scale); }

    static int Place(int point, int length, int min, int max, int gap) {
        int start = point + gap + length <= max ? point + gap : point - gap - length;
        return Math.Max(min, Math.Min(start, max - length));
    }

    readonly GraphicsPath shape = new GraphicsPath();

    void OpenBox(Point spot, Rectangle area, float dpi) {
        scale = dpi;
        anchor = spot;
        workArea = area;
        DoubleBuffered = true;
        Cursor = Cursors.Default;
        Font = new Font("Segoe UI", Px(13), FontStyle.Regular, GraphicsUnit.Pixel);
        input.Font = new Font("Segoe UI", Px(16), FontStyle.Regular, GraphicsUnit.Pixel);
        SizeBox();
        input.Show();
        Opacity = 1;
        Show();
        Activate();
        input.Focus();
    }

    void SizeBox() {
        expanded = input.TextLength > 0 || status.Length > 0;
        int w = Math.Min(Px(expanded ? 475 : 312), workArea.Width), h = Px(expanded ? 100 : 46);
        int corner = expanded ? Px(41) : h;
        int left = Math.Max(workArea.Left, Math.Min(anchor.X - w / 3, workArea.Right - w));
        Bounds = new Rectangle(left, Place(anchor.Y, h, workArea.Top, workArea.Bottom, Px(12)), w, h);
        shape.Reset();
        shape.AddArc(0, 0, corner, corner, 180, 90);
        shape.AddArc(w - corner, 0, corner, corner, 270, 90);
        shape.AddArc(w - corner, h - corner, corner, corner, 0, 90);
        shape.AddArc(0, h - corner, corner, corner, 90, 90);
        shape.CloseFigure();
        Region = new Region(shape);
        send = new Rectangle(w - Px(39), h - Px(39), Px(32), Px(32));
        input.SetBounds(Px(36), expanded ? Px(40) : Px(12), w - Px(86), Px(24));
        Invalidate();
    }

    protected override async void OnMouseUp(MouseEventArgs e) {
        if (!picking) {
            if (expanded && send.Contains(e.Location) && e.Button == MouseButtons.Left) Submit();
            return;
        }
        if (e.Button != MouseButtons.Left && e.Button != MouseButtons.Right) return;
        var spot = PointToScreen(e.Location);
        Hide();
        picking = false;
        var window = Target(spot);
        uint process, dpi, y;
        var bounds = BoundsOf(window);
        if (window == IntPtr.Zero || GetWindowThreadProcessId(window, out process) == 0 || !bounds.Contains(spot)) {
            Close();
            return;
        }
        if (GetDpiForMonitor(MonitorFromPoint(spot, 2), 0, out dpi, out y) != 0) dpi = 96;
        var caption = new StringBuilder(256);
        GetWindowText(window, caption, caption.Capacity);
        title = caption.Length > 0 ? caption.ToString() : labels["untitled"];
        OpenBox(spot, Screen.FromPoint(spot).WorkingArea, dpi / 96f);
        var read = Task.Run(() => ReadSpot(window, spot));
        var capture = Task.Run(() => Picture(window, process, bounds, spot, scale));
        try {
            var result = await Task.WhenAny(capture, Task.Delay(4000)) == capture ? await capture : null;
            if (result != null && await Task.WhenAny(read, Task.Delay(1200)) == read) text = await read;
            picture = result;
        } catch (Exception) {
            picture = null;
        }
        if (IsDisposed) return;
        if (picture == null) {
            status = labels["captureError"];
            SizeBox();
            input.ReadOnly = true;
            Invalidate();
        } else if (waiting) {
            input.ReadOnly = false;
            Submit();
        }
    }

    protected override void OnKeyDown(KeyEventArgs e) {
        if (e.KeyCode == Keys.Escape) Close();
        if (e.KeyCode == Keys.Enter && !picking) Submit();
        e.SuppressKeyPress = e.KeyCode == Keys.Enter || e.KeyCode == Keys.Escape;
    }

    void Submit() {
        string question = input.Text.Trim();
        if (question.Length == 0 || input.ReadOnly) return;
        if (picture == null) {
            waiting = true;
            input.ReadOnly = true;
            status = labels["capturing"];
            Invalidate();
            return;
        }
        var header = new JavaScriptSerializer().Serialize(new { question, title, text });
        var bytes = Encoding.UTF8.GetBytes(header + "\n");
        using (var output = Console.OpenStandardOutput()) {
            output.Write(bytes, 0, bytes.Length);
            output.Write(picture, 0, picture.Length);
        }
        Close();
    }

    protected override void OnMouseMove(MouseEventArgs e) {
        if (!picking) Cursor = expanded && send.Contains(e.Location) ? Cursors.Hand : Cursors.Default;
    }

    protected override void OnPaint(PaintEventArgs e) {
        if (picking) return;
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var accent = Color.FromArgb(14, 130, 247);
        using (var edge = new Pen(Color.FromArgb(210, 221, 236), 2 * scale))
        using (var ring = new Pen(accent, 1.8f * scale))
        using (var fill = new SolidBrush(accent))
        using (var arrow = new Pen(Color.White, 2 * scale)) {
            g.DrawPath(edge, shape);
            int cy = Px(expanded ? 21 : 23);
            g.DrawEllipse(ring, Px(14), cy - Px(6), Px(12), Px(12));
            g.FillEllipse(fill, Px(18), cy - Px(2), Px(4), Px(4));
            if (!expanded) return;
            g.FillEllipse(fill, send);
            int x = send.Left + Px(16), y = send.Top + Px(16);
            arrow.StartCap = arrow.EndCap = LineCap.Round;
            arrow.LineJoin = LineJoin.Round;
            g.DrawLine(arrow, x, y + Px(7), x, y - Px(7));
            g.DrawLines(arrow, new [] { new Point(x - Px(6), y - Px(1)), new Point(x, y - Px(7)), new Point(x + Px(6), y - Px(1)) });
        }
        var flags = TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis | TextFormatFlags.VerticalCenter;
        var label = new Rectangle(Px(33), Px(9), send.Left - Px(40), Px(23));
        if (status.Length == 0) {
            var bot = labels["name"];
            var tag = new Rectangle(label.Location, new Size(Math.Min(Px(100), TextRenderer.MeasureText(g, bot, Font).Width), label.Height));
            TextRenderer.DrawText(g, bot, Font, tag, accent, flags);
            label.Width -= tag.Width + Px(6);
            label.X = tag.Right + Px(6);
        }
        TextRenderer.DrawText(g, status.Length > 0 ? status : title, Font, label, Color.FromArgb(88, 94, 116), flags);
    }

    [STAThread]
    static void Main() {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) Environment.Exit(1);
        Application.EnableVisualStyles();
        var pipe = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        var line = pipe.ReadLine();
        if (line == null) return;
        var labels = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(line);
        Task.Run(() => { pipe.ReadToEnd(); Environment.Exit(0); });
        Application.Run(new PointAsk(labels));
    }
}
