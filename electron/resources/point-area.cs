using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Windows.Forms;

enum Decision { Pass, Hold, Replay, Click, Begin, Move, Area }

sealed class Gesture {
    public const long Replay = 0x57494e4b;
    readonly int width, height;
    int left, top, right, bottom, minimum;
    bool excluded;
    public bool Dragging { get; private set; }
    public bool Held, Reserved;
    public int StartX, StartY, X, Y;

    public Gesture(int width, int height) {
        this.width = width;
        this.height = height;
    }

    public static bool KeepsDrag(string file) {
        switch (file.ToLowerInvariant()) {
            case "photoshop.exe": case "maya.exe": case "unity.exe": case "unrealeditor.exe": case "ue4editor.exe":
            case "cinema 4d.exe": case "substance painter.exe": case "adobe substance 3d painter.exe": case "zbrush.exe":
                return true;
            default: return false;
        }
    }

    public void Limits(int l, int t, int r, int b, float scale) {
        left = l; top = t; right = r; bottom = b;
        minimum = (int)Math.Round(20 * scale);
    }

    public Decision Handle(int message, int x, int y, int keys, bool own, long extra) {
        if (extra == Replay) return Decision.Pass;
        if (!Held) {
            if (message != 0x204 || keys != 1) return Decision.Pass;
            StartX = X = x;
            StartY = Y = y;
            Limits(int.MinValue, int.MinValue, int.MaxValue, int.MaxValue, 1);
            excluded = own;
            Dragging = Reserved = false;
            Held = true;
            return Decision.Hold;
        }
        if (message != 0x200 && message != 0x205 && message != 0x201) return Decision.Pass;
        bool crossed = Math.Abs(x - StartX) >= width || Math.Abs(y - StartY) >= height;
        if (!Dragging && (keys != 1 || message == 0x201 || (crossed && Reserved))) {
            Held = false;
            return Decision.Replay;
        }
        bool begin = !Dragging && crossed;
        Dragging |= crossed;
        X = Math.Max(left, Math.Min(x, right));
        Y = Math.Max(top, Math.Min(y, bottom));
        if (message != 0x205) return begin ? Decision.Begin : Dragging ? Decision.Move : Decision.Hold;
        Held = false;
        if (Dragging && Math.Abs(X - StartX) >= minimum && Math.Abs(Y - StartY) >= minimum) return Decision.Area;
        X = StartX;
        Y = StartY;
        return excluded ? Decision.Replay : Decision.Click;
    }
}

sealed class Drag {
    public const int Update = 0x8005;
    public volatile IntPtr Handle;
    public volatile bool Done, Cancelled;
    int posted;
    long position;
    Thread thread;

    public void Move(int x, int y) {
        Interlocked.Exchange(ref position, ((long)y << 32) | (uint)x);
        Signal();
    }

    void Signal() {
        if (Handle != IntPtr.Zero && Interlocked.Exchange(ref posted, 1) == 0)
            PostMessage(Handle, Update, IntPtr.Zero, IntPtr.Zero);
    }

    [DllImport("user32")] static extern bool PostMessage(IntPtr window, int msg, IntPtr w, IntPtr l);

    public long Read() {
        Interlocked.Exchange(ref posted, 0);
        return Interlocked.Read(ref position);
    }

    public void Start(int x, int y, IntPtr window, uint pid, string settings) {
        thread = new Thread(() => PointAsk.MarkArea(this, x, y, window, pid, settings));
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
    }

    public void Finish(bool cancel) {
        if (thread == null) return;
        Cancelled = cancel;
        Done = true;
        Signal();
        thread.Join();
    }
}

static partial class PointAsk {
    [StructLayout(LayoutKind.Sequential, Size = 40)]
    struct BitmapInfo { public int size, width, height; public short planes, bits; }
    [DllImport("gdi32")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BitmapInfo info, int usage,
        out IntPtr data, IntPtr section, int offset);

    internal sealed class AreaLayer : NativeWindow, IDisposable {
        readonly IntPtr dc, bitmap, old;
        readonly Bitmap pixels;
        readonly Rectangle display;
        readonly Graphics canvas;
        readonly SolidBrush fill = new SolidBrush(Color.FromArgb(46, 112, 116, 122));
        readonly SolidBrush dark, light;
        readonly Bitmap corners;
        readonly int radius, edge;
        readonly Stopwatch motion = new Stopwatch();
        readonly Drag drag;
        readonly Point start;
        readonly Action<Rectangle, Point> submit;
        Rectangle shown;
        bool submitted, closing, ended;
        int opacity = 255, from;

        public AreaLayer(Rectangle display, float scale, Drag drag, Point start, Action<Rectangle, Point> submit) {
            this.display = display;
            var size = display.Size;
            this.drag = drag;
            this.start = start;
            this.submit = submit;
            radius = (int)Math.Round(6 * scale);
            edge = (int)Math.Round(scale);
            dark = new SolidBrush(Color.FromArgb(150, 40, 44, 50));
            light = new SolidBrush(Color.FromArgb(237, 255, 255, 255));
            int side = radius * 2 + 2;
            corners = new Bitmap(side, side, PixelFormat.Format32bppPArgb);
            using (var g = Graphics.FromImage(corners)) {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.Half;
                g.CompositingMode = CompositingMode.SourceCopy;
                int inset = 0;
                foreach (var brush in new[] { dark, light, fill }) {
                    var box = Rectangle.Inflate(new Rectangle(0, 0, side, side), -inset, -inset);
                    using (var path = Round(box, radius - inset)) g.FillPath(brush, path);
                    inset += edge;
                }
            }
            dc = CreateCompatibleDC(IntPtr.Zero);
            var info = new BitmapInfo { size = 40, width = size.Width, height = -size.Height, planes = 1, bits = 32 };
            IntPtr data;
            bitmap = CreateDIBSection(dc, ref info, 0, out data, IntPtr.Zero, 0);
            if (bitmap == IntPtr.Zero) throw new OutOfMemoryException();
            old = SelectObject(dc, bitmap);
            pixels = new Bitmap(size.Width, size.Height, size.Width * 4, PixelFormat.Format32bppPArgb, data);
            canvas = Graphics.FromImage(pixels);
            canvas.Clear(Color.Transparent);
            canvas.TranslateTransform(-display.X, -display.Y);
            canvas.CompositingMode = CompositingMode.SourceCopy;
            CreateHandle(new CreateParams { Style = Popup, ExStyle = ToolTopmost | 0x08080020 });
            Trigger.Own(Handle);
        }

        void Border(Brush brush, int w, int h, int inset, int thickness) {
            canvas.FillRectangle(brush, inset, inset, w - 2 * inset, thickness);
            canvas.FillRectangle(brush, inset, h - inset - thickness, w - 2 * inset, thickness);
            canvas.FillRectangle(brush, inset, inset, thickness, h - 2 * inset);
            canvas.FillRectangle(brush, w - inset - thickness, inset, thickness, h - 2 * inset);
        }

        void Difference(Rectangle r, Rectangle kept, Brush brush) {
            if (kept.IsEmpty) { canvas.FillRectangle(brush, r); return; }
            if (r.Left < kept.Left) canvas.FillRectangle(brush, r.Left, r.Top, kept.Left - r.Left, r.Height);
            if (r.Right > kept.Right) canvas.FillRectangle(brush, kept.Right, r.Top, r.Right - kept.Right, r.Height);
            if (r.Top < kept.Top) canvas.FillRectangle(brush, kept.Left, r.Top, kept.Width, kept.Top - r.Top);
            if (r.Bottom > kept.Bottom) canvas.FillRectangle(brush, kept.Left, kept.Bottom, kept.Width, r.Bottom - kept.Bottom);
        }

        // Leave the overlapping interior untouched, including on a direction change.
        void Paint(Rectangle next) {
            var kept = Rectangle.Intersect(shown, next);
            if (!shown.IsEmpty) {
                canvas.TranslateTransform(shown.X, shown.Y);
                Border(fill, shown.Width, shown.Height, 0, Math.Min(radius, Math.Min(shown.Width, shown.Height)));
                canvas.TranslateTransform(-shown.X, -shown.Y);
                Difference(shown, kept, Brushes.Transparent);
            }
            Difference(next, kept, fill);
            canvas.TranslateTransform(next.X, next.Y);
            EdgesForSize(next.Width, next.Height);
            canvas.TranslateTransform(-next.X, -next.Y);
        }

        void EdgesForSize(int w, int h) {
            if (w <= 4 * edge || h <= 4 * edge) return;
            Border(dark, w, h, 0, edge);
            Border(light, w, h, edge, edge);
            if (w < 2 * radius || h < 2 * radius) return;
            int far = corners.Width - radius;
            canvas.DrawImage(corners, 0, 0, new Rectangle(0, 0, radius, radius), GraphicsUnit.Pixel);
            canvas.DrawImage(corners, w - radius, 0, new Rectangle(far, 0, radius, radius), GraphicsUnit.Pixel);
            canvas.DrawImage(corners, 0, h - radius, new Rectangle(0, far, radius, radius), GraphicsUnit.Pixel);
            canvas.DrawImage(corners, w - radius, h - radius, new Rectangle(far, far, radius, radius), GraphicsUnit.Pixel);
        }

        public void Present(Rectangle rect, int alpha) {
            if (rect != shown) Paint(rect);
            shown = rect;
            // Keep the click-through surface stable while dragging to avoid reallocating it on every move.
            var frame = submitted ? rect : display;
            var origin = new Point(frame.X - display.X, frame.Y - display.Y);
            var point = frame.Location;
            var size = frame.Size;
            int blend = 0x01000000 | alpha << 16;
            UpdateLayeredWindow(Handle, IntPtr.Zero, ref point, ref size, dc, ref origin, 0, ref blend, 2);
            if (!IsWindowVisible(Handle)) SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, 0x53);
        }

#if POINT_TEST
        public void DrawOn(Graphics g) {
            g.DrawImageUnscaled(pixels, display.Location);
        }
#endif
        protected override void WndProc(ref Message m) {
            switch (m.Msg) {
                case Drag.Update:
                    if (submitted) return;
                    bool done = drag.Done;
                    var position = drag.Read();
                    if (drag.Cancelled) { Application.ExitThread(); return; }
                    var end = new Point((int)position, (int)(position >> 32));
                    var rect = new Rectangle(Math.Min(start.X, end.X), Math.Min(start.Y, end.Y),
                        Math.Max(1, Math.Abs(end.X - start.X)), Math.Max(1, Math.Abs(end.Y - start.Y)));
                    submitted = done;
                    Present(rect, opacity);
                    if (!done) {
                        if (drag.Done) PostMessage(Handle, Drag.Update, 0, 0);
                        return;
                    }
                    Trigger.Outline = Handle;
                    submit(rect, end);
                    motion.Start();
                    break;
                case Trigger.Hide:
                    Trigger.FreeWheel();
                    motion.Reset();
                    Trigger.Outline = IntPtr.Zero;
                    SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x97);
                    Application.ExitThread();
                    return;
                case Trigger.Scroll:
                    if (closing || Trigger.Excluded(m.WParam.ToInt32(), m.LParam.ToInt32())) return;
                    goto case Trigger.Clear;
                case Trigger.Clear:
                    ended |= m.Msg == Trigger.Clear;
                    if (ended && opacity == 0) { Application.ExitThread(); return; }
                    Trigger.FreeWheel();
                    Trigger.Cover(Handle, true);
                    closing = true;
                    from = opacity;
                    motion.Restart();
                    break;
                case Frame:
                    if (!motion.IsRunning) return;
                    double t = Math.Min(1, motion.Elapsed.TotalMilliseconds / (closing ? 100 : 140));
                    double k = Math.Pow(1 - t, 3);
                    opacity = (int)(closing ? from * k : 142 + 113 * k);
                    if (closing && t == 1) {
                        // The picture can still be on its way, only a clear ends the helper.
                        if (ended) Application.ExitThread();
                        else SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x97);
                        return;
                    }
                    Present(shown, opacity);
                    if (t == 1) return;
                    break;
                default: base.WndProc(ref m); return;
            }
            Task.Run(() => { Trigger.DwmFlush(); PostMessage(Handle, Frame, 0, 0); });
        }

        public void Dispose() {
            DestroyHandle();
            canvas.Dispose();
            pixels.Dispose();
            corners.Dispose();
            fill.Dispose();
            dark.Dispose();
            light.Dispose();
            SelectObject(dc, old);
            DeleteObject(bitmap);
            DeleteDC(dc);
        }
    }

    [DllImport("user32")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32")] static extern bool BitBlt(IntPtr dest, int x, int y, int width, int height, IntPtr src,
        int fromX, int fromY, uint operation);

    static Bitmap Snapshot(Rectangle screen) {
#if POINT_TEST
        return PickerTest.TestScreen(screen.Size);
#else
        var image = new Bitmap(screen.Width, screen.Height, PixelFormat.Format32bppRgb);
        var source = GetDC(IntPtr.Zero);
        try {
            using (var g = Graphics.FromImage(image)) {
                var dc = g.GetHdc();
                try {
                    if (BitBlt(dc, 0, 0, image.Width, image.Height, source, screen.X, screen.Y, 0x40cc0020)) return image;
                } finally { g.ReleaseHdc(dc); }
            }
        } finally { ReleaseDC(IntPtr.Zero, source); }
        image.Dispose();
        return null;
#endif
    }

    internal static void MarkArea(Drag drag, int x, int y, IntPtr window, uint pid, string settings) {
        var start = new Point(x, y);
        var monitor = MonitorFromPoint(start, 2);
        var info = new MonitorInfo { size = 40 };
        if (!GetMonitorInfo(monitor, ref info) || drag.Cancelled) return;
        var b = info.monitor;
        var screen = Rectangle.FromLTRB(b.Left, b.Top, b.Right, b.Bottom);
        var work = Rectangle.FromLTRB(info.work.Left, info.work.Top, info.work.Right, info.work.Bottom);
        uint dpi, dy;
        float scale = GetDpiForMonitor(monitor, 0, out dpi, out dy) == 0 ? dpi / 96f : 1;
        var seen = shot.Result;
        var caption = new System.Text.StringBuilder(256);
        if (pid != 0) GetWindowText(window, caption, caption.Capacity);
        using (var layer = new AreaLayer(screen, scale, drag, start, (rect, end) => {
            end.X = Math.Min(end.X, screen.Right - 1);
            end.Y = Math.Min(end.Y, screen.Bottom - 1);
            Spot(end, rect, work, scale, true);
            Task.Run(() => {
                using (seen.Image) {
                    try {
                        var labels = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(settings);
                        var pictures = AreaPictures(seen.Image, screen, rect, window, pid, seen.Bounds, scale,
                            ColorTranslator.FromHtml(labels["accent"]), seen.Covers);
                        WritePictures(pictures, caption.Length > 0 ? caption.ToString() : labels["untitled"],
                            "", "");
                    } catch (Exception) { Trigger.Line("{\"type\":\"failed\"}"); }
                }
            });
        })) {
            drag.Handle = layer.Handle;
            PostMessage(layer.Handle, Drag.Update, 0, 0);
            Application.Run();
        }
    }
}
