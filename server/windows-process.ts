// Full image paths of running Windows processes. One PowerShell stays open, so
// a lookup is a pipe round-trip instead of a half-second spawn per call.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { win32 } from "node:path";

const SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  $exe = (Get-Process -Id ([int]$line)).Path",
  "  [Console]::Out.WriteLine(\"$line`t$exe\")",
  "  [Console]::Out.Flush()",
  "}",
].join("\n");

function powershell(): ChildProcessWithoutNullStreams {
  const encoded = Buffer.from(SCRIPT, "utf16le").toString("base64");
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { windowsHide: true });
}

export function createProcessPaths(start: () => ChildProcessWithoutNullStreams = powershell) {
  let child: ChildProcessWithoutNullStreams | null = null;
  const waiting: { pid: number; resolve: (exe: string | null) => void }[] = [];

  function fail(which: ChildProcessWithoutNullStreams) {
    if (child === which) child = null;
    which.kill();
    for (const wait of waiting.splice(0)) wait.resolve(null);
  }

  function open(): ChildProcessWithoutNullStreams {
    if (child) return child;
    const next = start();
    child = next;
    next.on("exit", () => fail(next));
    next.on("error", () => fail(next));
    next.stdin.on("error", () => fail(next));
    createInterface({ input: next.stdout }).on("line", (line) => {
      const [pid, exe] = line.split("\t");
      const head = waiting.shift();
      if (!head) return;
      if (Number(pid) !== head.pid) {
        head.resolve(null);
        return fail(next);
      }
      head.resolve(exe?.trim() || null);
    });
    next.unref();
    return next;
  }

  return {
    path(pid: number): Promise<string | null> {
      return new Promise((resolve) => {
        const shell = open();
        waiting.push({ pid, resolve });
        shell.stdin.write(`${pid}\n`);
      });
    },
    close(): void {
      if (child) fail(child);
    },
  };
}

/** The real path of a desktop .exe, or null for anything else: packaged-app aliases only activate through the broker. */
export function desktopExe(path: string): string | null {
  if (!win32.isAbsolute(path) || !/\.exe$/i.test(path)) return null;
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return null;
    const real = realpathSync.native(path);
    return /\\windowsapps\\/i.test(real) ? null : real;
  } catch {
    return null;
  }
}
