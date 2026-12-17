using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;

static partial class PointAsk {
    delegate bool VisitWindow(IntPtr window, IntPtr data);
    [DllImport("user32")] static extern bool EnumWindows(VisitWindow visit, IntPtr data);
    [DllImport("user32")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int length);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr window, int attr, out int value, int size);

    static uint Affinity(IntPtr window) {
        uint affinity;
        return GetWindowDisplayAffinity(window, out affinity) ? affinity : 0;
    }

    // Whether the box or the mark of an earlier question would be in a picture of this screen.
    static bool Remains(Rectangle screen) {
        bool found = false;
        EnumWindows((window, data) => {
            found = Trigger.Owned(window) && IsWindowVisible(window) && Affinity(window) != Trigger.Hidden &&
                BoundsOf(window).IntersectsWith(screen);
            return !found;
        }, IntPtr.Zero);
        return found;
    }

    // The windows over this one in the same picture, null when the window itself cannot be in it.
    internal static List<Rectangle> Coverage(IntPtr window, Rectangle bounds) {
        if (window == IntPtr.Zero || bounds.IsEmpty || Affinity(window) != 0) return null;
        var covered = new List<Rectangle>();
        bool found = false;
        EnumWindows((other, data) => {
            if (other == window) { found = true; return false; }
            if (!IsWindowVisible(other) || IsIconic(other) || Affinity(other) == Trigger.Hidden) return true;
            // Overlays of other programs lie over the whole screen and let every click through.
            if ((GetWindowLong(other, -20) & 0x80020) == 0x80020 && !Trigger.Owned(other)) return true;
            int cloaked;
            if (DwmGetWindowAttribute(other, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
            var r = BoundsOf(other);
            if (r.Width > 0 && r.Height > 0 && r.IntersectsWith(bounds)) covered.Add(r);
            return true;
        }, IntPtr.Zero);
        return found ? covered : null;
    }

    static bool SameWindow(IntPtr window, uint process, Rectangle bounds) {
        uint current;
        return GetWindowThreadProcessId(window, out current) != 0 && current == process && BoundsOf(window) == bounds &&
            Affinity(window) == 0;
    }

    // Print only this window, without any covering windows or its invisible resize border.
    static T WindowImage<T>(IntPtr window, uint process, Rectangle bounds, Func<Bitmap, Rectangle, T> read) where T : class {
        Edges frame;
        if (!SameWindow(window, process, bounds) || !GetWindowRect(window, out frame)) return null;
        int width = frame.Right - frame.Left, height = frame.Bottom - frame.Top;
        if (width <= 0 || height <= 0 || (long)width * height > 40000000) return null;
        using (var source = new Bitmap(width, height, PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(source)) {
                var dc = g.GetHdc();
                try {
                    if (!PrintWindow(window, dc, 2)) return null;
                } finally { g.ReleaseHdc(dc); }
            }
            if (!SameWindow(window, process, bounds)) return null;
            return read(source, new Rectangle(frame.Left, frame.Top, width, height));
        }
    }

    const int PictureBytes = 5 * 1024 * 1024;
    static void AddPart(List<byte[]> pictures, Bitmap source, Rectangle part) {
        byte[] bytes;
        if (part.Size == source.Size && source.PixelFormat == PixelFormat.Format24bppRgb) bytes = Png(source);
        else using (var image = source.Clone(part, PixelFormat.Format24bppRgb)) bytes = Png(image);
        if (bytes.Length <= PictureBytes) {
            pictures.Add(bytes);
            return;
        }
        // Dense pixels can hit the inline byte limit even within the screenshot dimensions.
        int left = part.Width / 2;
        AddPart(pictures, source, new Rectangle(part.X, part.Y, left, part.Height));
        AddPart(pictures, source, new Rectangle(part.X + left, part.Y, part.Width - left, part.Height));
    }

    static void Mark(Graphics g, Point spot, float radius, Rectangle area, Color accent) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using (var outer = new Pen(Contrast(accent), 6))
        using (var ring = new Pen(accent, 3)) {
            foreach (var pen in new[] { outer, ring }) {
                if (!area.IsEmpty) {
                    g.DrawRectangle(pen, area);
                    continue;
                }
                // Keep the line of text through the click unobstructed.
                pen.StartCap = pen.EndCap = LineCap.Round;
                g.DrawArc(pen, spot.X - radius, spot.Y - radius, radius * 2, radius * 2, 33, 114);
                g.DrawArc(pen, spot.X - radius, spot.Y - radius, radius * 2, radius * 2, 213, 114);
            }
        }
    }

    // The part of the source in one picture, with the area outlined and the spot ringed.
    static byte[] MarkedImage(Bitmap source, Rectangle frame, Rectangle part, float ratio, Rectangle area, Point? spot,
        float scale, Color accent) {
        Func<int, int> px = n => (int)Math.Round(n * ratio);
        using (var image = new Bitmap(Math.Max(1, px(part.Width)), Math.Max(1, px(part.Height)), PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(image)) {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(source, new Rectangle(Point.Empty, image.Size), part.X - frame.X, part.Y - frame.Y,
                    part.Width, part.Height, GraphicsUnit.Pixel);
                if (!area.IsEmpty) Mark(g, Point.Empty, 0, new Rectangle(px(area.X - part.X), px(area.Y - part.Y),
                    Math.Max(1, px(area.Width)), Math.Max(1, px(area.Height))), accent);
                if (spot != null) Mark(g, new Point(px(spot.Value.X - part.X), px(spot.Value.Y - part.Y)),
                    Math.Max(16, 24 * scale * ratio), Rectangle.Empty, accent);
            }
            return Png(image);
        }
    }

    internal static bool Shell(IntPtr window) {
        var name = new StringBuilder(64);
        GetClassName(window, name, name.Capacity);
        return Array.IndexOf(new[] { "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd" }, name.ToString()) >= 0;
    }

    // Only the clicked window: cut from the screen while nothing lies over it, printed by itself otherwise.
    static List<byte[]> WindowPictures(Bitmap image, Rectangle screen, IntPtr window, uint process, Rectangle bounds,
        List<Rectangle> covered, Point spot, Rectangle item, float scale, Color accent) {
        if (covered != null && covered.Count == 0 && screen.Contains(bounds))
            return Picture(image, screen, bounds, spot, item, scale, accent);
        var printed = Task.Run(() => WindowImage(window, process, bounds, (source, frame) =>
            Picture(source, frame, bounds, spot, item, scale, accent)));
        return printed.Wait(4000) ? printed.Result : null;
    }

    // Two pictures of one click read as two things. A window too wide to stay readable in one gives the part around the spot.
    internal static List<byte[]> Picture(Bitmap source, Rectangle frame, Rectangle bounds, Point spot, Rectangle item, float scale, Color accent) {
        if (source == null || source.Size != frame.Size || !frame.Contains(bounds) || !bounds.Contains(spot)) return null;
        float ratio = Math.Min(1, Math.Max(.8f / scale, 2560f / Math.Max(bounds.Width, bounds.Height)));
        int most = (int)Math.Round(2560 / ratio);
        int width = Math.Min(most, bounds.Width), height = Math.Min(most, bounds.Height);
        var part = new Rectangle(Math.Max(bounds.Left, Math.Min(spot.X - width / 2, bounds.Right - width)),
            Math.Max(bounds.Top, Math.Min(spot.Y - height / 2, bounds.Bottom - height)), width, height);
        byte[] png;
        while ((png = MarkedImage(source, frame, part, ratio, item, spot, scale, accent)).Length > PictureBytes) ratio *= .8f;
        return new List<byte[]> { png };
    }

    static int PartSize(int length) {
        int parts = (length + 2559) / 2560;
        return (length + parts - 1) / parts;
    }

    internal static List<byte[]> AreaPictures(Bitmap screen, Rectangle monitor, Rectangle rect, IntPtr window,
        uint process, Rectangle bounds, float scale, Color accent, List<Rectangle> coverage) {
        if (screen == null || screen.Size != monitor.Size || !monitor.Contains(rect) || rect.Width <= 0 || rect.Height <= 0)
            return null;
        var pictures = new List<byte[]>();
        int width = PartSize(rect.Width), height = PartSize(rect.Height);
        for (int y = rect.Top; y < rect.Bottom; y += height) {
            for (int x = rect.Left; x < rect.Right; x += width) {
                var part = new Rectangle(x - monitor.Left, y - monitor.Top,
                    Math.Min(width, rect.Right - x), Math.Min(height, rect.Bottom - y));
                AddPart(pictures, screen, part);
            }
        }
        if (coverage == null || !bounds.Contains(rect) || (long)rect.Width * rect.Height * 2 > (long)bounds.Width * bounds.Height ||
            coverage.Exists(r => r.IntersectsWith(rect))) return pictures;
        float ratio = Math.Min(1, 1280f / Math.Max(bounds.Width, bounds.Height));
        if (coverage.Count == 0 && monitor.Contains(bounds)) {
            pictures.Add(MarkedImage(screen, monitor, bounds, ratio, rect, null, scale, accent));
        } else {
            var context = Task.Run(() => WindowImage(window, process, bounds, (source, frame) =>
                MarkedImage(source, frame, bounds, ratio, rect, null, scale, accent)));
            try {
                if (context.Wait(4000) && context.Result != null) pictures.Add(context.Result);
            } catch (AggregateException) {}
        }
        return pictures;
    }
}
