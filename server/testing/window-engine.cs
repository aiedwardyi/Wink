using System.Diagnostics;
using System.IO;
using System.Reflection;

// Local engines are discovered by executable name and communicate over standard input and output.
class WindowEngine {
    static int Main(string[] args) {
        string exe = Assembly.GetExecutingAssembly().Location;
        var info = new ProcessStartInfo(File.ReadAllText(Path.ChangeExtension(exe, "txt")),
            "\"" + Path.ChangeExtension(exe, "mjs") + "\" " + (args.Length == 0 ? "" : args[0]));
        info.UseShellExecute = false;
        var child = Process.Start(info);
        child.WaitForExit();
        return child.ExitCode;
    }
}
