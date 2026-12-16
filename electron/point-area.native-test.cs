using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static partial class Trigger {
    public static void Mark(int x, int y) {
        Excluded(x, y);
        gesture.Handle(0x204, x, y, 1, true, 0);
        PostMessage(IntPtr.Zero, Down, IntPtr.Zero, IntPtr.Zero);
        gesture.Handle(0x200, x + 80, y + 40, 1, false, 0);
        PostMessage(IntPtr.Zero, Begin, IntPtr.Zero, IntPtr.Zero);
        drag.Move(x + 120, y + 60);
        Click(x + 120, y + 60, true);
    }

    public static List<double> DragMoves() {
        var times = new List<double>(10000);
        gesture = new Gesture(4, 4);
        gesture.Handle(0x204, 0, 0, 1, false, 0);
        gesture.Handle(0x200, 25, 26, 1, false, 0);
        var data = Marshal.AllocHGlobal(32);
        using (var form = new Form()) {
            drag.Handle = form.Handle;
            try {
                Marshal.Copy(new byte[32], 0, data, 32);
                var move = new IntPtr(0x200);
                Mouse(0, move, data);
                for (int i = 0; i < 10000; i++) {
                    Marshal.WriteInt32(data, 100 + i % 1800);
                    drag.Read();
                    long begin = Stopwatch.GetTimestamp();
                    Mouse(0, move, data);
                    times.Add((Stopwatch.GetTimestamp() - begin) * 1000.0 / Stopwatch.Frequency);
                    if (i % 100 == 0) Application.DoEvents();
                }
            } finally { Marshal.FreeHGlobal(data); }
        }
        return times;
    }
}

partial class PickerTest {
    static string evidence;
    static bool marking;

    public static Bitmap TestScreen(Size size) {
        var image = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppRgb);
        using (var g = Graphics.FromImage(image)) g.Clear(Color.Coral);
        return image;
    }

    static void CheckArea(Point point) {
        using (var picker = new Picker(point, mark: true)) {
            Check(picker.Line("down") == "{\"type\":\"down\"}", "No preparation");
            Check(picker.Line("click") == "{\"type\":\"click\"}", "No release");
            var spot = json.Deserialize<Selection>(picker.Line("spot"));
            Check(spot.marked && spot.rect == new Rectangle(point, new Size(120, 60)) &&
                spot.spot == new Point(point.X + 120, point.Y + 60), "Wrong release corner");
            var photo = json.Deserialize<Picture>(picker.Line("picture"));
            var reader = new BinaryReader(picker.output);
            using (var crop = Decode(reader.ReadBytes(photo.bytes[0]))) {
                Check(crop.Size == spot.rect.Size && crop.GetPixel(1, 1).ToArgb() == Color.Coral.ToArgb(), "Selection in picture");
            }
            for (int i = 1; i < photo.bytes.Length; i++) reader.ReadBytes(photo.bytes[i]);
            var window = Window(picker.process, r => r == spot.rect);
            Check(window != IntPtr.Zero && (GetWindowLong(window, -20) & 0x80020) == 0x80020, "Selection lost or taking input");
            picker.Write(new { type = "clear" });
            picker.Disconnect();
            picker.Exit();
        }
    }

    static void AreaFrames() {
        VerifyDesktop();
        Thread.CurrentThread.Priority = ThreadPriority.Highest;
        var moves = global::Trigger.DragMoves();
        Thread.CurrentThread.Priority = ThreadPriority.Normal;
        Report("hook ms", moves);
        using (var layer = new PointAsk.AreaLayer(new Rectangle(0, 0, 2560, 1440), 1, null, Point.Empty, null)) {
            foreach (var size in new[] { new Size(300, 200), new Size(2000, 1200), new Size(2560, 1440) }) {
                var times = new List<double>();
                for (int i = 0; i < 132; i++) {
                    var rect = new Rectangle(0, 0, size.Width - i % 7, size.Height - i % 5);
                    long start = Stopwatch.GetTimestamp();
                    layer.Present(rect, 255);
                    double ms = (Stopwatch.GetTimestamp() - start) * 1000.0 / Stopwatch.Frequency;
                    if (i >= 12) times.Add(ms);
                    Application.DoEvents();
                }
                Report(size.Width + "x" + size.Height + " ms", times);
            }
        }
        foreach (float scale in new[] { 1f, 1.5f, 2f }) foreach (bool dark in new[] { false, true }) {
            var size = new Size((int)(540 * scale), (int)(260 * scale));
            using (var page = new Bitmap(size.Width, size.Height))
            using (var g = Graphics.FromImage(page))
            using (var title = new Font("Segoe UI Semibold", 19, GraphicsUnit.Pixel))
            using (var text = new Font("Segoe UI", 15, GraphicsUnit.Pixel))
            using (var line = new Pen(dark ? Color.FromArgb(54, 59, 68) : Color.FromArgb(231, 233, 237)))
            using (var layer = new PointAsk.AreaLayer(new Rectangle(Point.Empty, size), scale, null, Point.Empty, null)) {
                g.Clear(dark ? Color.FromArgb(27, 30, 37) : Color.White);
                g.ScaleTransform(scale, scale);
                var ink = dark ? Brushes.WhiteSmoke : Brushes.Black;
                var muted = dark ? Brushes.LightSteelBlue : Brushes.SlateGray;
                g.DrawString("Wednesday", title, ink, 28, 20);
                string[] names = { "Design review", "Team lunch", "Planning", "Release notes" };
                string[] times = { "11:15", "12:30", "14:00", "16:30" };
                for (int i = 0; i < names.Length; i++) {
                    int y = 62 + i * 45;
                    g.DrawLine(line, 28, y, 512, y);
                    g.DrawString(times[i], text, muted, 28, y + 12);
                    g.DrawString(names[i], text, ink, 128, y + 12);
                    g.DrawString(i % 2 == 0 ? "Room 204" : "Atrium", text, muted, 381, y + 12);
                }
                g.ResetTransform();
                var rect = new Rectangle((int)(101 * scale), (int)(59 * scale), (int)(389 * scale), (int)(97 * scale));
                layer.Present(new Rectangle(0, 0, rect.Width - 10, rect.Height - 20), 255);
                layer.Present(rect, 255);
                layer.DrawOn(g);
                string name = (dark ? "dark-" : "light-") + (int)(scale * 100) + ".png";
                page.Save(Path.Combine(evidence, name), ImageFormat.Png);
            }
        }
    }
}
