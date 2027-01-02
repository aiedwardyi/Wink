import { execFile } from "node:child_process";
import path from "node:path";

// A parentless orphan has no trace back to its pane, but it still carries the pane's ORBIT_PANE.
const WINDOWS_SCAN = `using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WinkPaneScan {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public IntPtr ExitStatus; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Pid; public IntPtr Parent; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, ref Basic info, int size, out int written);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, out IntPtr info, int size, out int written);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  static byte[] Read(IntPtr process, IntPtr address, long size) {
    var buffer = new byte[size];
    IntPtr read;
    return ReadProcessMemory(process, address, buffer, (IntPtr)size, out read) && (long)read == size ? buffer : null;
  }
  static IntPtr Pointer(IntPtr process, IntPtr address, int width) {
    var bytes = Read(process, address, width);
    return bytes == null ? IntPtr.Zero : (IntPtr)(width == 8 ? BitConverter.ToInt64(bytes, 0) : BitConverter.ToUInt32(bytes, 0));
  }
  public static string Find(string[] panes) {
    var found = new StringBuilder();
    // The offsets below are a 64-bit reader's.
    if (IntPtr.Size != 8) return "";
    foreach (var each in System.Diagnostics.Process.GetProcesses()) {
      var pid = each.Id;
      each.Dispose();
      var process = OpenProcess(0x1010, false, pid);
      if (process == IntPtr.Zero) continue;
      try {
        // A 32-bit process keeps its live environment in its own 32-bit PEB; its 64-bit one still holds what it started with.
        IntPtr peb;
        int written;
        if (NtQueryInformationProcess(process, 26, out peb, IntPtr.Size, out written) != 0) continue;
        var width = peb == IntPtr.Zero ? 8 : 4;
        if (width == 8) {
          var info = new Basic();
          if (NtQueryInformationProcess(process, 0, ref info, Marshal.SizeOf(info), out written) != 0) continue;
          peb = info.Peb;
        }
        // PEB.ProcessParameters, then its Environment and EnvironmentSize, at x64 or x86 offsets.
        var parameters = Pointer(process, peb + (width == 8 ? 0x20 : 0x10), width);
        if (parameters == IntPtr.Zero) continue;
        var environment = Pointer(process, parameters + (width == 8 ? 0x80 : 0x48), width);
        var size = (long)Pointer(process, parameters + (width == 8 ? 0x3F0 : 0x290), width);
        if (environment == IntPtr.Zero || size <= 0 || size > 1 << 24) continue;
        var block = Read(process, environment, size);
        if (block == null) continue;
        var text = Encoding.Unicode.GetString(block);
        // A variable removed at run time leaves stale text past the block's double null.
        var end = text.IndexOf("\\0\\0");
        text = "\\0" + (end < 0 ? text : text.Substring(0, end + 1));
        foreach (var pane in panes) if (text.IndexOf("\\0ORBIT_PANE=" + pane + "\\0", StringComparison.OrdinalIgnoreCase) >= 0) found.Append(pane).Append(' ').Append(pid).Append('\\n');
      } finally { CloseHandle(process); }
    }
    return found.ToString();
  }
}`;

const run = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** Every live process whose environment holds one of these panes' ORBIT_PANE, wherever its parents went, as { pane, pid }; one pass over the machine for all of them. */
export async function paneTagged(panes, platform = process.platform, env = process.env, runFile = run) {
  if (!panes.every((pane) => /^[\w-]+$/.test(pane))) throw new Error("Invalid pane id");
  const own = new Set([process.pid, process.ppid]);
  const found = [];
  if (platform === "win32") {
    const script = `$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n${WINDOWS_SCAN}\n'@\n[WinkPaneScan]::Find(@(${panes.map((pane) => `'${pane}'`).join(",")}))`;
    const shell = path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const text = await runFile(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
    for (const line of text.split(/\r?\n/)) {
      const [pane, pid] = line.trim().split(" ");
      if (panes.includes(pane) && Number.isInteger(Number(pid))) found.push({ pane, pid: Number(pid) });
    }
  }
  // Elsewhere only the lifetime trace stops leftovers: Linux /proc shows the environment a process was started with, and macOS ps -E cannot tell a whole ORBIT_PANE entry apart.
  return found.filter(({ pid }) => !own.has(pid));
}

/** For a process meant to outlive the pane that started it. */
export function leavePane() {
  if (process.env.ORBIT_PANE === undefined) return;
  delete process.env.ORBIT_PANE;
}
