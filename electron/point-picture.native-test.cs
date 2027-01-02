using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

partial class PickerTest {
    static Bitmap Decode(byte[] png) {
        Check(png.Length <= 5 * 1024 * 1024, "Picture too large");
        using (var stream = new MemoryStream(png))
        using (var image = new Bitmap(stream)) {
            Check(image.Width <= 2560 && image.Height <= 2560, "Picture too wide or tall");
            return new Bitmap(image);
        }
    }

    static void CheckCrop(Bitmap screen, Rectangle monitor, Rectangle target, List<byte[]> pictures, int count) {
        Check(pictures.Count == count, "Wrong number of pictures " + pictures.Count);
        int x = target.Left - monitor.Left, y = target.Top - monitor.Top;
        foreach (var png in pictures) {
            using (var crop = Decode(png)) {
                Check(crop.Height == target.Height, "Wrong crop height");
                for (int row = 0; row < crop.Height; row++)
                    for (int col = 0; col < crop.Width; col++)
                        Check(crop.GetPixel(col, row) == screen.GetPixel(x + col, y + row), "Changed pixel");
                x += crop.Width;
            }
        }
        Check(x == target.Right - monitor.Left, "Wrong crop width");
    }

    static void Pattern(Bitmap screen) {
        var bits = screen.LockBits(new Rectangle(Point.Empty, screen.Size), ImageLockMode.WriteOnly, screen.PixelFormat);
        var bytes = new byte[bits.Stride * bits.Height];
        new Random(37).NextBytes(bytes);
        Marshal.Copy(bytes, 0, bits.Scan0, bytes.Length);
        screen.UnlockBits(bits);
    }

    // A click sends one picture with the spot and its item marked: all of the window while that stays readable.
    static void CheckClick(Size size, float scale) {
        string at = " of " + size + " at " + scale;
        var region = new Rectangle(new Point(-size.Width, -100), size);
        var spot = new Point(-440, 600);
        float ratio = Math.Min(1, 2560f / size.Width), least = .8f / scale;
        bool whole = ratio >= least;
        if (!whole) ratio = least;
        using (var image = TestScreen(size)) {
            using (var g = Graphics.FromImage(image)) {
                g.FillRectangle(Brushes.Green, size.Width - 400, 0, 2, size.Height);
                g.FillRectangle(Brushes.Lime, 0, 0, 12, 12);
            }
            var pictures = PointAsk.Picture(image, region, region, spot, new Rectangle(-540, 550, 200, 100), scale, Color.Blue);
            Check(pictures.Count == 1, "A click sent " + pictures.Count + " pictures" + at);
            using (var picture = Decode(pictures[0])) {
                Func<int, int> fromRight = x => picture.Width - (int)Math.Round(x * ratio);
                int y = (int)Math.Round(700 * ratio);
                Check(picture.Width == Math.Min(2560, size.Width), "Wrong width " + picture.Size + at);
                Check(picture.GetPixel(fromRight(399), 20).R < 160, "Lost detail" + at);
                Check(picture.GetPixel(fromRight(540), y).B > 200, "Missing item" + at);
                Check(picture.GetPixel(fromRight(440), y - (int)Math.Max(16, 24 * scale * ratio)).B > 200, "Missing point" + at);
                var corner = picture.GetPixel(3, 3);
                Check(whole == (corner.G > 200 && corner.R < 60), "Wrong part" + at);
            }
        }
    }

    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    // Windows keeps a window near the size of the screen unless the window itself allows more, and so does Form.Bounds.
    class WideForm : Form {
        protected override void WndProc(ref Message message) {
            base.WndProc(ref message);
            if (message.Msg != 0x24) return;
            Marshal.WriteInt32(message.LParam, 32, 8192);
            Marshal.WriteInt32(message.LParam, 36, 8192);
        }
    }

    static void PictureTests() {
        VerifyDesktop();
        var accent = Color.Blue;
        var monitor = new Rectangle(-5200, -200, 5200, 250);
        using (var screen = new Bitmap(monitor.Width, monitor.Height, PixelFormat.Format32bppRgb)) {
            Pattern(screen);
            foreach (float scale in new[] { 1f, 1.5f }) {
                var area = new Rectangle(-5191, -192, (int)(180 * scale), (int)(120 * scale));
                var pictures = PointAsk.AreaPictures(screen, monitor, area, IntPtr.Zero, 0, Rectangle.Empty, scale, accent, null);
                CheckCrop(screen, monitor, area, pictures, 1);
            }
            var wide = new Rectangle(-5140, -82, 5120, 45);
            CheckCrop(screen, monitor, wide,
                PointAsk.AreaPictures(screen, monitor, wide, IntPtr.Zero, 0, Rectangle.Empty, 1, accent, null), 2);
        }
        using (var screen = new Bitmap(2560, 800, PixelFormat.Format32bppRgb)) {
            Pattern(screen);
            var rect = new Rectangle(Point.Empty, screen.Size);
            CheckCrop(screen, rect, rect, PointAsk.AreaPictures(screen, rect, rect, IntPtr.Zero, 0,
                Rectangle.Empty, 1, accent, null), 2);
        }
        using (var screen = new Bitmap(60, 3000, PixelFormat.Format32bppRgb)) {
            Pattern(screen);
            var rect = new Rectangle(Point.Empty, screen.Size);
            var parts = PointAsk.AreaPictures(screen, rect, rect, IntPtr.Zero, 0, Rectangle.Empty, 1, accent, null);
            Check(parts.Count == 2, "Tall selection");
            using (var top = Decode(parts[0]))
            using (var bottom = Decode(parts[1])) {
                Check(top.Height + bottom.Height == rect.Height && top.GetPixel(30, 0) == screen.GetPixel(30, 0) &&
                    bottom.GetPixel(30, 0) == screen.GetPixel(30, top.Height), "Wrong row order");
            }
        }

        using (var target = new WideForm { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(50, 60, 5120, 320), BackColor = Color.White }) {
            target.Show();
            var window = target.Handle;
            SetWindowPos(window, IntPtr.Zero, 50, 60, 5120, 320, 0x14);
            var bounds = Bounds(window);
            Check(bounds.Width == 5120, "Test window too small");
            List<byte[]> pictures;
            foreach (int width in new[] { 1920, 2560, 5120 }) CheckClick(new Size(width, 1440), 1);
            foreach (float scale in new[] { 1, 1.25f, 1.5f, 2 }) CheckClick(new Size(3840, 2160), scale);
            // Too many details for one picture at full size.
            using (var image = new Bitmap(2560, 1440, PixelFormat.Format32bppRgb)) {
                Pattern(image);
                var all = new Rectangle(Point.Empty, image.Size);
                pictures = PointAsk.Picture(image, all, all, new Point(9, 9), Rectangle.Empty, 1, accent);
                Check(pictures.Count == 1, "A click sent " + pictures.Count + " pictures");
                using (var small = Decode(pictures[0])) Check(Math.Abs(small.Width * 9 / 16 - small.Height) < 2, "Cut off");
            }
            var area = new Rectangle(bounds.Left + 400, bounds.Top + 40, 640, 200);
            var coverage = PointAsk.Coverage(window, bounds);
            using (var snapshot = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppRgb))
            using (var cover = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
                Bounds = new Rectangle(area.X + 60, area.Y + 50, 100, 80), BackColor = Color.Gray }) {
                using (var g = Graphics.FromImage(snapshot)) g.Clear(Color.Orange);
                cover.Show(target);
                Func<Rectangle, List<Rectangle>, List<byte[]>> select = (rect, covers) => PointAsk.AreaPictures(
                    snapshot, bounds, rect, window, (uint)pid, bounds, 1, accent, covers);
                pictures = select(area, coverage);
                Check(pictures.Count == 2, "Missing area context");
                using (var crop = Decode(pictures[0]))
                using (var context = Decode(pictures[1])) {
                    Check(crop.GetPixel(100, 80).ToArgb() == Color.Orange.ToArgb(), "Overlay in crop");
                    Check(context.Width == 1280 && context.GetPixel(100, 30).B > 200, "No area mark");
                    Check(context.GetPixel(125, 30).ToArgb() == Color.Orange.ToArgb(), "Overlay in context");
                }
                Check(select(area, PointAsk.Coverage(window, bounds)).Count == 1, "Cross-window context");
                Check(select(new Rectangle(bounds.Location, new Size(3000, 320)), coverage).Count == 2, "Majority context");
                SetWindowDisplayAffinity(cover.Handle, Hidden);
                Check(PointAsk.Coverage(window, bounds).Count == 0, "Covered by a window that is in no picture");
                SetWindowDisplayAffinity(cover.Handle, 0);
                SetWindowLong(cover.Handle, -20, GetWindowLong(cover.Handle, -20) | 0x80020);
                Check(PointAsk.Coverage(window, bounds).Count == 0, "Covered by an overlay that takes no clicks");
                SetWindowDisplayAffinity(window, Hidden);
                Check(PointAsk.Coverage(window, bounds) == null, "Protected window in the picture");
                // A menu closes as soon as the question box opens.
                target.Close();
                Check(select(area, coverage).Count == 2, "A closed window loses its picture");
            }
        }
    }
}
