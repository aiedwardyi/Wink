import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";

// A parentless orphan has no trace back to its pane, but it still carries the pane's ORBIT_PANE.
const WINDOWS_SCAN = `using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WinkPaneScan {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public IntPtr ExitStatus; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Pid; public IntPtr Parent; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, ref Basic info, int size, out int written);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  static byte[] Read(IntPtr process, IntPtr address, long size) {
    var buffer = new byte[size];
    IntPtr read;
    return ReadProcessMemory(process, address, buffer, (IntPtr)size, out read) && (long)read == size ? buffer : null;
  }
  static IntPtr Pointer(IntPtr process, IntPtr address) {
    var bytes = Read(process, address, 8);
    return bytes == null ? IntPtr.Zero : (IntPtr)BitConverter.ToInt64(bytes, 0);
  }
  public static string Find(string pane) {
    var needle = "\\0ORBIT_PANE=" + pane + "\\0";
    var found = new StringBuilder();
    foreach (var each in System.Diagnostics.Process.GetProcesses()) {
      var pid = each.Id;
      each.Dispose();
      var process = OpenProcess(0x1010, false, pid);
      if (process == IntPtr.Zero) continue;
      try {
        var info = new Basic();
        int written;
        if (NtQueryInformationProcess(process, 0, ref info, Marshal.SizeOf(info), out written) != 0) continue;
        // x64 PEB.ProcessParameters, then its Environment and EnvironmentSize.
        var parameters = Pointer(process, info.Peb + 0x20);
        if (parameters == IntPtr.Zero) continue;
        var environment = Pointer(process, parameters + 0x80);
        var size = (long)Pointer(process, parameters + 0x3F0);
        if (environment == IntPtr.Zero || size <= 0 || size > 1 << 24) continue;
        var block = Read(process, environment, size);
        if (block != null && ("\\0" + Encoding.Unicode.GetString(block)).IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) found.Append(pid).Append('\\n');
      } finally { CloseHandle(process); }
    }
    return found.ToString();
  }
}`;

const run = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout) => error ? reject(error) : resolve(stdout));
});
const pids = (text) => text.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);

/** Every live process whose environment holds this pane's ORBIT_PANE, wherever its parents went. */
export async function paneTagged(pane, platform = process.platform, env = process.env) {
  if (!/^[\w-]+$/.test(pane)) throw new Error("Invalid pane id");
  const own = new Set([process.pid, process.ppid]);
  let found;
  if (platform === "win32") {
    const script = `$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n${WINDOWS_SCAN}\n'@\n[WinkPaneScan]::Find('${pane}')`;
    const shell = path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    found = pids(await run(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]));
  } else if (platform === "linux") {
    const needle = `\0ORBIT_PANE=${pane}\0`;
    found = [];
    for (const name of await fsp.readdir("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try { if (`\0${await fsp.readFile(`/proc/${name}/environ`, "latin1")}`.includes(needle)) found.push(Number(name)); } catch {}
    }
  } else {
    const tag = new RegExp(`(?:^|\\s)ORBIT_PANE=${pane}(?:\\s|$)`);
    const text = await run("ps", ["-E", "-A", "-ww", "-o", "pid=,command="], { env: { ...env, LC_ALL: "C" } });
    found = text.split("\n").filter((line) => tag.test(line)).map((line) => Number(line.trim().split(/\s+/)[0]));
  }
  return found.filter((pid) => !own.has(pid));
}
