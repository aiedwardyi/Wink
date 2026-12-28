using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

partial class PickerTest {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup {
        public int size;
        public string reserved, desktop, title;
        public int x, y, w, h, columns, rows, fill, flags;
        public short show, length;
        public IntPtr data, input, output, error;
    }
    struct Child { public IntPtr process, thread; public int pid, tid; }
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, int access, IntPtr security);
    [DllImport("user32")] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int length, out int needed);
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder args, IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string dir, ref Startup start, out Child child);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32")] static extern bool PostMessage(IntPtr window, int message, int w, int l);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr window, out Edges rect);
    [DllImport("user32")] static extern IntPtr GetWindow(IntPtr window, int relation);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr window, IntPtr after, string type, string title);
    [DllImport("user32")] static extern bool EnumWindows(Visit check, IntPtr data);
    delegate bool Visit(IntPtr window, IntPtr data);
    struct Edges { public int left, top, right, bottom; }

    static readonly string directory = AppDomain.CurrentDomain.BaseDirectory;
    static JavaScriptSerializer json;
    static string desktop;
    static string browser;
    static readonly string executable = Assembly.GetExecutingAssembly().Location;
    static readonly int pid = Process.GetCurrentProcess().Id;
    static Point location;
    static bool excluded, fronted;
    static IntPtr ownWindow;

    static void Check(bool ok, string message) {
        if (!ok) throw new Exception(message);
    }

    static void VerifyDesktop() {
        var name = new StringBuilder(100);
        int n;
        Check(GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, name, 200, out n) &&
            name.ToString() == desktop && desktop.StartsWith("PickTest"), "Wrong desktop");
    }

    static Process Start(string file, string args, Startup start) {
        start.size = Marshal.SizeOf(start);
        start.desktop = "WinSta0\\" + desktop;
        var cmd = new StringBuilder("\"" + file + "\" " + args);
        Child child;
        Check(CreateProcess(file, cmd, IntPtr.Zero, IntPtr.Zero, start.flags != 0, 0x08000000,
            IntPtr.Zero, directory, ref start, out child), "Launch failed");
        try {
            var process = Process.GetProcessById(child.pid);
            Check(process.Handle != IntPtr.Zero, "Missing process handle");
            return process;
        }
        finally { CloseHandle(child.process); CloseHandle(child.thread); }
    }

    static Rectangle Bounds(IntPtr window) {
        Edges r;
        GetWindowRect(window, out r);
        return Rectangle.FromLTRB(r.left, r.top, r.right, r.bottom);
    }

    static IntPtr Window(Process process, Predicate<Rectangle> match) {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
            int pid;
            if (GetWindowThreadProcessId(window, out pid) != 0 && pid == process.Id &&
                IsWindowVisible(window) && match(Bounds(window))) found = window;
            return found == IntPtr.Zero;
        }, IntPtr.Zero);
        return found;
    }

    static void Until(Func<bool> done, string message) {
        var clock = Stopwatch.StartNew();
        while (!done()) {
            Check(clock.ElapsedMilliseconds < 4500, message);
            Thread.Sleep(1);
        }
    }

    static void Gestures() {
        var shown = new IntPtr(11);
        Check(global::Trigger.ShouldRestore(shown, shown, 17, 17), "Return focus");
        Check(!global::Trigger.ShouldRestore(shown, new IntPtr(22), 17, 17), "Already switched windows");
        Check(!global::Trigger.ShouldRestore(shown, shown, 17, 18), "Replaced window");
        const int move = 0x200, left = 0x201, down = 0x204, up = 0x205;
        const int alt = 1, ctrl = 2, shift = 4, win = 8, heldLeft = 16;
        var gesture = new Gesture(4, 6);
        foreach (int keys in new[] { 0, alt | ctrl, alt | shift, alt | win, alt | heldLeft }) {
            Check(gesture.Handle(down, 10, 20, keys, false, 0) == Decision.Pass, "Other chord");
            Check(gesture.Handle(up, 10, 20, alt, false, 0) == Decision.Pass, "Stray release");
        }
        foreach (var type in new[] { "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "own" }) {
            Check(gesture.Handle(down, 10, 20, alt, false, 0) == Decision.Hold, type);
            Check(gesture.Handle(up, 10, 20, alt, false, 0) == Decision.Click, type);
            gesture.Handle(down, 10, 20, alt, true, 0);
            Check(gesture.Handle(move, 50, 60, alt, false, 0) == Decision.Begin, type);
            Check(gesture.Handle(up, 50, 60, 0, false, 0) == Decision.Area, "Mark over shell");
        }
        Check(gesture.Handle(down, 10, 20, alt, false, Gesture.Replay) == Decision.Pass, "Own press");
        Action press = () => Check(gesture.Handle(down, 10, 20, alt, false, 0) == Decision.Hold, "Missing press");
        press();
        Check(gesture.Handle(up, 10, 20, alt, false, Gesture.Replay) == Decision.Pass, "Own release");
        Check(gesture.Handle(move, 11, 21, alt, false, 0) == Decision.Hold, "Jitter");
        Check(gesture.Handle(up, 10, 20, alt, false, 0) == Decision.Click, "Click");
        Check(gesture.Handle(down, 10, 20, alt, false, 1234) == Decision.Hold &&
            gesture.Handle(up, 11, 19, alt, false, 1234) == Decision.Click, "Injected click");
        foreach (int x in new[] { -80, 100 }) foreach (int y in new[] { -60, 100 }) {
            press();
            Check(gesture.Handle(move, x, y, alt, false, 0) == Decision.Begin, "Start in any direction");
            Check(gesture.Handle(move, x, y, 0, false, 0) == Decision.Move, "Let Alt go during drag");
            Check(gesture.Handle(up, x, y, 0, false, 0) == Decision.Area, "Mark area");
        }
        press();
        Check(gesture.Handle(move, 14, 20, alt, false, 0) == Decision.Begin, "Drag threshold");
        Check(gesture.Handle(up, 29, 39, 0, false, 0) == Decision.Click && gesture.X == 10 && gesture.Y == 20, "Small shake");
        press();
        gesture.Limits(-20, 0, 50, 60, 1.5f);
        gesture.Handle(move, -500, 700, alt, false, 0);
        Check(gesture.Handle(up, -500, 700, 0, false, 0) == Decision.Area && gesture.X == -20 && gesture.Y == 60, "Display edge");
        press();
        gesture.Limits(-20, 0, 50, 60, 1.5f);
        gesture.Handle(move, 85, 90, alt, false, 0);
        Check(gesture.Handle(up, 39, 49, 0, false, 0) == Decision.Click, "Scaled shake");
        press();
        gesture.Reserved = Gesture.KeepsDrag("maya.exe");
        Check(gesture.Handle(move, 10, 14, alt, false, 0) == Decision.Replay &&
            gesture.Handle(up, 10, 12, alt, false, 0) == Decision.Pass, "Reserved drag");
        press();
        gesture.Reserved = true;
        Check(gesture.Handle(up, 10, 20, alt, false, 0) == Decision.Click, "Click in reserved program");
        press();
        Check(gesture.Handle(up, 10, 20, 0, false, 0) == Decision.Replay, "Released Alt");
        press();
        Check(gesture.Handle(up, 10, 20, alt | ctrl, false, 0) == Decision.Replay, "Added modifier");
        press();
        Check(gesture.Handle(left, 10, 20, alt, false, 0) == Decision.Replay &&
            gesture.Handle(up, 10, 20, alt, false, 0) == Decision.Pass, "Left press");
    }

    static void Report(string label, List<double> values) {
        values.Sort();
        int i = values.Count / 2;
        Console.WriteLine("{0} n={1} median={2:F6} max={3:F6}", label, values.Count,
            (values[i - 1] + values[i]) / 2, values[values.Count - 1]);
    }

    public static void Trigger() {
        VerifyDesktop();
        Connect();
        if (marking || holding || broken) { global::Trigger.Mark(location.X, location.Y, !marking, ownWindow); return; }
        if (excluded) {
            Check(global::Trigger.IsCard(ownWindow), "Target should be excluded");
            global::Trigger.Line("excluded");
            return;
        }
        if (location.IsEmpty) {
            var moves = new List<double>(10000);
            var data = Marshal.AllocHGlobal(32);
            try {
                Marshal.Copy(new byte[32], 0, data, 32);
                var message = new IntPtr(0x200);
                global::Trigger.Mouse(0, message, data);
                for (int i = 0; i < 10000; i++) {
                    Marshal.WriteInt32(data, i);
                    long start = Stopwatch.GetTimestamp();
                    global::Trigger.Mouse(0, message, data);
                    moves.Add((Stopwatch.GetTimestamp() - start) * 1000.0 / Stopwatch.Frequency);
                }
                Report("move ms", moves);
            } finally { Marshal.FreeHGlobal(data); }
            return;
        }
        Check(!(ownWindow == IntPtr.Zero ? global::Trigger.Excluded(location.X, location.Y) : global::Trigger.IsCard(ownWindow)), "Missing target");
        if (ownWindow != IntPtr.Zero) {
            PointAsk.Start(ownWindow, location.X, location.Y);
            var shake = new Drag();
            shake.Move(location.X + 6, location.Y + 6);
            shake.Start(location.X, location.Y, ownWindow, 0, "");
            Until(() => shake.Handle != IntPtr.Zero, "No small mark");
            shake.Finish(true);
        }
        if (fronted) Until(() => global::Trigger.Focused != IntPtr.Zero, "No box before the click");
        long released = Stopwatch.GetTimestamp();
        global::Trigger.Click(location.X, location.Y);
        global::Trigger.Line(released.ToString());
    }

    class Picker : IDisposable {
        readonly AnonymousPipeServerStream input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
        readonly AnonymousPipeServerStream answers = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
        public readonly AnonymousPipeServerStream output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
        public readonly Process process;

        public Picker(Point? point, bool trace = false, string accent = "#0e82f7", bool exclude = false, bool mark = false, Form card = null, string mode = "trigger") {
            string file = point.HasValue ? executable : Path.Combine(directory, "point-ask.exe");
            string args = pid.ToString();
            if (point.HasValue) args += " " + desktop + (exclude ? " exclude " : mark ? " mark " : card != null ? " front " : " " + mode + " ") + point.Value.X + " " + point.Value.Y;
            if (ownWindow != IntPtr.Zero) args += " " + ownWindow;
            process = Start(file, args, new Startup {
                flags = 0x101, input = input.ClientSafePipeHandle.DangerousGetHandle(),
                output = output.ClientSafePipeHandle.DangerousGetHandle(),
                error = answers.ClientSafePipeHandle.DangerousGetHandle()
            });
            input.DisposeLocalCopyOfClientHandle();
            answers.DisposeLocalCopyOfClientHandle();
            output.DisposeLocalCopyOfClientHandle();
            try {
                Write(new { accent, untitled = "Untitled window" });
                string line = Line("ready");
                Check(line == "{\"type\":\"ready\"}", "No ready line");
                if (trace) Console.WriteLine(line);
                if (!point.HasValue) Check(Window(process, r => true) == IntPtr.Zero, "Visible before click");
                if (card != null) Front(card);
            } catch { Dispose(); throw; }
        }

        public void Front(Form card) {
            string handle = card.Handle.ToString();
            Write(new { type = "front", window = handle });
            Check(Line("empty input") == "empty" && Line("focus") == handle, "Wrong focus target");
        }

        public void Write(object value) {
            var bytes = Encoding.UTF8.GetBytes(json.Serialize(value) + "\n");
            input.Write(bytes, 0, bytes.Length);
            input.Flush();
        }

        public void Return() {
            Write(new { type = "return" });
            Answer(1, "No answer to a closed question");
        }

        public void Answer(int expected, string message) {
            var answer = Task.Run(() => answers.ReadByte());
            Check(answer.Wait(5000) && answer.Result == expected, message);
        }

        public string Line(string expected) {
            var read = Task.Run(() => {
                using (var bytes = new MemoryStream()) {
                    int b;
                    while ((b = output.ReadByte()) >= 0 && b != 10) bytes.WriteByte((byte)b);
                    return Encoding.UTF8.GetString(bytes.ToArray());
                }
            });
            Check(read.Wait(5000), "No " + expected + " from helper");
            return read.Result;
        }

        public void Exit() {
            Check(process.WaitForExit(3000) && process.ExitCode == 0 && output.ReadByte() < 0, "Unexpected output or exit");
        }

        public void Disconnect() { input.Close(); }

        public void Dispose() {
            input.Dispose();
            if (!process.WaitForExit(1000)) { process.Kill(); process.WaitForExit(); }
            process.Dispose();
            answers.Dispose();
            output.Dispose();
        }
    }

    class Picture { public string type { get; set; } public int[] bytes { get; set; } public string text { get; set; } public string name { get; set; } }
    class Selection { public bool marked { get; set; } public string type { get; set; } public Point spot { get; set; } public Rectangle rect { get; set; } }

    class SlowButton : Button {
        protected override void WndProc(ref Message message) {
            if (message.Msg == 0x3d && armed.WaitOne(0)) {
                requested.Set();
                release.WaitOne();
            }
            base.WndProc(ref message);
        }
    }

    static EventWaitHandle armed, requested, release;

    static void Connect() {
        armed = new EventWaitHandle(false, EventResetMode.ManualReset, desktop + "Arm");
        requested = new EventWaitHandle(false, EventResetMode.ManualReset, desktop + "Request");
        release = new EventWaitHandle(false, EventResetMode.ManualReset, desktop + "Release");
        key = new Mutex(false, desktop + "Key");
        taken = new EventWaitHandle(false, EventResetMode.AutoReset, desktop + "Taken");
        passed = new EventWaitHandle(false, EventResetMode.AutoReset, desktop + "Passed");
    }

    static void CheckReturned(Point point) {
        foreach (string mode in new[] { "hold", "trigger", "broken" }) {
            using (var picker = new Picker(point, mode: mode))
            using (var left = new MemoryStream()) {
                picker.Line("gesture");
                if (mode != "broken") picker.Disconnect();
                Check(Task.Run(() => picker.output.CopyTo(left)).Wait(5000), "Still running: " + mode);
                Check(Encoding.ASCII.GetString(left.ToArray()).Contains(mode == "trigger" ? "mouse 24" : "mouse 8"), "Press lost: " + mode);
            }
        }
    }

    static Bitmap Pick(Rectangle target, string name, string text, bool trace = false, string accent = "#0e82f7",
        bool slow = false, List<double> times = null, Form card = null, bool early = false, bool words = true) {
        var point = new Point(target.X + target.Width / 2, target.Y + target.Height / 2);
        if (slow) {
            requested.Reset();
            release.Reset();
            armed.Set();
        }
        using (var picker = new Picker(point, trace, accent, card: early ? card : null)) {
            string line;
            try {
                long start = long.Parse(picker.Line("release"));
                line = picker.Line("click");
                Check(line == "{\"type\":\"click\"}", "Missing click " + line);
                if (trace) Console.WriteLine(line);
                line = picker.Line("spot");
                if (times != null) times.Add((Stopwatch.GetTimestamp() - start) * 1000.0 / Stopwatch.Frequency);
                if (trace) Console.WriteLine(line);
                var spot = json.Deserialize<Selection>(line);
                Check(spot.type == "spot" && spot.spot == point && spot.rect.Contains(point), "Wrong location " + line);
                if (slow) Check(requested.WaitOne(4000), "Missing lookup while blocked");
            } finally {
                armed.Reset();
                release.Set();
            }
            line = picker.Line("picture");
            if (trace) Console.WriteLine(line);
            var photo = json.Deserialize<Picture>(line);
            Check(photo.type == "picture" && (!words || photo.text == text && photo.name == name), "Wrong text " + line);
            var reader = new BinaryReader(picker.output);
            Check(photo.bytes.Length == 1, "A click sent " + photo.bytes.Length + " pictures");
            var bytes = reader.ReadBytes(photo.bytes[0]);
            Check(Window(picker.process, r => true) == IntPtr.Zero, "Plain click drew a layer");
            if (card != null && !early) picker.Front(card);
            // The end of the pipe alone must not repeat a click that got its box.
            if (!early) picker.Write(new { type = "clear" });
            picker.Disconnect();
            picker.Exit();
            using (var stream = new MemoryStream(bytes))
            using (var image = new Bitmap(stream)) {
                Check(image.Width <= 2560 && image.Height <= 2560, "Oversize image");
                return new Bitmap(image);
            }
        }
    }

    // The top of the ring drawn around a click at x, y of the test window.
    static Point Ring(Bitmap image, IntPtr window, int x, int y) {
        return new Point(x, y - (int)Math.Round(24 * GetDpiForWindow(window) / 96.0));
    }

    static void Exercise(string kind, Point origin) {
        using (var fixture = Start(executable, desktop + " " + kind + " " + origin.X + " " + origin.Y, new Startup())) {
            try {
                Until(() => Window(fixture, r => r.Location == origin) != IntPtr.Zero, "No fixture");
                VerifyDesktop();
                var window = Window(fixture, r => r.Location == origin);
                // The first lookup in a window can outlast the helper's wait for the words.
                Pick(new Rectangle(origin.X + 60, origin.Y + 70, 200, 40), "", "", words: false).Dispose();
                if (kind == "wpf") {
                    double dpi = GetDpiForWindow(window) / 96.0;
                    Pick(new Rectangle(origin.X + (int)(60 * dpi), origin.Y + (int)(70 * dpi), (int)(230 * dpi), (int)(56 * dpi)), "Review", "Review").Dispose();
                    return;
                }
                if (kind == "framed") {
                    using (var image = Pick(Bounds(FindWindowEx(window, IntPtr.Zero, null, "Save")), "Save", "Save")) {
                        Check(image.Width < Bounds(window).Width && image.Width > 400, "Not the window without its invisible border");
                        Check(image.GetPixel(image.Width / 2, image.Height - 20).ToArgb() == Color.Coral.ToArgb(), "Not the screen at the click");
                    }
                    return;
                }
                var blocked = new Rectangle(origin.X + 280, origin.Y + 70, 100, 40);
                if (browser != null) {
                    for (int i = 0; i < 2; i++) {
                        var times = new List<double>();
                        for (int n = 0; n < 20; n++) {
                            if (i == 0) Pick(new Rectangle(origin.X + 60, origin.Y + 70, 200, 40),
                                "Operating profit", "Operating profit", times: times).Dispose();
                            else Pick(blocked, "Stale", "Stale", slow: true, times: times).Dispose();
                        }
                        Report(i == 0 ? "form ms" : "blocked ms", times);
                    }
                    return;
                }
                Pick(blocked, "Stale", "Stale", slow: true).Dispose();
                using (var card = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
                    Bounds = new Rectangle(origin.X + 60, origin.Y + 440, 300, 60), TopMost = true }) {
                    card.Show();
                    foreach (bool early in new[] { true, false })
                        Pick(new Rectangle(origin.X + 60, origin.Y + 70, 200, 40), "Operating profit", "Operating profit", card: card, early: early).Dispose();
                }
                using (var image = Pick(new Rectangle(origin.X + 60, origin.Y + 70, 200, 40), "Operating profit", "Operating profit", true)) {
                    Check(image.Size == new Size(2048, 420) && image.GetPixel(500, 120).G > 200, "Cover in picture or not the whole window");
                    Check(image.GetPixel(60, 90).B > 200, "Missing item");
                    var ring = Ring(image, window, 160, 90);
                    var mark = image.GetPixel(ring.X, ring.Y);
                    Check(mark.B > 215 && mark.R < 90, "Missing spot");
                }
                Pick(new Rectangle(origin.X + 60, origin.Y + 150, 200, 80), "Notes", "Middle line").Dispose();
                // A pale bot on a white window still leaves a mark that can be seen.
                using (var image = Pick(new Rectangle(origin.X + 60, origin.Y + 260, 200, 32), "", "", accent: "#EFE6DA")) {
                    var ring = Ring(image, window, 160, 276);
                    float darkest = 1;
                    for (int i = -4; i <= 4; i++) darkest = Math.Min(darkest, image.GetPixel(ring.X, ring.Y + i).GetBrightness());
                    Check(darkest < 0.35, "Spot lost on white: " + darkest);
                }
            } finally {
                if (!fixture.HasExited) fixture.Kill();
                fixture.WaitForExit();
            }
        }
    }

    static void Fixture(string kind, Point origin) {
        if (kind == "wpf") {
            var app = new System.Windows.Application();
            var window = new System.Windows.Window {
                ResizeMode = System.Windows.ResizeMode.NoResize,
                WindowStyle = System.Windows.WindowStyle.None, Title = "Plan", Width = 600, Height = 450,
                Left = origin.X, Top = origin.Y
            };
            window.Content = new System.Windows.Controls.Button {
                Content = "Review", Width = 230, Height = 56, Margin = new System.Windows.Thickness(60, 70, 0, 0),
                HorizontalAlignment = System.Windows.HorizontalAlignment.Left, VerticalAlignment = System.Windows.VerticalAlignment.Top
            };
            window.SourceInitialized += delegate {
                var scale = System.Windows.PresentationSource.FromVisual(window).CompositionTarget.TransformToDevice.M11;
                window.Left = origin.X / scale;
                window.Top = origin.Y / scale;
            };
            app.Run(window);
            return;
        }
        if (kind == "framed") {
            var framed = new Form { StartPosition = FormStartPosition.Manual, Bounds = new Rectangle(origin.X, origin.Y, 500, 300), Text = "Budget", BackColor = Color.White };
            framed.Controls.Add(new Button { Text = "Save", Bounds = new Rectangle(60, 70, 200, 40) });
            Application.Run(framed);
            return;
        }
        Connect();
        var form = new WideForm { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(origin.X, origin.Y, 2048, 420), Text = "Forecast", BackColor = Color.White };
        form.Controls.Add(new SlowButton { Text = "Stale", Bounds = new Rectangle(280, 70, 100, 40) });
        form.Controls.Add(new Button { Text = "Operating profit", Bounds = new Rectangle(60, 70, 200, 40) });
        form.Controls.Add(new TextBox { Multiline = true, AccessibleName = "Notes", Text = "First line\r\nMiddle line\r\nLast line",
            Bounds = new Rectangle(60, 150, 200, 80), Font = new Font("Segoe UI", 20, GraphicsUnit.Pixel) });
        form.Controls.Add(new TextBox { PasswordChar = '*', Text = "private", AccessibleName = "private",
            AutoSize = false, Bounds = new Rectangle(60, 260, 200, 32) });
        var cover = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, Text = "Forecast",
            Bounds = new Rectangle(origin.X + 400, origin.Y + 30, 250, 200), BackColor = Color.Red };
        form.Shown += delegate { cover.Show(); };
        SetWindowPos(form.Handle, IntPtr.Zero, origin.X, origin.Y, 2048, 420, 0x14);
        Application.Run(form);
    }

    static void Pages() {
        var times = new List<double>();
        var path = Path.Combine(directory, "test.html");
        File.WriteAllText(path, "<button style='position:absolute;left:100px;top:90px;width:180px;height:60px'>Review</button>" +
            "<script>requestAnimationFrame(()=>requestAnimationFrame(()=>document.title='Review page'))</script>");
        var args = "--user-data-dir=\"" + Path.Combine(directory, desktop) + "\" --no-first-run --no-default-browser-check " +
            "--disable-background-networking --disable-sync --disable-component-update --disable-extensions " +
            "--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --host-resolver-rules=\"MAP * ~NOTFOUND\" " +
            "--window-position=55,60 --window-size=760,580 --force-device-scale-factor=1 --app=" + new Uri(path).AbsoluteUri;
        for (int i = 0; i < 20; i++) {
            using (var page = Start(browser, args, new Startup())) {
                IntPtr window = IntPtr.Zero;
                try {
                    Until(() => {
                        window = Window(page, box => box.Width >= 700 && box.Height >= 550);
                        var title = new StringBuilder(100);
                        return window != IntPtr.Zero && GetWindowText(window, title, title.Capacity) > 0 &&
                            title.ToString().StartsWith("Review page");
                    }, "No page");
                    var view = FindWindowEx(window, IntPtr.Zero, "Chrome_RenderWidgetHostHWND", null);
                    Check(view != IntPtr.Zero, "No document");
                    var r = Bounds(view);
                    Pick(new Rectangle(r.X + 100, r.Y + 90, 180, 60), "Review", "Review", times: times).Dispose();
                } finally {
                    if (window != IntPtr.Zero) PostMessage(window, 0x10, 0, 0);
                    if (!page.WaitForExit(4000)) { page.Kill(); page.WaitForExit(); }
                }
            }
        }
        Report("page ms", times);
    }

    static void Run() {
        VerifyDesktop();
        Connect();
        Gestures();
        PictureTests();
        json = new JavaScriptSerializer();
        // Windows hides the first window of a process that was started hidden.
        using (var first = new Form()) first.Show();
        using (var own = new Form { StartPosition = FormStartPosition.Manual, Location = Screen.PrimaryScreen.Bounds.Location }) {
            own.Show();
            Check(IsWindowVisible(own.Handle), "No window to point at");
            CheckArea(new Point(own.Left + 30, own.Top + 60));
            CheckEscape(new Point(own.Left + 30, own.Top + 60));
            CheckHandoff(new Point(own.Left + 30, own.Top + 60));
            CheckLeaves(new Point(own.Left + 30, own.Top + 60));
            CheckReturned(new Point(own.Left + 30, own.Top + 60));
            CheckNext(new Point(own.Left + 30, own.Top + 60));
            own.Controls.Add(new Button { Text = "Private", Bounds = new Rectangle(0, 0, 150, 60) });
            ownWindow = own.Handle;
            Pick(Bounds(own.Controls[0].Handle), "", "", card: own).Dispose();
            using (var picker = new Picker(new Point(own.Left + 30, own.Top + 60), exclude: true)) {
                Check(picker.Line("exclusion") == "excluded", "Question box intercepted");
                picker.Disconnect();
                picker.Exit();
            }
        }
        ownWindow = IntPtr.Zero;
        using (var picker = new Picker(null)) {
            picker.Return();
            foreach (ProcessModule module in picker.process.Modules) {
                string name = module.ModuleName;
                Check(!name.StartsWith("System.Drawing.", StringComparison.OrdinalIgnoreCase) &&
                    !name.StartsWith("System.Windows.Forms.", StringComparison.OrdinalIgnoreCase) &&
                    !name.StartsWith("UIAutomation", StringComparison.OrdinalIgnoreCase), "Loaded before click " + name);
            }
            if (browser != null || evidence != null) {
                picker.process.Refresh();
                Console.WriteLine("parked private={0:F2} MiB working={1:F2} MiB",
                    picker.process.PrivateMemorySize64 / 1048576.0, picker.process.WorkingSet64 / 1048576.0);
            }
            picker.Disconnect();
            picker.Exit();
        }
        if (evidence != null) { AreaFrames(); return; }
        if (browser != null) {
            using (var picker = new Picker(Point.Empty)) {
                Console.WriteLine(picker.Line("moves"));
                picker.Disconnect();
                picker.Exit();
            }
        }
        var displays = Screen.AllScreens;
        Exercise("form", new Point(displays[0].Bounds.Left + 20, displays[0].Bounds.Top + 30));
        if (browser != null) {
            Pages();
            return;
        }
        Exercise("framed", new Point(displays[0].Bounds.Left + 20, displays[0].Bounds.Top + 30));
        var last = displays[displays.Length - 1];
        Exercise("wpf", new Point(last.Bounds.Left + 40, last.Bounds.Top + 60));
    }

    [STAThread]
    static int Main(string[] args) {
        try {
            if (args.Length >= 5) {
                if (args.Length == 6) ownWindow = new IntPtr(long.Parse(args[5]));
                excluded = args[2] == "exclude";
                fronted = args[2] == "front";
                marking = args[2] == "mark";
                holding = args[2] == "hold";
                broken = args[2] == "broken";
                desktop = args[1];
                VerifyDesktop();
                location = new Point(int.Parse(args[3]), int.Parse(args[4]));
                global::Trigger.Main(new[] { args[0] });
                return 0;
            }
            if (args.Length == 2 && args[0] == "bench") browser = Path.GetFullPath(args[1]);
            if (args.Length == 2 && args[0] == "frames") evidence = Path.GetFullPath(args[1]);
            Check(SetProcessDpiAwarenessContext(new IntPtr(-4)), "DPI awareness");
            if (args.Length == 4) {
                desktop = args[0];
                VerifyDesktop();
                Fixture(args[1], new Point(int.Parse(args[2]), int.Parse(args[3])));
                return 0;
            }
            desktop = "PickTest" + Guid.NewGuid().ToString("N");
            var handle = CreateDesktop(desktop, IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
            Check(handle != IntPtr.Zero, "Could not isolate test");
            Exception error = null;
            var test = new Thread(() => {
                try {
                    Check(SetThreadDesktop(handle), "Could not attach to test desktop");
                    Run();
                } catch (Exception e) { error = e; }
            });
            test.SetApartmentState(ApartmentState.STA);
            test.Start();
            test.Join();
            CloseDesktop(handle);
            if (error != null) { Console.Error.WriteLine(error); return 1; }
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e);
            return 1;
        }
    }
}
