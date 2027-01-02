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
    static readonly List<Hook> passes = new List<Hook>();
    [DllImport("user32", EntryPoint = "SetWindowsHookExW")] static extern IntPtr HookThread(int id, Hook callback, IntPtr module, uint thread);

    // No real wheel reaches a private desktop: a posted step goes through the hook of the thread that reads it.
    static IntPtr SetWindowsHookEx(int id, Hook hook, IntPtr module, int thread) {
        Hook pass = (code, w, l) => {
            var msg = (Msg)Marshal.PtrToStructure(l, typeof(Msg));
            if (code == 0 && msg.message == 0x20a) {
                var data = Marshal.AllocHGlobal(32);
                Marshal.Copy(new byte[32], 0, data, 32);
                Marshal.WriteInt32(data, (short)msg.l.ToInt64());
                Marshal.WriteInt32(data, 4, (short)(msg.l.ToInt64() >> 16));
                if (hook(0, new IntPtr(0x20a), data) == IntPtr.Zero) PickerTest.Passed();
                Marshal.FreeHGlobal(data);
            }
            return CallNextHookEx(IntPtr.Zero, code, w, l);
        };
        passes.Add(pass);
        return HookThread(3, pass, IntPtr.Zero, GetCurrentThreadId());
    }

    public static void Mark(int x, int y, bool held, IntPtr origin) {
        previous = origin;
        GetWindowThreadProcessId(previous, out previousOwner);
        Excluded(x, y);
        gesture.Handle(0x204, x, y, 1, true, 0);
        PostMessage(IntPtr.Zero, Down, IntPtr.Zero, IntPtr.Zero);
        gesture.Handle(0x200, x + 80, y + 40, 1, false, 0);
        PostMessage(IntPtr.Zero, Begin, IntPtr.Zero, IntPtr.Zero);
        drag.Move(x + 120, y + 60);
        if (!held) Click(x + 120, y + 60, true);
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
    static bool marking, holding, broken;

    [DllImport("user32")] static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    [DllImport("user32")] static extern bool GetWindowDisplayAffinity(IntPtr window, out uint affinity);
    [DllImport("user32")] static extern int SetWindowLong(IntPtr window, int index, int value);
    [DllImport("user32")] static extern IntPtr GetProp(IntPtr window, string key);
    [DllImport("user32")] static extern bool SetProp(IntPtr window, string key, IntPtr value);
    [DllImport("user32")] static extern void NotifyWinEvent(int code, IntPtr window, int item, int child);
    [DllImport("user32")] static extern bool PostThreadMessage(int thread, int message, int w, int l);
    [DllImport("user32")] static extern IntPtr SendMessage(IntPtr window, int message, IntPtr w, IntPtr l);
    const uint Hidden = 0x11;

    static uint Affinity(IntPtr window) {
        uint affinity;
        Check(GetWindowDisplayAffinity(window, out affinity), "Unknown window");
        return affinity;
    }

    // Stands in for the real screen: the question box and the mark are black in it until they leave pictures.
    public static Bitmap TestScreen(Size size) {
        if (broken) throw new OutOfMemoryException();
        var image = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppRgb);
        using (var g = Graphics.FromImage(image)) {
            g.Clear(Color.Coral);
            EnumWindows((window, data) => {
                bool own = GetProp(window, "WinkPointCard") != IntPtr.Zero || (GetWindowLong(window, -20) & 0x80020) == 0x80020;
                if (own && IsWindowVisible(window) && Affinity(window) != Hidden) g.FillRectangle(Brushes.Black, Bounds(window));
                return true;
            }, IntPtr.Zero);
        }
        return image;
    }

    static List<byte[]> Photos(Picker picker) {
        var photo = json.Deserialize<Picture>(picker.Line("picture"));
        Check(photo.type == "picture", "No picture");
        var reader = new BinaryReader(picker.output);
        return new List<byte[]>(Array.ConvertAll(photo.bytes, size => reader.ReadBytes(size)));
    }

    static void CheckClean(byte[] png, string message) {
        using (var crop = Decode(png)) {
            for (int y = 0; y < crop.Height; y++)
                for (int x = 0; x < crop.Width; x++) Check(crop.GetPixel(x, y).ToArgb() == Color.Coral.ToArgb(), message);
        }
    }

    // A new question starts while the box and the mark of the last one are still on the screen.
    static void CheckNext(Point point) {
        var area = new Rectangle(point, new Size(120, 60));
        using (var card = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(point.X + 40, point.Y + 20, 90, 70), TopMost = true })
        using (var first = new Picker(point, mark: true)) {
            card.Show();
            foreach (var step in new[] { "down", "click", "spot" }) first.Line(step);
            Photos(first);
            first.Front(card);
            Check(Take(5000), "Esc kept from a box in front");
            key.ReleaseMutex();
            var mark = Window(first.process, r => r == area);
            Action<bool> cover = on => {
                SetWindowDisplayAffinity(card.Handle, on ? Hidden : 0);
                first.Write(new { type = on ? "cover" : "uncover" });
            };
            using (var next = new Picker(point, mark: true)) {
                next.Line("down");
                // The app is busy for a moment, the picture waits for it.
                Thread.Sleep(60);
                cover(true);
                foreach (var step in new[] { "click", "spot" }) next.Line(step);
                var pictures = Photos(next);
                CheckClean(pictures[0], "The last box or mark in the picture");
                Check(pictures.Count == 2, "The last box or mark took away the second picture");
                Check(Affinity(mark) == Hidden && IsWindowVisible(mark) && card.Visible, "Gone from the screen too");
                next.Write(new { type = "clear" });
                next.Disconnect();
                next.Exit();
            }
            cover(false);
            Until(() => Affinity(mark) == 0, "A cancelled press keeps the mark out of pictures");
            // An app that never answers costs the second picture, not the question.
            using (var next = new Picker(point, mark: true)) {
                foreach (var step in new[] { "down", "click", "spot" }) next.Line(step);
                Check(Photos(next).Count == 1, "Box over the area not noticed");
                next.Write(new { type = "clear" });
                next.Disconnect();
                next.Exit();
            }
            first.Return();
            Check(!IsWindowVisible(mark), "A submitted mark stays in the next picture");
            first.Disconnect();
            first.Exit();
        }
        using (var layer = new PointAsk.AreaLayer(new Rectangle(point, new Size(40, 40)), 1, null, point, null)) {
            Check(Affinity(layer.Handle) == 0, "Mark missing over remote desktop");
            SendMessage(layer.Handle, global::Trigger.Clear, IntPtr.Zero, IntPtr.Zero);
            Check(Affinity(layer.Handle) == Hidden, "A fading mark stays in the next picture");
        }
    }

    static void CheckArea(Point point) {
        using (var picker = new Picker(point, mark: true)) {
            Check(picker.Line("down") == "{\"type\":\"down\"}", "No preparation");
            Check(picker.Line("click") == "{\"type\":\"click\"}", "No release");
            var spot = json.Deserialize<Selection>(picker.Line("spot"));
            Check(spot.marked && spot.rect == new Rectangle(point, new Size(120, 60)) &&
                spot.spot == new Point(point.X + 120, point.Y + 60), "Wrong release corner");
            using (var crop = Decode(Photos(picker)[0])) {
                Check(crop.Size == spot.rect.Size && crop.GetPixel(1, 1).ToArgb() == Color.Coral.ToArgb(), "Selection in picture");
            }
            var window = Window(picker.process, r => r == spot.rect);
            Check(window != IntPtr.Zero && (GetWindowLong(window, -20) & 0x80020) == 0x80020, "Selection lost or taking input");
            picker.Write(new { type = "clear" });
            // Throws when only the end of the process gives it back.
            key.WaitOne(5000);
            key.ReleaseMutex();
            picker.Disconnect();
            picker.Exit();
        }
    }

    static EventWaitHandle passed;
    public static void Passed() { passed.Set(); }

    // True once a hook has seen the step and let it through.
    static bool Wheel(Picker picker, Point at, int wait) {
        picker.process.Refresh();
        foreach (ProcessThread thread in picker.process.Threads) PostThreadMessage(thread.Id, 0x20a, 0, at.Y << 16 | at.X & 65535);
        return passed.WaitOne(wait);
    }

    static void CheckHandoff(Point point) {
        using (var work = new Form())
        using (var box = new Form()) {
            ownWindow = work.Handle;
            using (var picker = new Picker(point, mark: true)) {
                ownWindow = IntPtr.Zero;
                foreach (var step in new[] { "down", "click", "spot" }) picker.Line(step);
                Photos(picker);
                picker.Front(box);
                Check(Take(5000), "Esc kept after the box took focus");
                key.ReleaseMutex();
                taken.Reset();
                picker.Return();
                Check(taken.WaitOne(0), "An Esc during the handoff could reach the work window");
                Check(picker.Line("empty") == "empty" && picker.Line("focus") == work.Handle.ToString(), "Wrong return window");
                Check(Take(5000), "Esc kept after focus returned");
                key.ReleaseMutex();
                picker.Return();
                picker.Disconnect();
                picker.Exit();
            }
        }
    }

    static void CheckLeaves(Point point) {
        var area = new Rectangle(point, new Size(120, 60));
        List<byte[]> asked = null;
        foreach (string end in new[] { "wheel beside the box", "wheel before the picture", "enter before the picture" })
        using (var box = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(point.X, point.Y + 100, 90, 70), TopMost = true })
        using (var picker = new Picker(point, mark: true)) {
            foreach (var step in new[] { "down", "click", "spot" }) picker.Line(step);
            var mark = Window(picker.process, r => r == area);
            Check(mark != IntPtr.Zero, "No square");
            if (asked == null) {
                asked = Photos(picker);
                box.Show();
                picker.Front(box);
                Until(() => Wheel(picker, new Point(box.Left + 40, box.Top + 30), 100), "Nothing sees the wheel over the box");
                Thread.Sleep(200);
                Check(IsWindowVisible(mark) && Affinity(mark) == 0, "Gone after a scroll in the box");
            }
            if (end.StartsWith("enter")) {
                picker.Return();
                Check(!IsWindowVisible(mark), "The mark outlived the keyboard handoff");
                int owner;
                Until(() => GetWindowThreadProcessId(mark, out owner) == 0, "The helper kept the full-screen drawing surface after Enter");
            }
            else Until(() => Wheel(picker, new Point(point.X + 20, point.Y + 20), 100), "Nothing sees the wheel");
            Until(() => !IsWindowVisible(mark), "The square stays: " + end);
            passed.Reset();
            Check(!Wheel(picker, point, 200), "Still listening for the wheel: " + end);
            if (box.Visible) Check(Bounds(box.Handle) == box.Bounds, "The box moved");
            else {
                var pictures = Photos(picker);
                Check(pictures.Count == 2 && pictures.Count == asked.Count, "Lost a picture: " + end);
                for (int i = 0; i < pictures.Count; i++)
                    Check(Convert.ToBase64String(pictures[i]) == Convert.ToBase64String(asked[i]), "Another picture: " + end);
            }
            // Neither a second Enter nor a press that came to nothing brings it back.
            foreach (var type in new[] { "cover", "uncover" }) picker.Write(new { type });
            picker.Return();
            Check(!IsWindowVisible(mark) && !picker.process.HasExited, "Back on the screen: " + end);
            picker.Write(new { type = "clear" });
            picker.Exit();
        }
    }

    // Like the real Esc key: one thread has it at a time, and one that ends gives it back.
    static Mutex key;
    static EventWaitHandle taken;

    public static bool Take(int wait = 0) {
        try { return key.WaitOne(wait); } catch (AbandonedMutexException) { return true; }
    }
    public static bool Register() { return Take() && taken.Set(); }
    public static bool Unregister() { key.ReleaseMutex(); return true; }

    static void Escape(Picker picker, string message) {
        picker.process.Refresh();
        foreach (ProcessThread thread in picker.process.Threads) PostThreadMessage(thread.Id, 0x312, 1, 0x1b0000);
        picker.Answer(27, message);
    }

    static void CheckEscape(Point point) {
        taken.Reset();
        using (var marked = new Picker(point, mark: true)) {
            Check(taken.WaitOne(5000), "Esc not taken at the release");
            var mark = IntPtr.Zero;
            Until(() => (mark = Window(marked.process, r => r.Location == point)) != IntPtr.Zero, "No square");
            Escape(marked, "Esc lost before the box is there");
            Until(() => !IsWindowVisible(mark), "The square waits for a busy app");
        }
        using (Form box = new Form(), other = new Form())
        using (var picker = new Picker(point)) {
            SetProp(box.Handle, "Away", box.Handle);
            foreach (var step in new[] { "release", "click", "spot" }) picker.Line(step);
            Photos(picker);
            picker.Front(box);
            Escape(picker, "Esc lost on a box without the keyboard");
            using (var next = new Picker(point)) {
                foreach (var step in new[] { "release", "click", "spot" }) next.Line(step);
                Photos(next);
                taken.Reset();
                picker.Return();
                Check(taken.WaitOne(5000), "Esc not handed to the next question");
                next.Front(box);
                NotifyWinEvent(3, box.Handle, 0, 0);
                Check(Take(5000), "Esc kept from the box");
                key.ReleaseMutex();
                foreach (var front in new[] { other, box, other }) NotifyWinEvent(3, front.Handle, 0, 0);
                next.Return();
                Check(!taken.WaitOne(100), "Esc taken from another window");
                next.Disconnect();
                next.Exit();
            }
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
