using System;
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

class PickerTest {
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
    [DllImport("user32")] static extern IntPtr SendMessage(IntPtr window, int message, int w, int l);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr window, out Edges rect);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr window, IntPtr after, string type, string title);
    [DllImport("user32")] static extern bool EnumWindows(Visit check, IntPtr data);
    delegate bool Visit(IntPtr window, IntPtr data);
    struct Edges { public int left, top, right, bottom; }

    static readonly string directory = AppDomain.CurrentDomain.BaseDirectory;
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    static string desktop;
    static Rectangle screen;
    static int width;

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

    class Picker : IDisposable {
        readonly AnonymousPipeServerStream input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
        public readonly AnonymousPipeServerStream output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
        public readonly Process process;
        public readonly IntPtr window;

        public Picker(bool trace, string accent = "#0e82f7") {
            process = Start(Path.Combine(directory, "point-ask.exe"), "", new Startup {
                flags = 0x101, input = input.ClientSafePipeHandle.DangerousGetHandle(),
                output = output.ClientSafePipeHandle.DangerousGetHandle()
            });
            input.DisposeLocalCopyOfClientHandle();
            output.DisposeLocalCopyOfClientHandle();
            try {
                Write(new { name = "Horizon", accent, face = "", title = "Ask", untitled = "Untitled window" });
                string line = Line();
                Check(line == "{\"type\":\"ready\"}", "No ready line");
                if (trace) Console.WriteLine(line);
                window = Window(process, r => r == screen);
                Check(window != IntPtr.Zero, "Missing input window");
                Check(Window(process, r => r.Width < 600 && r.Height < 180) != IntPtr.Zero, "Missing pointer");
            } catch { Dispose(); throw; }
        }

        public void Write(object value) {
            var bytes = Encoding.UTF8.GetBytes(json.Serialize(value) + "\n");
            input.Write(bytes, 0, bytes.Length);
            input.Flush();
        }

        public string Line() {
            var read = Task.Run(() => {
                using (var bytes = new MemoryStream()) {
                    int b;
                    while ((b = output.ReadByte()) >= 0 && b != 10) bytes.WriteByte((byte)b);
                    return Encoding.UTF8.GetString(bytes.ToArray());
                }
            });
            Check(read.Wait(5000), "Picker did not answer");
            return read.Result;
        }

        public void Mouse(Point point, int message) {
            int xy = ((point.X - screen.X) & 65535) | ((point.Y - screen.Y) << 16);
            SendMessage(window, message, 0, xy);
        }

        public void Exit() {
            Check(process.WaitForExit(3000) && process.ExitCode == 0 && output.ReadByte() < 0, "Unexpected output or exit");
        }

        public void Disconnect() { input.Close(); }

        public void Dispose() {
            input.Dispose();
            if (!process.WaitForExit(1000)) { process.Kill(); process.WaitForExit(); }
            process.Dispose();
            output.Dispose();
        }
    }

    class Picture { public string type { get; set; } public int bytes { get; set; } public string text { get; set; } }
    class Selection { public string type { get; set; } public string name { get; set; } public Rectangle rect { get; set; } }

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
    }

    static void MoveWhileBlocked(Picker picker, Point point) {
        var slow = new Point(point.X + 170, point.Y);
        try {
            armed.Set();
            picker.Mouse(slow, 0x200);
            Check(requested.WaitOne(4000), "Accessibility request missing");
            picker.Mouse(point, 0x200);
            Check(Window(picker.process, r => r.Contains(point) && !r.Contains(slow) && r.Width < 240) != IntPtr.Zero,
                "Pointer blocked by accessibility");
        } finally { release.Set(); }
    }

    static Bitmap Pick(Rectangle target, string name, string text, bool trace, bool right, string accent = "#0e82f7") {
        using (var picker = new Picker(trace, accent)) {
            var point = new Point(target.X + target.Width / 2, target.Y + target.Height / 2);
            if (trace) MoveWhileBlocked(picker, point);
            else picker.Mouse(point, 0x200);
            Until(() => Window(picker.process, r => r.Contains(target) && r.Width < target.Width + 500 &&
                r.Height < target.Height + 240) != IntPtr.Zero, "Missing highlight for " + target);
            picker.Mouse(point, right ? 0x204 : 0x201);
            picker.Mouse(point, right ? 0x205 : 0x202);
            var line = picker.Line();
            Until(() => !IsWindowVisible(picker.window), "Input window still active");
            IntPtr layer = Window(picker.process, r => r.Contains(target));
            Check(layer != IntPtr.Zero && (GetWindowLong(layer, -20) & 0x80020) == 0x80020, "Highlight intercepts clicks");
            if (trace) Console.WriteLine(line);
            var spot = json.Deserialize<Selection>(line);
            Check(spot.type == "spot" && spot.name == name && target.Contains(spot.rect) && spot.rect.Width >= target.Width - 6 &&
                spot.rect.Height >= target.Height - 6, "Wrong selection " + line);
            line = picker.Line();
            if (trace) Console.WriteLine(line);
            var photo = json.Deserialize<Picture>(line);
            Check(photo.type == "picture" && photo.text == text, "Wrong text " + line);
            var bytes = new BinaryReader(picker.output).ReadBytes(photo.bytes);
            picker.Write(new { type = "clear" });
            Until(() => Window(picker.process, r => true) == IntPtr.Zero, "Highlight still visible");
            picker.Write(new { type = "close" });
            picker.Exit();
            using (var stream = new MemoryStream(bytes))
            using (var image = new Bitmap(stream)) {
                Check(image.Width <= 1920 && image.Height <= 1920, "Oversize image");
                return new Bitmap(image);
            }
        }
    }

    // The top of the ring drawn around a click at x, y of the test window.
    static Point Ring(Bitmap image, IntPtr window, int x, int y) {
        double ratio = (double)image.Width / width;
        return new Point((int)Math.Round(x * ratio), (int)Math.Round(y * ratio - Math.Max(16, 24 * GetDpiForWindow(window) / 96.0 * ratio)));
    }

    static void Exercise(string kind, Point origin) {
        string exe = Assembly.GetExecutingAssembly().Location;
        using (var fixture = Start(exe, desktop + " " + kind + " " + origin.X + " " + origin.Y, new Startup())) {
            try {
                Until(() => Window(fixture, r => r.Location == origin) != IntPtr.Zero, "No fixture");
                VerifyDesktop();
                var window = Window(fixture, r => r.Location == origin);
                width = Bounds(window).Width;
                if (kind == "wpf") {
                    double dpi = GetDpiForWindow(window) / 96.0;
                    Pick(new Rectangle(origin.X + (int)(60 * dpi), origin.Y + (int)(70 * dpi), (int)(230 * dpi), (int)(56 * dpi)), "Review", "Review", false, true).Dispose();
                    return;
                }
                if (kind == "framed") {
                    using (var image = Pick(Bounds(FindWindowEx(window, IntPtr.Zero, null, "Save")), "Save", "Save", false, false)) {
                        Check(image.Width < width, "Invisible border in picture");
                        foreach (int x in new[] { 1, image.Width - 2 })
                            Check(image.GetPixel(x, image.Height / 2).GetBrightness() > 0.5, "Dark edge in picture at " + x);
                    }
                    return;
                }
                using (var image = Pick(new Rectangle(origin.X + 60, origin.Y + 70, 200, 40), "Operating profit", "Operating profit", true, false)) {
                    double ratio = (double)image.Width / width;
                    Check(image.Width == Math.Min(width, 1920) && image.GetPixel((int)(500 * ratio), (int)(120 * ratio)).G > 200,
                        "Cover in picture or wrong size");
                    var ring = Ring(image, window, 160, 90);
                    var mark = image.GetPixel(ring.X, ring.Y);
                    Check(mark.B > 215 && mark.R < 90, "Missing spot");
                }
                Pick(new Rectangle(origin.X + 60, origin.Y + 150, 200, 80), "Notes", "Middle line", false, true).Dispose();
                // A pale bot on a white window still leaves a mark that can be seen.
                using (var image = Pick(new Rectangle(origin.X + 60, origin.Y + 260, 200, 32), "", "", false, false, "#EFE6DA")) {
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
        var form = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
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
        Application.Run(form);
    }

    static void Run() {
        VerifyDesktop();
        screen = SystemInformation.VirtualScreen;
        using (var picker = new Picker(false)) {
            SendMessage(picker.window, 0x100, 27, 0);
            picker.Exit();
        }
        using (var picker = new Picker(false)) {
            picker.Disconnect();
            picker.Exit();
        }
        using (var picker = new Picker(false)) {
            picker.Mouse(screen.Location, 0x202);
            picker.Exit();
        }
        using (var own = new Form { StartPosition = FormStartPosition.Manual, Location = screen.Location }) {
            own.Show();
            using (var picker = new Picker(false)) {
                picker.Mouse(new Point(own.Left + 30, own.Top + 60), 0x205);
                picker.Exit();
            }
        }
        Connect();
        var displays = Screen.AllScreens;
        Exercise("form", new Point(displays[0].Bounds.Left + 20, displays[0].Bounds.Top + 30));
        Exercise("framed", new Point(displays[0].Bounds.Left + 20, displays[0].Bounds.Top + 30));
        var last = displays[displays.Length - 1];
        Exercise("wpf", new Point(last.Bounds.Left + 40, last.Bounds.Top + 60));
    }

    [STAThread]
    static int Main(string[] args) {
        try {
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
