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

static partial class Trigger {
    struct XY { public int x, y; }
    struct Msg { public IntPtr window; public int message; public IntPtr w, l; public int time; public XY point; public int reserved; }
    delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] static extern IntPtr SetWindowsHookEx(int id, Hook callback, IntPtr module, int thread);
    [DllImport("user32")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32")] static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32")] static extern bool QueryPerformanceCounter(out long counter);
    [DllImport("user32")] static extern int GetMessage(out Msg msg, IntPtr window, int first, int last);
    [DllImport("user32")] static extern bool PostMessage(IntPtr window, int msg, IntPtr w, IntPtr l);
    [DllImport("user32")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32")] static extern int GetSystemMetrics(int index);
    [DllImport("user32")] static extern IntPtr WindowFromPoint(XY point);
    [DllImport("user32")] static extern IntPtr GetDesktopWindow();
    [DllImport("user32")] static extern IntPtr GetShellWindow();
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr window, int flag);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, [Out] char[] name, int length);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, int flags);
    struct MouseInput { public XY point; public uint data, flags, time; public IntPtr extra; }
    struct Input { public uint type; public MouseInput mouse; }
#if POINT_TEST
    static void SendInput(int count, ref Input input, int size) {
        if (count != 1 || size != (IntPtr.Size == 8 ? 40 : 28) || input.mouse.flags != 0 || input.type != 0) Environment.Exit(1);
        Line("empty");
    }
    static void SetForegroundWindow(IntPtr handle) { Line(handle.ToString()); }
#else
    [DllImport("user32")] static extern uint SendInput(int count, ref Input input, int size);
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr handle);
#endif
    [DllImport("user32")] static extern void keybd_event(byte key, byte scan, int flags, IntPtr extra);
    [DllImport("user32")] static extern void mouse_event(int flags, int x, int y, int data, IntPtr extra);

    const int Pick = 0x8001, Down = 0x8002, Cancel = 0x8004, Begin = 0x8005;
    static readonly Drag drag = new Drag();
    static bool marking;
    static readonly Hook callback = Mouse;
    static readonly char[] name = new char[64];
    static readonly IntPtr marker = new IntPtr(Gesture.Replay);
    static Gesture gesture;
    static uint parent, pid;
    static IntPtr window, previous;
    static uint previousOwner;
    static long released;
    static volatile string settings;
    internal static readonly Stream Output = Console.OpenStandardOutput();
    internal static volatile IntPtr Outline, Card;
    internal const int Clear = 0x8003;

    static bool Matches(char[] name, string value, int length) {
        if (value.Length != length) return false;
        for (int i = 0; i < length; i++) if (name[i] != value[i]) return false;
        return true;
    }

    internal static bool Excluded(int x, int y) {
        pid = 0;
        window = GetAncestor(WindowFromPoint(new XY { x = x, y = y }), 2);
        if (window == IntPtr.Zero || window == GetDesktopWindow() || window == GetShellWindow() ||
            GetWindowThreadProcessId(window, out pid) == 0 || pid == parent) return true;
        int n = GetClassName(window, name, name.Length);
        return Shell(name, n);
    }

    internal static bool Shell(char[] name, int n) {
        return n == 0 || Matches(name, "Progman", n) || Matches(name, "WorkerW", n) ||
            Matches(name, "Shell_TrayWnd", n) || Matches(name, "Shell_SecondaryTrayWnd", n);
    }

    struct Rect { public int l, t, r, b; }
    struct Monitor { public int size; public Rect bounds, work; public int flags; }
    [DllImport("user32")] static extern IntPtr MonitorFromPoint(XY point, uint flags);
    [DllImport("user32")] static extern bool GetMonitorInfo(IntPtr monitor, ref Monitor info);
    [DllImport("shcore")] static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
    [DllImport("kernel32")] static extern IntPtr OpenProcess(int access, bool inherit, uint pid);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

    static void PrepareDrag() {
        var monitor = MonitorFromPoint(new XY { x = gesture.StartX, y = gesture.StartY }, 2);
        var info = new Monitor { size = 40 };
        uint dpi, dy;
        if (GetMonitorInfo(monitor, ref info)) {
            var r = info.bounds;
            gesture.Limits(r.l, r.t, r.r, r.b, GetDpiForMonitor(monitor, 0, out dpi, out dy) == 0 ? dpi / 96f : 1);
        }
        if (pid == 0 || pid == parent) return;
        var process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return;
        try {
            int size = 1024;
            var path = new StringBuilder(size);
            if (QueryFullProcessImageName(process, 0, path, ref size))
                gesture.Reserved = Gesture.KeepsDrag(Path.GetFileName(path.ToString()));
        } finally { CloseHandle(process); }
    }

    static int Keys() {
        return (GetAsyncKeyState(18) < 0 ? 1 : 0) | (GetAsyncKeyState(17) < 0 ? 2 : 0) |
            (GetAsyncKeyState(16) < 0 ? 4 : 0) | (GetAsyncKeyState(91) < 0 || GetAsyncKeyState(92) < 0 ? 8 : 0) |
            (GetAsyncKeyState(1) < 0 ? 16 : 0);
    }

    internal static IntPtr Mouse(int code, IntPtr message, IntPtr data) {
        int m = message.ToInt32();
        if (code >= 0 && (gesture.Held || m == 0x204) && released == 0) {
            long extra = Marshal.ReadIntPtr(data, IntPtr.Size == 8 ? 24 : 20).ToInt64();
            int x = Marshal.ReadInt32(data), y = Marshal.ReadInt32(data, 4);
            int keys = gesture.Held && gesture.Dragging ? 0 : Keys();
            bool skip = m == 0x204 && extra != Gesture.Replay && keys == 1 && !gesture.Held && Excluded(x, y);
            switch (gesture.Handle(m, x, y, keys, skip, extra)) {
                case Decision.Hold:
                    if (m != 0x204) break;
                    previous = GetForegroundWindow();
                    GetWindowThreadProcessId(previous, out previousOwner);
                    PostMessage(IntPtr.Zero, Down, IntPtr.Zero, IntPtr.Zero);
                    // Mask a lone Alt before the user can let go of it.
                    keybd_event(0xe8, 0, 0, marker);
                    keybd_event(0xe8, 0, 2, marker);
                    return new IntPtr(1);
                case Decision.Begin:
                    PostMessage(IntPtr.Zero, Begin, IntPtr.Zero, IntPtr.Zero);
                    goto case Decision.Move;
                case Decision.Move:
                    drag.Move(gesture.X, gesture.Y);
                    break;
                case Decision.Area:
                    if (!marking) PostMessage(IntPtr.Zero, Begin, IntPtr.Zero, IntPtr.Zero);
                    drag.Move(gesture.X, gesture.Y);
                    Click(gesture.X, gesture.Y, true);
                    return new IntPtr(1);
                case Decision.Replay:
                    PostMessage(IntPtr.Zero, Cancel, IntPtr.Zero, IntPtr.Zero);
                    mouse_event(8, 0, 0, 0, marker);
                    if (m != 0x205) break;
                    mouse_event(16, 0, 0, 0, marker);
                    return new IntPtr(1);
                case Decision.Click:
                    Click(gesture.StartX, gesture.StartY);
                    return new IntPtr(1);
            }
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    static bool area;
    internal static void Click(int x, int y, bool marked = false) {
        area = marked;
        QueryPerformanceCounter(out released);
        PostMessage(IntPtr.Zero, Pick, new IntPtr(x), new IntPtr(y));
    }

    internal static void Line(string text) {
        var bytes = Encoding.UTF8.GetBytes(text + "\n");
        Output.Write(bytes, 0, bytes.Length);
        Output.Flush();
    }

    const string FrontCommand = "{\"type\":\"front\",\"window\":\"";
    static void Front(string line) {
        uint owner;
        long id;
        if (line.Length <= FrontCommand.Length + 2 || !long.TryParse(line.Substring(FrontCommand.Length,
            line.Length - FrontCommand.Length - 2), out id)) return;
        var handle = new IntPtr(id);
        if (GetWindowThreadProcessId(handle, out owner) == 0 || owner != parent) return;
        Card = handle;
        // Posted, so a mark that is just coming up on top still ends up right below the box.
        if (Outline != IntPtr.Zero) SetWindowPos(Outline, handle, 0, 0, 0, 0, 0x4013);
        Focus(handle);
    }

    static void Focus(IntPtr handle) {
        var input = new Input();
        SendInput(1, ref input, Marshal.SizeOf(input));
        SetForegroundWindow(handle);
    }

    internal static bool ShouldRestore(IntPtr shown, IntPtr front, uint originalOwner, uint owner) {
        return shown != IntPtr.Zero && front == shown && owner != 0 && owner == originalOwner;
    }

    static void Listen(StreamReader pipe) {
        string line;
        while ((line = pipe.ReadLine()) != null) {
            bool restore = line == "{\"type\":\"restore\"}";
            if (restore) {
                uint owner;
                GetWindowThreadProcessId(previous, out owner);
                if (ShouldRestore(Card, GetForegroundWindow(), previousOwner, owner)) Focus(previous);
                using (var ack = Console.OpenStandardError()) ack.WriteByte(1);
            }
            if (restore || line == "{\"type\":\"clear\"}") {
                if (Outline != IntPtr.Zero && PostMessage(Outline, Clear, IntPtr.Zero, IntPtr.Zero)) return;
                break;
            }
            if (line == "{\"type\":\"close\"}") break;
            if (line.StartsWith(FrontCommand, StringComparison.Ordinal)) Front(line);
            else settings = line;
        }
        Environment.Exit(0);
    }

    [STAThread]
    internal static void Main(string[] args) {
        if (args.Length == 0 || !uint.TryParse(args[0], out parent) || !SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        var pipe = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        settings = pipe.ReadLine();
        if (settings == null) return;
        new Thread(() => Listen(pipe)) { IsBackground = true }.Start();
        Thread.CurrentThread.Priority = ThreadPriority.Highest;
        gesture = new Gesture(GetSystemMetrics(68), GetSystemMetrics(69));
        var hook = SetWindowsHookEx(14, callback, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero) return;
        Line("{\"type\":\"ready\"}");
#if POINT_TEST
        PickerTest.Trigger();
#endif
        Msg msg;
        do {
            if (GetMessage(out msg, IntPtr.Zero, 0, 0) <= 0) return;
            if (msg.message == Down) {
                Line("{\"type\":\"down\"}");
                PrepareDrag();
            } else if (msg.message == Begin && !marking) {
                marking = true;
                drag.Start(gesture.StartX, gesture.StartY, window, pid, settings);
            } else if (msg.message == Cancel) {
                if (marking) {
                    // An abandoned selection has loaded drawing and must not stay parked.
                    UnhookWindowsHookEx(hook);
                    Line("{\"type\":\"cancel\",\"retire\":true}");
                    drag.Finish(true);
                    return;
                }
                Line("{\"type\":\"cancel\"}");
            }
        } while (msg.message != Pick || released == 0);
        UnhookWindowsHookEx(hook);
        Thread.CurrentThread.Priority = ThreadPriority.Normal;
        Line("{\"type\":\"click\"}");
        drag.Finish(!area);
        if (!area) Open(msg.w.ToInt32(), msg.l.ToInt32());
    }

    // Resolving the outline's field types would load drawing while parked.
    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    static void Open(int x, int y) {
        PointAsk.Open(window, pid, x, y, settings, released);
    }
}

static partial class PointAsk {
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr window, uint flag);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr window, out Edges rect);
    [DllImport("user32")] static extern bool GetWindowDisplayAffinity(IntPtr window, out uint affinity);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32")] static extern IntPtr MonitorFromPoint(Point point, uint flags);
    [DllImport("shcore")] static extern int GetDpiForMonitor(IntPtr monitor, int kind, out uint x, out uint y);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int length);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int SendMessage(IntPtr window, int message, int w, int l);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int SendMessage(IntPtr window, int message, int w, [In, Out] char[] line);
    [DllImport("user32")] static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    struct Edges { public int Left, Top, Right, Bottom; }

    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern IntPtr ChildWindowFromPointEx(IntPtr window, Point pt, int skip);
    [DllImport("user32")] static extern bool PostMessage(IntPtr window, int msg, int w, int l);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, int flags);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr window, int attr, out Edges value, int size);
    [DllImport("dwmapi")] static extern int DwmFlush();
    [DllImport("oleacc")] static extern int AccessibleObjectFromWindow(IntPtr window, uint id, ref Guid iid, out IAccessible item);

    delegate void WinEvent(IntPtr hook, int code, IntPtr window, int obj, int child, int thread, int time);
    [DllImport("user32")] static extern IntPtr SetWinEventHook(int first, int last, IntPtr module, WinEvent callback, int pid, int thread, int flags);
    [DllImport("user32")] static extern bool UnhookWinEvent(IntPtr hook);

    const int Located = 0x8001, Frame = 0x8002, Pending = 0x8004;
    const int Popup = unchecked((int)0x80000000), ToolTopmost = 0x88;

    sealed class Hit {
        public Point Spot;
        public IntPtr Window;
        public uint Process;
        public Rectangle Bounds, Rect;
        public string Name = "", App = "";
        public Bitmap Icon;
        public bool Password, Loading, CellValue;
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
                if (unit || role == AccessibleRole.Text) return;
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

    [DllImport("user32")] static extern bool UpdateLayeredWindow(IntPtr window, IntPtr screen, ref Point point, ref Size size,
        IntPtr dc, ref Point origin, int key, ref int blend, int flags);
    [DllImport("gdi32")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32")] static extern IntPtr SelectObject(IntPtr dc, IntPtr bitmap);
    [DllImport("gdi32")] static extern bool DeleteObject(IntPtr bitmap);
    [DllImport("gdi32")] static extern bool DeleteDC(IntPtr dc);

    sealed class Layer : NativeWindow {
        public volatile Hit Selection;
        readonly Stopwatch motion = new Stopwatch();
        bool fading, scheduled;
        byte alpha, start;
        IntPtr bitmap, hook;
        Rectangle bounds;

        public Layer(IntPtr hook) {
            this.hook = hook;
            // Per-pixel alpha, click-through, never activated.
            CreateHandle(new CreateParams { Style = Popup, ExStyle = ToolTopmost | 0x08080020 });
        }

        public void Paint(Rectangle bounds, Action<Graphics> draw) {
            this.bounds = bounds;
            using (var image = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppPArgb)) {
                using (var g = Graphics.FromImage(image)) {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                    g.TranslateTransform(-bounds.X, -bounds.Y);
                    draw(g);
                }
                bitmap = image.GetHbitmap(Color.FromArgb(0));
            }
        }

        void Present() {
            var dc = CreateCompatibleDC(IntPtr.Zero);
            var old = SelectObject(dc, bitmap);
            try {
                var origin = Point.Empty;
                var point = bounds.Location;
                var size = bounds.Size;
                int blend = 0x01000000 | alpha << 16;
                UpdateLayeredWindow(Handle, IntPtr.Zero, ref point, ref size, dc, ref origin, 0, ref blend, 2);
                // The question box often opens first and stays in front.
                if (!IsWindowVisible(Handle)) SetWindowPos(Handle, Trigger.Card != IntPtr.Zero ? Trigger.Card : new IntPtr(-1), 0, 0, 0, 0, 0x53);
            } finally {
                SelectObject(dc, old);
                DeleteDC(dc);
            }
        }

        void ReleaseBitmap() {
            if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
            bitmap = IntPtr.Zero;
        }

        protected override void WndProc(ref Message m) {
            switch (m.Msg) {
                case Pending: case Located:
                    if (m.Msg == Located && hook != IntPtr.Zero) {
                        UnhookWinEvent(hook);
                        hook = IntPtr.Zero;
                    }
                    if (fading) return;
                    ReleaseBitmap();
                    Highlight(Selection);
                    if (!motion.IsRunning) motion.Start();
                    break;
                case Trigger.Clear:
                    if (alpha == 0) { ReleaseBitmap(); Application.ExitThread(); return; }
                    if (bitmap == IntPtr.Zero) Highlight(Selection);
                    fading = true;
                    start = alpha;
                    motion.Restart();
                    break;
                case Frame:
                    scheduled = false;
                    if (bitmap == IntPtr.Zero) return;
                    break;
                default: base.WndProc(ref m); return;
            }
            double t = Math.Min(1, motion.Elapsed.TotalMilliseconds / (fading ? 100 : 140));
            double remaining = Math.Pow(1 - t, 3);
            alpha = (byte)(fading ? start * remaining : 255 * (1 - remaining));
            if (!fading || t < 1) Present();
            if (t == 1) {
                ReleaseBitmap();
                if (fading) Application.ExitThread();
                return;
            }
            if (!scheduled) {
                scheduled = true;
                Task.Run(() => { DwmFlush(); PostMessage(Handle, Frame, 0, 0); });
            }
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

    static int Px(int n) { return (int)Math.Round(n * scale); }

    static void Pill(Graphics g, Rectangle r, int radius, Color color) {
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

    static void Label(Graphics g, string text, Font font, Rectangle r, Brush ink) {
        using (var format = new StringFormat { FormatFlags = StringFormatFlags.NoWrap, LineAlignment = StringAlignment.Center,
            Alignment = StringAlignment.Near, Trimming = StringTrimming.EllipsisCharacter }) g.DrawString(text, font, ink, r, format);
    }

    static Layer focus;
    static Color accent, contrast;
    static Font medium, regular;
    static float scale;
    static Rectangle area;

    static void Highlight(Hit selected) {
        var r = selected.Rect;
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
        });
    }

    struct MonitorInfo { public int size; public Edges monitor, work; public int flags; }
    [DllImport("user32")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);

    static string Box(Rectangle r) {
        return "{\"x\":" + r.X + ",\"y\":" + r.Y + ",\"width\":" + r.Width + ",\"height\":" + r.Height + "}";
    }

    static void Describe(Hit hit) {
        try {
            using (var process = Process.GetProcessById((int)hit.Process)) {
                hit.App = process.ProcessName;
                var file = process.MainModule;
                var description = Short(file.FileVersionInfo.FileDescription);
                if (description.Length > 0) hit.App = description;
                using (var icon = Icon.ExtractAssociatedIcon(file.FileName)) hit.Icon = icon.ToBitmap();
            }
        } catch (Exception) {}
    }

    static async Task Capture(Hit hit, string title, string icon, Task lookup) {
        List<byte[]> png = null;
        string text = "";
        try {
            var capture = Task.Run(() => Picture(hit.Window, hit.Process, hit.Bounds, hit.Spot, scale, accent));
            var read = Task.Run(async () => {
                await lookup;
                return hit.Password ? "" : ReadSpot(hit);
            });
            if (await Task.WhenAny(capture, Task.Delay(4000)) == capture) png = await capture;
            if (png != null && await Task.WhenAny(read, Task.Delay(1200)) == read) text = await read;
        } catch (Exception) {}
        string name = lookup.Status == TaskStatus.RanToCompletion && !hit.Password ? hit.Name : "";
        WritePictures(png, title, name, text, hit.App, icon);
    }

    static void WritePictures(List<byte[]> pictures, string title, string name, string text, string app, string icon) {
        if (pictures == null || pictures.Count == 0) { Trigger.Line("{\"type\":\"failed\"}"); return; }
        var bytes = pictures.ConvertAll(p => p.Length);
        Trigger.Line(new JavaScriptSerializer().Serialize(new { type = "picture", bytes, text, title, name, app, icon }));
        foreach (var png in pictures) Trigger.Output.Write(png, 0, png.Length);
        Trigger.Output.Flush();
    }

    internal static void Open(IntPtr window, uint pid, int x, int y, string settings, long released) {
        var point = new Point(x, y);
        uint current, dpi, dy;
        var bounds = BoundsOf(window);
        if (!bounds.Contains(point) || GetWindowThreadProcessId(window, out current) == 0 || current != pid) return;
        var hit = new Hit { Spot = point, Window = window, Process = pid, Bounds = bounds, Rect = bounds };
        var loaded = new ManualResetEvent(false);
        WinEvent document = (source, code, w, obj, child, thread, time) => loaded.Set();
        var hook = SetWinEventHook(0x105, 0x105, IntPtr.Zero, document, (int)pid, 0, 2);
        var lookup = Task.Run(() => {
            Locate(hit);
            // A newly enabled document publishes its tree on load.
            if (hit.Loading && hook != IntPtr.Zero && loaded.WaitOne(1200)) {
                hit.Loading = false;
                Locate(hit);
            }
        });
        var monitor = MonitorFromPoint(point, 2);
        var info = new MonitorInfo { size = 40 };
        if (!GetMonitorInfo(monitor, ref info)) return;
        area = Rectangle.FromLTRB(info.work.Left, info.work.Top, info.work.Right, info.work.Bottom);
        scale = GetDpiForMonitor(monitor, 0, out dpi, out dy) == 0 ? dpi / 96f : 1;
        int radius = Px(12);
        // Leave room for one scheduler tick and writing the line.
        int elapsed = (int)((Stopwatch.GetTimestamp() - released) * 1000 / Stopwatch.Frequency);
        var rect = lookup.Wait(Math.Max(0, 38 - elapsed)) && hit.Rect != bounds
            ? hit.Rect : new Rectangle(x - radius, y - radius, radius * 2, radius * 2);
        Spot(point, rect, area, scale, false);
        Show(hit, settings, lookup, hook, rect);
        GC.KeepAlive(document);
    }

    static void Spot(Point point, Rectangle rect, Rectangle area, float scale, bool marked) {
        int x = point.X, y = point.Y;
        Trigger.Line("{\"type\":\"spot\",\"marked\":" + (marked ? "true" : "false") + ",\"spot\":{\"x\":" + x + ",\"y\":" + y + "},\"rect\":" + Box(rect) +
            ",\"area\":" + Box(area) + ",\"scale\":" + scale.ToString(System.Globalization.CultureInfo.InvariantCulture) + "}");
    }

    static void Show(Hit hit, string settings, Task lookup, IntPtr hook, Rectangle rect) {
        var labels = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(settings);
        accent = ColorTranslator.FromHtml(labels["accent"]);
        contrast = Contrast(accent);
        var caption = new StringBuilder(256);
        GetWindowText(hit.Window, caption, caption.Capacity);
        string title = caption.Length > 0 ? caption.ToString() : labels["untitled"];
        regular = new Font("Segoe UI", 14 * scale, FontStyle.Regular, GraphicsUnit.Pixel);
        medium = new Font("Segoe UI Semibold", 14 * scale, FontStyle.Regular, GraphicsUnit.Pixel);
        focus = new Layer(hook);
        Trigger.Outline = focus.Handle;
        Task.Run(async () => {
            Describe(hit);
            var icon = hit.Icon == null ? null : Convert.ToBase64String(Png(hit.Icon));
            var capture = Capture(hit, title, icon, lookup);
            if (!lookup.IsCompleted) {
                focus.Selection = new Hit { Rect = rect, App = hit.App, Icon = hit.Icon };
                PostMessage(focus.Handle, Pending, 0, 0);
            }
            await lookup;
            focus.Selection = hit;
            PostMessage(focus.Handle, Located, 0, 0);
            await capture;
        });
        Application.Run();
    }
}
