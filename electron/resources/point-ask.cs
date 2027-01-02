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
    [DllImport("user32")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32")] static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32")] static extern bool QueryPerformanceCounter(out long counter);
    [DllImport("dwmapi")] internal static extern int DwmFlush();
    [DllImport("user32", CharSet = CharSet.Unicode)] internal static extern int SendMessage(IntPtr window, int message, int w, int l);
    [DllImport("user32")] static extern int GetMessage(out Msg msg, IntPtr window, int first, int last);
    [DllImport("user32")] static extern bool PostMessage(IntPtr window, int msg, IntPtr w, IntPtr l);
    [DllImport("user32")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32")] static extern int GetSystemMetrics(int index);
    [DllImport("user32")] static extern IntPtr WindowFromPoint(XY point);
    [DllImport("user32")] static extern IntPtr GetProp(IntPtr window, string key);
    [DllImport("user32")] static extern bool SetProp(IntPtr window, string key, IntPtr value);
    [DllImport("user32")] static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr window, int flag);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, int flags);
    struct MouseInput { public XY point; public uint data, flags, time; public IntPtr extra; }
    struct Input { public uint type; public MouseInput mouse; }
#if POINT_TEST
    static void SendInput(int count, ref Input input, int size) {
        if (count != 1 || size != (IntPtr.Size == 8 ? 40 : 28) || input.mouse.flags != 0 || input.type != 0) Environment.Exit(1);
        Line("empty");
    }
    internal static volatile IntPtr Focused;
    static void SetForegroundWindow(IntPtr handle) { Line(handle.ToString()); Focused = handle; }
    static void mouse_event(int flags, int x, int y, int data, IntPtr extra) { Line("mouse " + flags); }
    static IntPtr GetForegroundWindow() { return GetProp(Focused, "Away") == IntPtr.Zero ? Focused : IntPtr.Zero; }
    static bool RegisterHotKey(IntPtr window, int id, int mods, int key) { return mods == 0x4000 && key == 0x1b && PickerTest.Register(); }
    static bool UnregisterHotKey(IntPtr window, int id) { return PickerTest.Unregister(); }
#else
    [DllImport("user32")] static extern IntPtr SetWindowsHookEx(int id, Hook callback, IntPtr module, int thread);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern bool RegisterHotKey(IntPtr window, int id, int mods, int key);
    [DllImport("user32")] static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32")] static extern void mouse_event(int flags, int x, int y, int data, IntPtr extra);
    [DllImport("user32")] static extern uint SendInput(int count, ref Input input, int size);
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr handle);
#endif
    [DllImport("user32")] static extern void keybd_event(byte key, byte scan, int flags, IntPtr extra);
    [DllImport("user32")] static extern bool PostThreadMessage(uint thread, int msg, IntPtr w, IntPtr l);
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();

    const int Pick = 0x8001, Down = 0x8002, Cancel = 0x8004, Begin = 0x8005, At = 0x8008;
    static readonly Drag drag = new Drag();
    static bool marking;
    static readonly Hook callback = Mouse;
    static readonly IntPtr marker = new IntPtr(Gesture.Replay);
    static Gesture gesture;
    static uint parent, pid;
    static IntPtr window, previous;
    static uint previousOwner;
    static long released;
    static volatile string settings;
    internal static readonly Stream Output = Console.OpenStandardOutput();
    internal static volatile IntPtr Outline, Card;
    internal const int Clear = 0x8003, Hide = 0x8006, Scroll = 0x8007;

    internal static bool Excluded(int x, int y) {
        return IsCard(GetAncestor(WindowFromPoint(new XY { x = x, y = y }), 2));
    }

    // The box and the mark both carry the app they belong to, for the next helper to find.
    internal static void Own(IntPtr handle) { SetProp(handle, "WinkPointCard", new IntPtr(parent)); }
    internal static bool Owned(IntPtr handle) {
        var owner = GetProp(handle, "WinkPointCard");
        return owner != IntPtr.Zero && owner == new IntPtr(parent);
    }

    // Stays on the screen, only pictures leave it out, from the very next one on.
    internal const uint Hidden = 0x11;
    internal static void Cover(IntPtr handle, bool on) {
        if (handle != IntPtr.Zero) SetWindowDisplayAffinity(handle, on ? Hidden : 0);
    }

    internal static bool IsCard(IntPtr target) {
        window = target;
        GetWindowThreadProcessId(window, out pid);
        return pid == parent && Owned(window);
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
        // Looking up the window here would hold up the scroll.
        if (code >= 0 && (m == 0x20a || m == 0x20e) && Outline != IntPtr.Zero)
            PostMessage(Outline, Scroll, new IntPtr(Marshal.ReadInt32(data)), new IntPtr(Marshal.ReadInt32(data, 4)));
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }

    static volatile uint wheel;
    static volatile bool wheelFree;

    internal static void FreeWheel() {
        wheelFree = true;
        PostThreadMessage(wheel, 0, IntPtr.Zero, IntPtr.Zero);
    }

    static void HoldWheel() {
        wheel = GetCurrentThreadId();
        var hook = SetWindowsHookEx(14, callback, GetModuleHandle(null), 0);
        Msg msg;
        while (!wheelFree && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {}
        UnhookWindowsHookEx(hook);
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
        Own(handle);
        Card = handle;
        // Posted, so a mark that is just coming up on top still ends up right below the box.
        if (Outline != IntPtr.Zero) SetWindowPos(Outline, handle, 0, 0, 0, 0, 0x4013);
        Focus(handle);
        if (GetForegroundWindow() == handle) FreeEscape();
    }

    static void Focus(IntPtr handle) {
        var input = new Input();
        SendInput(1, ref input, Marshal.SizeOf(input));
        SetForegroundWindow(handle);
    }

    internal static bool ShouldRestore(IntPtr shown, IntPtr front, uint originalOwner, uint owner) {
        return shown != IntPtr.Zero && front == shown && owner != 0 && owner == originalOwner;
    }

    static volatile uint escape;
    static volatile bool escapeFree;

    static void FreeEscape() {
        escapeFree = true;
        PostThreadMessage(escape, 0, IntPtr.Zero, IntPtr.Zero);
    }

    // Once the box has had the keyboard, Esc anywhere else is meant for another app.
    static void HoldEscape() {
        PointAsk.WinEvent changed = (hook, code, front, obj, child, thread, time) => { if (front != IntPtr.Zero && front == Card) FreeEscape(); };
        PointAsk.SetWinEventHook(3, 3, IntPtr.Zero, changed, 0, 0, 0);
        escape = GetCurrentThreadId();
        // Only one process can have the key, and the last question may still hold it.
        using (var turn = new Mutex(false, "WinkPoint" + parent)) {
            try { turn.WaitOne(); } catch (AbandonedMutexException) {}
            if (!escapeFree && RegisterHotKey(IntPtr.Zero, 1, 0x4000, 0x1b)) {
                Msg msg;
                while (!escapeFree && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
                    if (msg.message != 0x312) continue;
                    Tell(27);
                    // The box has to wait for a busy app, the square does not.
                    if (Outline != IntPtr.Zero) PostMessage(Outline, Clear, IntPtr.Zero, IntPtr.Zero);
                }
                UnregisterHotKey(IntPtr.Zero, 1);
            }
            turn.ReleaseMutex();
        }
        GC.KeepAlive(changed);
    }

    // The picture can still be streaming on the other pipe.
    static void Tell(byte signal) {
        using (var pipe = Console.OpenStandardError()) pipe.WriteByte(signal);
    }

    static void Listen(StreamReader pipe, uint thread) {
        string line;
        while ((line = pipe.ReadLine()) != null) {
            bool restore = line == "{\"type\":\"restore\"}", cover = line == "{\"type\":\"cover\"}";
            if (cover || line == "{\"type\":\"uncover\"}") { Cover(Outline, cover); continue; }
            if (restore || line == "{\"type\":\"return\"}") {
                FreeEscape();
                if (!restore && Outline != IntPtr.Zero) {
                    // The drawing thread can exit before the last picture reaches the pipe.
                    Thread.CurrentThread.IsBackground = false;
                    SendMessage(Outline, Hide, 0, 0);
                } else Cover(Outline, true);
                uint owner;
                GetWindowThreadProcessId(previous, out owner);
                bool back = ShouldRestore(Card, GetForegroundWindow(), previousOwner, owner);
                // Keep a trailing Esc with the disappearing box through the desktop's focus change.
                bool guard = back && !restore && RegisterHotKey(IntPtr.Zero, 2, 0x4000, 0x1b);
                if (back) Focus(previous);
                Tell(1);
                if (guard) {
                    DwmFlush();
                    UnregisterHotKey(IntPtr.Zero, 2);
                }
                if (!restore) continue;
            }
            if (restore || line == "{\"type\":\"clear\"}") {
                FreeEscape();
                if (Outline != IntPtr.Zero && PostMessage(Outline, Clear, IntPtr.Zero, IntPtr.Zero)) return;
                break;
            }
            if (line == "{\"type\":\"close\"}") break;
            if (line.StartsWith("at ", StringComparison.Ordinal)) {
                var fields = line.Split(' ');
                int x, y;
                if (fields.Length == 3 && int.TryParse(fields[1], out x) && int.TryParse(fields[2], out y))
                    PostThreadMessage(thread, At, new IntPtr(x), new IntPtr(y));
                continue;
            }
            if (line.StartsWith(FrontCommand, StringComparison.Ordinal)) Front(line);
            else settings = line;
        }
        if (line == null) GiveBack();
        Environment.Exit(0);
    }

    // A press that gets no box belongs to the app behind.
    static void GiveBack() {
        if (Card == IntPtr.Zero && (gesture.Held || released != 0)) mouse_event(gesture.Held ? 8 : 24, 0, 0, 0, marker);
    }

    [STAThread]
    internal static void Main(string[] args) {
        if (args.Length == 0 || !uint.TryParse(args[0], out parent) || !SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        var pipe = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        settings = pipe.ReadLine();
        if (settings == null) return;
        gesture = new Gesture(GetSystemMetrics(68), GetSystemMetrics(69));
        AppDomain.CurrentDomain.UnhandledException += delegate { GiveBack(); Environment.Exit(1); };
        Thread.CurrentThread.Priority = ThreadPriority.Highest;
        var hook = SetWindowsHookEx(14, callback, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero) return;
        var thread = GetCurrentThreadId();
        new Thread(() => Listen(pipe, thread)) { IsBackground = true }.Start();
        Line("{\"type\":\"ready\"}");
#if POINT_TEST
        PickerTest.Trigger();
#endif
        Msg msg;
        do {
            if (GetMessage(out msg, IntPtr.Zero, 0, 0) <= 0) return;
            if (msg.message == At && !gesture.Held && released == 0) {
                int x = msg.w.ToInt32(), y = msg.l.ToInt32();
                if (Excluded(x, y) || pid != parent || window != GetForegroundWindow()) {
                    Line("{\"type\":\"cancel\",\"retire\":true}");
                    return;
                }
                previous = window;
                previousOwner = pid;
                Line("{\"type\":\"down\"}");
                Start(x, y);
                break;
            }
            if (msg.message == Down) {
                Line("{\"type\":\"down\"}");
                PrepareDrag();
                Start(gesture.StartX, gesture.StartY);
            } else if (msg.message == Begin && !marking) {
                marking = true;
                drag.Start(gesture.StartX, gesture.StartY, window, pid, settings);
            } else if (msg.message == Cancel) {
                UnhookWindowsHookEx(hook);
                Line("{\"type\":\"cancel\",\"retire\":true}");
                drag.Finish(true);
                return;
            }
        } while (msg.message != Pick || released == 0);
        UnhookWindowsHookEx(hook);
        Thread.CurrentThread.Priority = ThreadPriority.Normal;
        Line("{\"type\":\"click\"}");
        new Thread(HoldEscape) { IsBackground = true }.Start();
        if (area) new Thread(HoldWheel) { IsBackground = true, Priority = ThreadPriority.Highest }.Start();
        drag.Finish(!area);
        if (!area) Open(msg.w.ToInt32(), msg.l.ToInt32());
    }

    // Resolving the snapshot fields would load drawing while parked.
    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    static void Start(int x, int y) { PointAsk.Start(window, x, y); }

    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    static void Open(int x, int y) {
        PointAsk.Open(window, pid, x, y, settings, pid != parent);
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
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int SendMessage(IntPtr window, int message, int w, [In, Out] char[] line);
    [DllImport("user32")] static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    struct Edges { public int Left, Top, Right, Bottom; }

    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern IntPtr ChildWindowFromPointEx(IntPtr window, Point pt, int skip);
    [DllImport("user32")] static extern bool PostMessage(IntPtr window, int msg, int w, int l);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, int flags);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr window, int attr, out Edges value, int size);
    [DllImport("oleacc")] static extern int AccessibleObjectFromWindow(IntPtr window, uint id, ref Guid iid, out IAccessible item);

    internal delegate void WinEvent(IntPtr hook, int code, IntPtr window, int obj, int child, int thread, int time);
    [DllImport("user32")] internal static extern IntPtr SetWinEventHook(int first, int last, IntPtr module, WinEvent callback, int pid, int thread, int flags);

    const int Frame = 0x8002;
    const int Popup = unchecked((int)0x80000000), ToolTopmost = 0x88;

    sealed class Hit {
        public Point Spot;
        public IntPtr Window;
        public Rectangle Bounds, Rect;
        public string Name = "";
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
                int index = Trigger.SendMessage(edit, 0xd7, 0, (spot.Y << 16) | (spot.X & 65535));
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

    struct MonitorInfo { public int size; public Edges monitor, work; public int flags; }
    [DllImport("user32")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);

    static string Box(Rectangle r) {
        return "{\"x\":" + r.X + ",\"y\":" + r.Y + ",\"width\":" + r.Width + ",\"height\":" + r.Height + "}";
    }

    static void WritePictures(List<byte[]> pictures, string title, string name, string text) {
        if (pictures == null || pictures.Count == 0) { Trigger.Line("{\"type\":\"failed\"}"); return; }
        var bytes = pictures.ConvertAll(p => p.Length);
        Trigger.Line(new JavaScriptSerializer().Serialize(new { type = "picture", bytes, text, title, name }));
        foreach (var png in pictures) Trigger.Output.Write(png, 0, png.Length);
        Trigger.Output.Flush();
    }

    // The screen as it was on the press. Nothing that opens, closes or moves after it changes the picture.
    sealed class Shot {
        public Bitmap Image;
        public Rectangle Bounds;
        public List<Rectangle> Covers;
    }
    static Task<Shot> shot;
    static Rectangle screen;
    static float scale;

    internal static void Start(IntPtr window, int x, int y) {
        var monitor = MonitorFromPoint(new Point(x, y), 2);
        var info = new MonitorInfo { size = 40 };
        if (!GetMonitorInfo(monitor, ref info)) return;
        var b = info.monitor;
        screen = Rectangle.FromLTRB(b.Left, b.Top, b.Right, b.Bottom);
        uint dpi, dy;
        scale = GetDpiForMonitor(monitor, 0, out dpi, out dy) == 0 ? dpi / 96f : 1;
        shot = Task.Run(() => {
            var clock = Stopwatch.StartNew();
            // The app takes the last box out of pictures on the same press. One that cannot answer must not hold up the new one.
            while (Remains(screen) && clock.ElapsedMilliseconds < 250) if (Trigger.DwmFlush() != 0) Thread.Sleep(1);
            var bounds = BoundsOf(window);
            return new Shot { Bounds = bounds, Covers = Coverage(window, bounds), Image = Snapshot(screen) };
        });
    }

    internal static void Open(IntPtr window, uint pid, int x, int y, string settings, bool external) {
        var point = new Point(x, y);
        if (shot == null) Start(window, x, y);
        if (!screen.Contains(point)) return;
        uint current;
        var bounds = BoundsOf(window);
        var hit = new Hit { Spot = point, Window = window, Bounds = bounds, Rect = bounds };
        bool inspect = external && bounds.Contains(point) && GetWindowThreadProcessId(window, out current) != 0 && current == pid;
        var loaded = new ManualResetEvent(false);
        WinEvent document = (source, code, w, obj, child, thread, time) => loaded.Set();
        var hook = inspect ? SetWinEventHook(0x105, 0x105, IntPtr.Zero, document, (int)pid, 0, 2) : IntPtr.Zero;
        var lookup = Task.Run(() => {
            if (!inspect) return "";
            Locate(hit);
            if (hit.Loading && hook != IntPtr.Zero && loaded.WaitOne(1200)) {
                hit.Loading = false;
                Locate(hit);
            }
            return hit.Password ? "" : ReadSpot(hit);
        });
        var seen = shot.Result;
        // The desktop and the taskbar stand for the whole screen.
        bool whole = !seen.Bounds.Contains(point) || Shell(window);
        Spot(point, new Rectangle(point, new Size(1, 1)), screen, scale, false);
        Task.Run(() => {
            using (seen.Image) {
                try {
                    var labels = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(settings);
                    var caption = new StringBuilder(256);
                    GetWindowText(window, caption, caption.Capacity);
                    bool found = lookup.Wait(1200);
                    var item = found && hit.Rect != bounds ? hit.Rect : Rectangle.Empty;
                    var accent = ColorTranslator.FromHtml(labels["accent"]);
                    var pictures = whole ? Picture(seen.Image, screen, screen, point, item, scale, accent)
                        : WindowPictures(seen.Image, screen, window, pid, seen.Bounds, seen.Covers, point, item, scale, accent);
                    WritePictures(pictures, caption.Length > 0 ? caption.ToString() : labels["untitled"],
                        found && !hit.Password ? hit.Name : "", found ? lookup.Result : "");
                } catch (Exception) { Trigger.Line("{\"type\":\"failed\"}"); }
            }
        });
        Application.Run();
        GC.KeepAlive(document);
    }

    static void Spot(Point point, Rectangle rect, Rectangle area, float scale, bool marked) {
        int x = point.X, y = point.Y;
        Trigger.Line("{\"type\":\"spot\",\"marked\":" + (marked ? "true" : "false") + ",\"spot\":{\"x\":" + x + ",\"y\":" + y + "},\"rect\":" + Box(rect) +
            ",\"area\":" + Box(area) + ",\"scale\":" + scale.ToString(System.Globalization.CultureInfo.InvariantCulture) + "}");
    }
}
