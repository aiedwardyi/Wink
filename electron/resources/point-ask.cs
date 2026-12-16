using Accessibility;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using System.Windows.Forms;

sealed class PointAsk : NativeWindow {
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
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
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int SendMessage(IntPtr window, int message, int w, int l);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int SendMessage(IntPtr window, int message, int w, [In, Out] char[] line);
    [DllImport("user32")] static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    struct Edges { public int Left, Top, Right, Bottom; }

    [DllImport("user32")] static extern IntPtr GetTopWindow(IntPtr window);
    [DllImport("user32")] static extern IntPtr GetWindow(IntPtr window, int cmd);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32")] static extern IntPtr ChildWindowFromPointEx(IntPtr window, Point pt, int skip);
    [DllImport("user32")] static extern bool AllowSetForegroundWindow(uint pid);
    [DllImport("user32")] static extern bool RegisterHotKey(IntPtr window, int id, int modifiers, int key);
    [DllImport("user32")] static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32")] static extern IntPtr SetCursor(IntPtr cursor);
    [DllImport("user32")] static extern bool GetCursorPos(out Point point);
    [DllImport("user32")] static extern bool PostMessage(IntPtr window, int msg, int w, int l);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, int flags);
    [DllImport("user32")] static extern bool ShowWindow(IntPtr window, int cmd);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr window, int attr, out int value, int size);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr window, int attr, out Edges value, int size);
    [DllImport("dwmapi")] static extern int DwmFlush();
    [DllImport("ntdll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, [Out] IntPtr[] info, int size, out int written);
    [DllImport("oleacc")] static extern int AccessibleObjectFromWindow(IntPtr window, uint id, ref Guid iid, out IAccessible item);

    delegate void WinEvent(IntPtr hook, int code, IntPtr window, int obj, int child, int thread, int time);
    [DllImport("user32")] static extern IntPtr SetWinEventHook(int first, int last, IntPtr module, WinEvent callback, int pid, int thread, int flags);
    [DllImport("user32")] static extern bool UnhookWinEvent(IntPtr hook);

    const int Located = 0x8001, Frame = 0x8002, Clear = 0x8003, End = 0x8004;
    const int Popup = unchecked((int)0x80000000), ToolTopmost = 0x88;
    static readonly uint self = (uint)Process.GetCurrentProcess().Id;
    static readonly uint parent = ParentProcess();

    static uint ParentProcess() {
        var info = new IntPtr[6];
        int written;
        return NtQueryInformationProcess(new IntPtr(-1), 0, info, IntPtr.Size * info.Length, out written) == 0
            ? (uint)info[5].ToInt64() : 0;
    }

    sealed class Hit {
        public Point Spot;
        public IntPtr Window;
        public uint Process;
        public Rectangle Bounds, Rect;
        public string Name = "", App = "";
        public Bitmap Icon;
        public bool Password, Loading, Unit, CellValue;
    }

    static Hit Target(Point spot) {
        // Walk the z-order below the picker without ever uncovering a live click target.
        for (var w = GetTopWindow(IntPtr.Zero); w != IntPtr.Zero; w = GetWindow(w, 2)) {
            uint pid;
            int cloaked;
            if (!IsWindowVisible(w) || IsIconic(w) || GetWindowThreadProcessId(w, out pid) == 0 || pid == self ||
                (GetWindowLong(w, -20) & 0x20) != 0) continue;
            var bounds = BoundsOf(w);
            if (!bounds.Contains(spot) || (DwmGetWindowAttribute(w, 14, out cloaked, 4) == 0 && cloaked != 0)) continue;
            var type = new StringBuilder(256);
            if (w == GetDesktopWindow() || w == GetShellWindow() || pid == parent ||
                GetClassName(w, type, type.Capacity) == 0) break;
            switch (type.ToString()) {
                case "Progman": case "WorkerW": case "Shell_TrayWnd": case "Shell_SecondaryTrayWnd": return null;
            }
            return new Hit { Spot = spot, Window = w, Process = pid, Bounds = bounds, Rect = bounds };
        }
        return null;
    }

    static Rectangle BoundsOf(IntPtr window) {
        Edges rect;
        // A top-level window's own rectangle also covers its invisible resize border.
        return DwmGetWindowAttribute(window, 9, out rect, 16) == 0 || GetWindowRect(window, out rect)
            ? Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom) : Rectangle.Empty;
    }

    static string Short(string text) {
        text = (text ?? "").Trim().Replace('\r', ' ').Replace('\n', ' ');
        return text.Length > 240 ? text.Substring(0, 240) : text;
    }

    static bool Useful(Hit hit, Rectangle r) {
        return r.Contains(hit.Spot) && r.Width > 2 && r.Height > 2 &&
            (long)r.Width * r.Height <= 0.8 * hit.Bounds.Width * hit.Bounds.Height;
    }

    static IntPtr ControlAt(Hit hit) {
        var w = hit.Window;
        for (;;) {
            var point = hit.Spot;
            if (!ScreenToClient(w, ref point)) return w;
            var child = ChildWindowFromPointEx(w, point, 1);
            if (child == w || child == IntPtr.Zero) return w;
            w = child;
        }
    }

    static void AccessibleHit(Hit hit, IntPtr control) {
        var iid = typeof(IAccessible).GUID;
        IAccessible item;
        if (AccessibleObjectFromWindow(control, 0xfffffffc, ref iid, out item) != 0 || item == null) return;
        int id = 0;
        for (int depth = 0; depth < 24; depth++) {
            var child = item.accHitTest(hit.Spot.X, hit.Spot.Y);
            var next = child as IAccessible;
            if (child is int && (int)child > 0) {
                id = (int)child;
                next = item.get_accChild(id) as IAccessible;
            }
            if (next == null || next == item) break;
            item = next;
            id = 0;
        }
        // A text run inside a cell or a message belongs to the whole item.
        for (int depth = 0; depth < 8 && item != null; depth++) {
            int x, y, w, h;
            item.accLocation(out x, out y, out w, out h, id);
            var r = Rectangle.Intersect(hit.Bounds, new Rectangle(x, y, w, h));
            var role = (AccessibleRole)Convert.ToInt32(item.get_accRole(id));
            bool unit = role == AccessibleRole.Cell || role == AccessibleRole.ListItem ||
                role == AccessibleRole.PushButton || role == AccessibleRole.Link || role == AccessibleRole.OutlineItem;
            if ((Convert.ToInt32(item.get_accState(id)) & (int)AccessibleStates.Protected) != 0) {
                hit.Password = true;
                hit.Name = "";
                if (Useful(hit, r)) hit.Rect = r;
                return;
            }
            // Reading the document label enables lazy accessibility providers.
            if (hit.Rect == hit.Bounds && (role == AccessibleRole.Document || role == AccessibleRole.Pane)) item.get_accName(id);
            if (role == AccessibleRole.Document && hit.Rect == hit.Bounds && (w == 0 || h == 0)) {
                hit.Loading = true;
                return;
            }
            if (Useful(hit, r) && (hit.Rect == hit.Bounds || unit)) {
                hit.Rect = r;
                string name = Short(item.get_accName(id));
                if (name.Length != 0) hit.Name = name;
                if (role == AccessibleRole.Cell) {
                    string value = Short(item.get_accValue(id));
                    if (value.Length != 0) { hit.Name = value; hit.CellValue = true; }
                }
                if (unit || role == AccessibleRole.Text) { hit.Unit = true; return; }
            }
            if (role == AccessibleRole.Window || role == AccessibleRole.Document ||
                (role == AccessibleRole.Pane && hit.Rect == hit.Bounds)) return;
            if (id == 0) item = item.accParent as IAccessible;
            id = 0;
        }
    }

    static void AutomationHit(Hit hit, IntPtr control) {
        var item = AutomationElement.FromHandle(control);
        if (item.Current.IsPassword) { hit.Password = true; return; }
        var request = new CacheRequest();
        request.Add(AutomationElement.BoundingRectangleProperty);
        request.Add(AutomationElement.IsPasswordProperty);
        request.Add(AutomationElement.ControlTypeProperty);
        request.Add(AutomationElement.ClassNameProperty);
        using (request.Activate()) {
            for (int depth = 0; depth < 24 && item != null; depth++) {
                var children = item.FindAll(TreeScope.Children, Condition.TrueCondition);
                item = null;
                // The first child can be a rendering surface covering the entire content tree.
                for (int i = 0; i < children.Count; i++) {
                    var child = children[i];
                    var b = child.Cached.BoundingRectangle;
                    if (!b.Contains(hit.Spot.X, hit.Spot.Y) || child.Cached.ClassName == "Intermediate D3D Window") continue;
                    var r = Rectangle.Intersect(hit.Bounds, Rectangle.FromLTRB((int)b.Left, (int)b.Top, (int)b.Right, (int)b.Bottom));
                    if (Useful(hit, r)) hit.Rect = r;
                    if (child.Cached.IsPassword) { hit.Name = ""; hit.Password = true; return; }
                    if (hit.Rect == r) {
                        hit.Name = Short(child.Current.Name);
                        var type = child.Cached.ControlType;
                        if (type == ControlType.Button || type == ControlType.ListItem ||
                            (type == ControlType.DataItem && hit.Name.Length != 0)) {
                            hit.Unit = true;
                            return;
                        }
                    }
                    item = child;
                    break;
                }
            }
        }
    }

    static void Locate(Hit hit) {
        var control = ControlAt(hit);
        var bounds = BoundsOf(control);
        if (!Useful(hit, bounds)) control = hit.Window;
        try { AccessibleHit(hit, control); } catch (Exception) {}
        if (hit.Password || hit.Loading || hit.Rect != hit.Bounds) return;
        try { AutomationHit(hit, control); } catch (Exception) {}
        if (hit.Rect == hit.Bounds && Useful(hit, bounds)) hit.Rect = bounds;
    }

    static string ReadSpot(Hit hit) {
        var window = hit.Window;
        var spot = hit.Spot;
        try {
            var point = new System.Windows.Point(spot.X, spot.Y);
            var item = AutomationElement.FromPoint(point);
            var parent = item;
            while (parent != null && parent.Current.NativeWindowHandle == 0) {
                if (parent.Current.IsPassword) return "";
                parent = TreeWalker.RawViewWalker.GetParent(parent);
            }
            if (parent == null || parent.Current.IsPassword ||
                GetAncestor(new IntPtr(parent.Current.NativeWindowHandle), 2) != window) return "";
            if (hit.CellValue) return hit.Name;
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
            return Short(item.Current.Name);
        } catch (Exception) {
            return "";
        }
    }

    // Keeps every bot color readable on light and dark windows.
    static Color Contrast(Color c) {
        return 0.299 * c.R + 0.587 * c.G + 0.114 * c.B > 160 ? Color.FromArgb(28, 30, 35) : Color.White;
    }

    static byte[] Png(Image image) {
        using (var bytes = new MemoryStream()) {
            image.Save(bytes, ImageFormat.Png);
            return bytes.ToArray();
        }
    }

    // PrintWindow asks just this window to paint, even when another window covers it.
    static byte[] Picture(IntPtr window, uint process, Rectangle bounds, Point spot, float scale, Color accent) {
        uint current, affinity;
        Edges frame;
        if (!bounds.Contains(spot) || (long)bounds.Width * bounds.Height > 40000000 || !GetWindowRect(window, out frame) ||
            (GetWindowDisplayAffinity(window, out affinity) && affinity != 0) ||
            GetWindowThreadProcessId(window, out current) == 0 || current != process || BoundsOf(window) != bounds) return null;
        using (var source = new Bitmap(frame.Right - frame.Left, frame.Bottom - frame.Top, PixelFormat.Format24bppRgb)) {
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
            using (var image = new Bitmap(width, height, PixelFormat.Format24bppRgb)) {
                using (var g = Graphics.FromImage(image)) {
                    g.DrawImage(source, new Rectangle(0, 0, width, height), bounds.X - frame.Left, bounds.Y - frame.Top,
                        bounds.Width, bounds.Height, GraphicsUnit.Pixel);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    float x = (spot.X - bounds.Left) * (float)width / bounds.Width;
                    float y = (spot.Y - bounds.Top) * (float)height / bounds.Height;
                    // Keep the line of text through the click unobstructed.
                    float r = Math.Max(16, 24 * scale * ratio);
                    using (var outer = new Pen(Contrast(accent), 6))
                    using (var ring = new Pen(accent, 3)) {
                        foreach (var pen in new[] { outer, ring }) {
                            pen.StartCap = pen.EndCap = LineCap.Round;
                            g.DrawArc(pen, x - r, y - r, r * 2, r * 2, 33, 114);
                            g.DrawArc(pen, x - r, y - r, r * 2, r * 2, 213, 114);
                        }
                    }
                }
                return Png(image);
            }
        }
    }

    [DllImport("user32")] static extern bool UpdateLayeredWindow(IntPtr window, IntPtr screen, ref Point point, ref Size size,
        IntPtr dc, ref Point origin, int key, ref int blend, int flags);
    [DllImport("gdi32")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32")] static extern IntPtr SelectObject(IntPtr dc, IntPtr bitmap);
    [DllImport("gdi32")] static extern bool DeleteObject(IntPtr bitmap);
    [DllImport("gdi32")] static extern bool DeleteDC(IntPtr dc);

    sealed class Layer : NativeWindow {
        readonly IntPtr above;
        public Layer(IntPtr above) {
            this.above = above;
            // Per-pixel alpha, click-through, never activated.
            CreateHandle(new CreateParams { Style = Popup, ExStyle = ToolTopmost | 0x08080020 });
        }

        public void Paint(Rectangle bounds, Action<Graphics> draw, byte alpha) {
            using (var image = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppPArgb)) {
                using (var g = Graphics.FromImage(image)) {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                    g.TranslateTransform(-bounds.X, -bounds.Y);
                    draw(g);
                }
                var dc = CreateCompatibleDC(IntPtr.Zero);
                var bitmap = image.GetHbitmap(Color.FromArgb(0));
                var old = SelectObject(dc, bitmap);
                try {
                    var origin = Point.Empty;
                    var point = bounds.Location;
                    var size = bounds.Size;
                    int blend = 0x01000000 | alpha << 16;
                    UpdateLayeredWindow(Handle, IntPtr.Zero, ref point, ref size, dc, ref origin, 0, ref blend, 2);
                    if (!IsWindowVisible(Handle)) SetWindowPos(Handle, above, 0, 0, 0, 0, 0x53);
                } finally {
                    SelectObject(dc, old);
                    DeleteObject(bitmap);
                    DeleteDC(dc);
                }
            }
        }

        public void Move(Point point) {
            SetWindowPos(Handle, IntPtr.Zero, point.X, point.Y, 0, 0, 0x15);
        }
    }

    static GraphicsPath Round(Rectangle r, int radius) {
        var path = new GraphicsPath();
        int d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
        path.AddArc(r.Left, r.Top, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Top, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.Left, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    int Px(int n) { return (int)Math.Round(n * scale); }

    void Pill(Graphics g, Rectangle r, int radius, Color color) {
        var shadow = r;
        shadow.Offset(0, Px(2));
        for (int i = Px(8); i >= 0; i--) {
            int alpha = (int)Math.Round(13 / scale * Math.Exp(-i / (4 * scale)));
            using (var path = Round(Rectangle.Inflate(shadow, i, i), radius + i))
            using (var brush = new SolidBrush(Color.FromArgb(alpha, 23, 32, 51))) g.FillPath(brush, path);
        }
        using (var path = Round(r, radius))
        using (var brush = new SolidBrush(color)) g.FillPath(brush, path);
    }

    static int Measure(string text, Font font) {
        using (var image = new Bitmap(1, 1))
        using (var g = Graphics.FromImage(image)) {
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
            return (int)Math.Ceiling(g.MeasureString(text, font).Width) + 1;
        }
    }

    static void Label(Graphics g, string text, Font font, Rectangle r, Brush ink, bool center = false) {
        using (var format = new StringFormat { FormatFlags = StringFormatFlags.NoWrap, LineAlignment = StringAlignment.Center,
            Alignment = center ? StringAlignment.Center : StringAlignment.Near, Trimming = StringTrimming.EllipsisCharacter }) g.DrawString(text, font, ink, r, format);
    }

    readonly Layer pointer = new Layer(new IntPtr(-1)), focus;
    readonly Dictionary<string, string> labels;
    readonly Color accent, contrast;
    Font medium, regular, small;
    float scale;
    Rectangle area, arrow, tag;
    Point cursor;
    bool picked, fading, scheduled, closing;
    Hit selected;
    Rectangle shown, from;
    readonly Stopwatch motion = new Stopwatch();

    void DrawPointer(Point point, byte alpha) {
        int pad = Px(10);
        var bounds = new Rectangle(point.X - pad, point.Y - pad, Px(40), Px(40));
        tag.Location = new Point(point.X + Px(14), point.Y + Px(17));
        if (tag.Right > area.Right) tag.X = point.X - tag.Width - Px(5);
        if (tag.Bottom > area.Bottom) tag.Y = point.Y - tag.Height - Px(5);
        if (!picked) bounds = Rectangle.Union(bounds, Rectangle.Inflate(tag, pad, pad));
        arrow = bounds;
        pointer.Paint(bounds, g => {
            if (!picked) {
                Pill(g, tag, tag.Height / 2, accent);
                var label = tag;
                label.Inflate(-Px(5), 0);
                using (var ink = new SolidBrush(contrast)) Label(g, labels["name"], small, label, ink, true);
            }
            g.TranslateTransform(point.X, point.Y);
            g.ScaleTransform(scale, scale);
            using (var path = new GraphicsPath())
            using (var edge = new Pen(contrast, 2.3f) { LineJoin = LineJoin.Round })
            using (var ink = new SolidBrush(accent)) {
                path.AddPolygon(new[] { new PointF(0, 0), new PointF(18, 5), new PointF(8, 8), new PointF(5, 18) });
                g.DrawPath(edge, path);
                g.FillPath(ink, path);
            }
        }, alpha);
    }

    bool ScaleAt(Point point) {
        uint dpi, y;
        if (GetDpiForMonitor(MonitorFromPoint(point, 2), 0, out dpi, out y) != 0) dpi = 96;
        var work = Screen.FromPoint(point).WorkingArea;
        bool resize = area != work || scale != dpi / 96f;
        if (resize) {
            area = work;
            scale = dpi / 96f;
            if (small != null) { small.Dispose(); regular.Dispose(); medium.Dispose(); }
            small = new Font("Segoe UI", 12 * scale, FontStyle.Regular, GraphicsUnit.Pixel);
            regular = new Font("Segoe UI", 14 * scale, FontStyle.Regular, GraphicsUnit.Pixel);
            medium = new Font("Segoe UI Semibold", 14 * scale, FontStyle.Regular, GraphicsUnit.Pixel);
            tag.Size = new Size(Math.Min(Px(180), Measure(labels["name"], small) + Px(11)), Px(20));
        }
        return resize;
    }

    void Track(Point point) {
        if (ScaleAt(point) || picked || tag.X != cursor.X + Px(14) || tag.Y != cursor.Y + Px(17) ||
            point.X + Px(14) + tag.Width > area.Right || point.Y + Px(17) + tag.Height > area.Bottom) {
            DrawPointer(point, 255);
        } else {
            arrow.Offset(point.X - cursor.X, point.Y - cursor.Y);
            tag.Offset(point.X - cursor.X, point.Y - cursor.Y);
            pointer.Move(arrow.Location);
        }
        cursor = point;
    }

    void Highlight(Rectangle r, byte alpha) {
        shown = r;
        int app = Math.Min(Px(145), Measure(selected.App, medium));
        int detail = Math.Min(Px(168), Measure(selected.Name, regular));
        int w = app + detail + Px(38), h = Px(31), gap = Px(6);
        int x = Math.Max(area.Left + gap, Math.Min(r.Left, area.Right - w - gap));
        int y = r.Top - h - gap;
        if (y < area.Top) y = Math.Min(r.Bottom + gap, area.Bottom - h - gap);
        var chip = new Rectangle(x, y, w, h);
        var bounds = Rectangle.Inflate(Rectangle.Union(chip, r), Px(12), Px(12));
        focus.Paint(bounds, g => {
            using (var path = Round(r, Px(4)))
            using (var fill = new SolidBrush(Color.FromArgb(36, accent)))
            using (var rim = new Pen(Color.FromArgb(110, contrast), 3f * scale))
            using (var edge = new Pen(accent, 1.25f * scale)) {
                g.FillPath(fill, path);
                g.DrawPath(rim, path);
                g.DrawPath(edge, path);
            }
            Pill(g, chip, Px(10), Color.White);
            var icon = new Rectangle(x + Px(6), y + Px(5), Px(21), Px(21));
            if (selected.Icon == null) g.DrawIcon(SystemIcons.Application, icon);
            else g.DrawImage(selected.Icon, icon);
            x += Px(30);
            using (var ink = new SolidBrush(Color.FromArgb(28, 30, 35)))
                Label(g, selected.App, medium, new Rectangle(x, y, app, h), ink);
            using (var gray = new SolidBrush(Color.FromArgb(93, 97, 105)))
                Label(g, selected.Name, regular, new Rectangle(x + app, y, detail, h), gray);
        }, alpha);
    }

    sealed class Request {
        public Point Point;
        public Hit Result;
    }

    readonly WinEvent loaded;
    readonly IntPtr hook;
    readonly AutoResetEvent move = new AutoResetEvent(false);
    volatile Request pending, complete;

    void LookUp() {
        Hit last = null;
        for (;;) {
            move.WaitOne();
            var request = pending;
            if (request == null) return;
            var hit = Target(request.Point);
            if (hit != null) {
                if (last == null || last.Process != hit.Process) {
                    try {
                        using (var process = Process.GetProcessById((int)hit.Process)) {
                            hit.App = process.ProcessName;
                            var file = process.MainModule;
                            var description = Short(file.FileVersionInfo.FileDescription);
                            if (description.Length > 0) hit.App = description;
                            using (var icon = Icon.ExtractAssociatedIcon(file.FileName)) hit.Icon = icon.ToBitmap();
                        }
                    } catch (Exception) {}
                    last = hit;
                }
                hit.App = last.App;
                hit.Icon = last.Icon;
                Locate(hit);
            }
            if (hit != null && hit.Loading && hook != IntPtr.Zero) continue;
            if (pending != request && (hit == null || !hit.Unit)) continue;
            request.Result = hit;
            complete = request;
            PostMessage(Handle, Located, 0, 0);
        }
    }

    void MoveTo(Point point) {
        if (pending != null && point == cursor) return;
        Track(point);
        pending = new Request { Point = point };
        move.Set();
    }

    void Glide() {
        var request = complete;
        if (picked || request == null) return;
        var next = request.Result;
        if (pending != request) {
            // A moving pointer may still be inside the same cell when the provider answers.
            if (next == null || !next.Unit || !next.Rect.Contains(cursor)) return;
            var current = Target(cursor);
            if (current == null || current.Window != next.Window || current.Bounds != next.Bounds) return;
        }
        if (next == null) {
            ShowWindow(focus.Handle, 0);
            selected = null;
            return;
        }
        if (selected != null && selected.Window == next.Window && selected.Rect == next.Rect && selected.Name == next.Name) return;
        from = selected == null ? next.Rect : shown;
        selected = next;
        motion.Restart();
        Animate();
    }

    void Animate() {
        if (selected == null) return;
        double t = Math.Min(1, motion.Elapsed.TotalMilliseconds / 100);
        double remaining = Math.Pow(1 - t, 3);
        if (fading) {
            if (t == 1) {
                ShowWindow(focus.Handle, 0);
                ShowWindow(pointer.Handle, 0);
                fading = false;
                if (closing) Environment.Exit(0);
                return;
            }
            byte alpha = (byte)(255 * remaining);
            Highlight(selected.Rect, alpha);
            DrawPointer(cursor, alpha);
        } else {
            var to = selected.Rect;
            if (picked || from == to) {
                Highlight(to, 255);
                return;
            }
            Func<int, int, int> ease = (a, b) => b + (int)Math.Round((a - b) * remaining);
            Highlight(new Rectangle(ease(from.X, to.X), ease(from.Y, to.Y),
                ease(from.Width, to.Width), ease(from.Height, to.Height)), 255);
        }
        if (!scheduled && t < 1) {
            scheduled = true;
            Task.Run(() => { DwmFlush(); PostMessage(Handle, Frame, 0, 0); });
        }
    }

    static object Box(Rectangle r) {
        return new { x = r.X, y = r.Y, width = r.Width, height = r.Height };
    }

    static readonly Stream output = Console.OpenStandardOutput();
    static void Write(object value, byte[] png = null) {
        var line = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(value) + "\n");
        output.Write(line, 0, line.Length);
        if (png != null) output.Write(png, 0, png.Length);
        output.Flush();
    }

    async Task Capture(Hit hit) {
        byte[] png = null;
        string text = "";
        try {
            var read = Task.Run(() => hit.Password ? "" : ReadSpot(hit));
            var capture = Task.Run(() => Picture(hit.Window, hit.Process, hit.Bounds, hit.Spot, scale, accent));
            if (await Task.WhenAny(capture, Task.Delay(4000)) == capture) png = await capture;
            if (png != null && await Task.WhenAny(read, Task.Delay(1200)) == read) text = await read;
        } catch (Exception) {}
        if (png == null) Write(new { type = "failed" });
        else Write(new { type = "picture", bytes = png.Length, text }, png);
    }

    void Pick(Point point) {
        picked = true;
        pending = null;
        move.Set();
        var hit = Target(point);
        if (hit == null) Environment.Exit(0);
        if (selected != null && selected.Window == hit.Window && selected.Process == hit.Process && selected.Bounds == hit.Bounds) {
            hit.App = selected.App;
            hit.Icon = selected.Icon;
            if (selected.Rect.Contains(point)) {
                hit.Rect = selected.Rect;
                hit.Name = selected.Name;
                hit.Password = selected.Password;
                hit.CellValue = selected.CellValue;
            }
        }
        if (hit.App.Length == 0) {
            try {
                using (var process = Process.GetProcessById((int)hit.Process)) hit.App = process.ProcessName;
            } catch (Exception) {}
        }
        ScaleAt(point);
        var caption = new StringBuilder(256);
        GetWindowText(hit.Window, caption, caption.Capacity);
        var title = caption.Length > 0 ? caption.ToString() : labels["untitled"];
        selected = hit;
        UnregisterHotKey(Handle, 1);
        if (hook != IntPtr.Zero) UnhookWinEvent(hook);
        AllowSetForegroundWindow(parent);
        Write(new { type = "spot", spot = new { x = point.X, y = point.Y }, rect = Box(hit.Rect),
            area = Box(area), scale, app = hit.App, icon = hit.Icon == null ? null : Convert.ToBase64String(Png(hit.Icon)), title, name = hit.Name });
        ShowWindow(Handle, 0);
        Track(point);
        Highlight(hit.Rect, 255);
        Task.Run(() => Capture(hit));
    }

    protected override void WndProc(ref Message m) {
        switch (m.Msg) {
            case 0x20: SetCursor(IntPtr.Zero); m.Result = new IntPtr(1); return;
            case 0x312: case 0x100:
                if (!picked && (m.Msg == 0x312 || m.WParam.ToInt32() == 27)) Environment.Exit(0);
                return;
            case 0x200: case 0x202: case 0x205:
                if (picked) return;
                int xy = m.LParam.ToInt32();
                var r = SystemInformation.VirtualScreen;
                var point = new Point(r.X + (short)xy, r.Y + (short)(xy >> 16));
                if (m.Msg == 0x200) MoveTo(point);
                else Pick(point);
                return;
            case Located: Glide(); return;
            case Frame: scheduled = false; Animate(); return;
            case End:
                if (!fading) Environment.Exit(0);
                closing = true;
                return;
            case Clear:
                if (picked && !fading) {
                    fading = true;
                    motion.Restart();
                    Animate();
                }
                return;
        }
        base.WndProc(ref m);
    }

    PointAsk(Dictionary<string, string> labels) {
        focus = new Layer(pointer.Handle);
        this.labels = labels;
        accent = ColorTranslator.FromHtml(labels["accent"]);
        contrast = Contrast(accent);
        var r = SystemInformation.VirtualScreen;
        // A non-redirected surface catches input without painting over the desktop.
        CreateHandle(new CreateParams { Style = Popup, ExStyle = ToolTopmost | 0x00200000,
            Caption = labels["title"], X = r.X, Y = r.Y, Width = r.Width, Height = r.Height });
        // A freshly enabled accessibility tree publishes its contents on document load.
        loaded = (source, code, window, obj, child, thread, time) => {
            if (!picked && BoundsOf(window).Contains(cursor)) {
                pending = new Request { Point = cursor };
                move.Set();
            }
        };
        hook = SetWinEventHook(0x105, 0x105, IntPtr.Zero, loaded, 0, 0, 2);
        RegisterHotKey(Handle, 1, 0, 27);
        SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x57);
        Point point;
        GetCursorPos(out point);
        MoveTo(point);
        Task.Run((Action)LookUp);
    }

    [STAThread]
    static void Main() {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) Environment.Exit(1);
        var pipe = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        var line = pipe.ReadLine();
        if (line == null) return;
        var json = new JavaScriptSerializer();
        var picker = new PointAsk(json.Deserialize<Dictionary<string, string>>(line));
        Task.Run(() => {
            bool clear = false;
            try {
                string command;
                while ((command = pipe.ReadLine()) != null) {
                    var type = json.Deserialize<Dictionary<string, string>>(command)["type"];
                    if (type == "close") break;
                    if (type == "clear") clear = PostMessage(picker.Handle, Clear, 0, 0);
                }
            } finally {
                if (!clear || !PostMessage(picker.Handle, End, 0, 0)) Environment.Exit(0);
            }
        });
        Write(new { type = "ready" });
        Application.Run();
    }
}
