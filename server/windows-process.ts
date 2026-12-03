// Full image paths of running Windows processes and the owners of windows. One
// PowerShell stays open, so a lookup is a pipe round-trip instead of a
// half-second spawn per call.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

const SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$typed = $false",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  $kind, $arg = $line.Split(' ', 2)",
  "  $out = ''",
  "  if ($kind -eq 'p') { $out = (Get-Process -Id ([int]$arg)).Path }",
  "  elseif ($kind -eq 'w') {",
  "    if (-not $typed) { Add-Type -Namespace Wink -Name Win -MemberDefinition '[DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);'; $typed = $true }",
  "    $owner = [uint32]0",
  "    [void][Wink.Win]::GetWindowThreadProcessId([IntPtr][int64]$arg, [ref]$owner)",
  "    if ($owner -ne 0) { $out = \"$owner\" }",
  "  }",
  "  [Console]::Out.WriteLine(\"$line`t$out\")",
  "  [Console]::Out.Flush()",
  "}",
].join("\n");

function powershell(): ChildProcessWithoutNullStreams {
  const encoded = Buffer.from(SCRIPT, "utf16le").toString("base64");
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { windowsHide: true });
}

export function createProcessPaths(start: () => ChildProcessWithoutNullStreams = powershell) {
  let child: ChildProcessWithoutNullStreams | null = null;
  const waiting: { key: string; resolve: (answer: string | null) => void }[] = [];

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
      const [key, answer] = line.split("\t");
      const head = waiting.shift();
      if (!head) return;
      if (key !== head.key) {
        head.resolve(null);
        return fail(next);
      }
      head.resolve(answer?.trim() || null);
    });
    next.unref();
    return next;
  }

  function ask(key: string): Promise<string | null> {
    return new Promise((resolve) => {
      const shell = open();
      waiting.push({ key, resolve });
      shell.stdin.write(`${key}\n`);
    });
  }

  return {
    path(pid: number): Promise<string | null> {
      return ask(`p ${pid}`);
    },
    /** The pid that owns a top-level window handle, or null for no such window. */
    async windowOwner(windowId: number): Promise<number | null> {
      const owner = Number(await ask(`w ${windowId}`));
      return Number.isInteger(owner) && owner > 0 ? owner : null;
    },
    close(): void {
      if (child) fail(child);
    },
  };
}
