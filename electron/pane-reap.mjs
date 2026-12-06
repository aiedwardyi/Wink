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
  public static string Find(string[] panes) {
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
  } else if (platform === "linux") {
    for (const name of await fsp.readdir("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      let environ;
      try { environ = `\0${await fsp.readFile(`/proc/${name}/environ`, "latin1")}`; } catch { continue; }
      for (const pane of panes) if (environ.includes(`\0ORBIT_PANE=${pane}\0`)) found.push({ pane, pid: Number(name) });
    }
  }
  // macOS ps -E joins arguments and environment with spaces, so no whole ORBIT_PANE entry can be told apart; there only the lifetime trace stops leftovers.
  return found.filter(({ pid }) => !own.has(pid));
}

/** For a process meant to outlive the pane that started it. Linux shows others the environment a process was started with, so there it starts over without the tag, as the same pid. */
export function leavePane() {
  if (process.env.ORBIT_PANE === undefined) return;
  delete process.env.ORBIT_PANE;
  if (process.platform === "linux") process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], process.env);
}
