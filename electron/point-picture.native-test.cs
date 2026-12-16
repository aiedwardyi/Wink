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

        using (var target = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(50, 60, 5120, 320), BackColor = Color.White }) {
            target.Paint += (sender, e) => e.Graphics.FillRectangle(Brushes.Green, 4040, 0, 1, 320);
            target.Show();
            var bounds = Bounds(target.Handle);
            Check(bounds.Width == 5120, "Test window too small");
            var click = new Point(bounds.X + 4000, bounds.Y + 160);
            var pictures = PointAsk.Picture(target.Handle, (uint)pid, bounds, click, 1, accent);
            Check(pictures.Count == 2, "Missing click context");
            using (var sharp = Decode(pictures[0]))
            using (var context = Decode(pictures[1])) {
                Check(sharp.Size == new Size(1920, 320) && sharp.GetPixel(1000, 160).G == Color.Green.G, "Lost window detail");
                Check(context.Size == new Size(1280, 80) && context.GetPixel(1000, 24).R < 100, "Missing click mark");
            }
            var area = new Rectangle(bounds.Left + 400, bounds.Top + 40, 640, 200);
            var coverage = PointAsk.Coverage(target.Handle, bounds);
            using (var snapshot = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppRgb))
            using (var cover = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
                Bounds = new Rectangle(area.X + 60, area.Y + 50, 100, 80), BackColor = Color.Gray }) {
                using (var g = Graphics.FromImage(snapshot)) g.Clear(Color.Orange);
                cover.Show(target);
                Func<Rectangle, List<Rectangle>, List<byte[]>> select = (rect, covers) => PointAsk.AreaPictures(
                    snapshot, bounds, rect, target.Handle, (uint)pid, bounds, 1, accent, covers);
                pictures = select(area, coverage);
                Check(pictures.Count == 2, "Missing area context");
                using (var crop = Decode(pictures[0]))
                using (var context = Decode(pictures[1])) {
                    Check(crop.GetPixel(100, 80).ToArgb() == Color.Orange.ToArgb(), "Overlay in crop");
                    Check(context.Width == 1280 && context.GetPixel(100, 30).B > 200, "No area mark");
                    Check(context.GetPixel(125, 30).ToArgb() == Color.Orange.ToArgb(), "Overlay in context");
                }
                Check(select(area, PointAsk.Coverage(target.Handle, bounds)).Count == 1, "Cross-window context");
                Check(select(new Rectangle(bounds.Location, new Size(3000, 320)), coverage).Count == 2, "Majority context");
            }
        }
    }
}
