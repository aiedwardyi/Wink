import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { quoteWindows } from "./worker-session.mjs";

const run = promisify(execFile);

export function workerHookLaunch(env, helper) {
  if (process.platform !== "win32") return null;
  const dirs = (Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "")
    .split(";").map(dir => dir.replace(/^"|"$/g, "")).filter(dir => /^[a-z]:[\\/]/i.test(dir));
  const find = (name, search = dirs) => search.map(dir => path.join(dir, name)).find(existsSync);
  for (const dir of dirs) {
    if (!helper && existsSync(path.join(dir, "codex.ps1"))) {
      const root = path.join(dir, "node_modules", "@openai", "codex");
      const script = path.join(root, "bin", "codex.js");
      const node = find("node.exe", [dir, ...dirs]);
      const arch = process.arch;
      const triple = arch === "arm64" ? "aarch64" : "x86_64";
      const pkg = find(`node_modules/@openai/codex-win32-${arch}/package.json`, [root, dir]);
      if (!node || !pkg || !existsSync(script)) return null;
      try {
        const main = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
        const platform = JSON.parse(readFileSync(pkg, "utf8"));
        if (main.name !== "@openai/codex" || !main.version || platform.version !== `${main.version}-win32-${arch}`) return null;
        const provider = path.join(path.dirname(pkg), "vendor", triple + "-pc-windows-msvc", "bin", "codex.exe");
        return { node, script, provider };
      } catch { return null; }
    }
    const provider = path.join(dir, "codex.exe");
    if (existsSync(provider)) return { provider };
  }
  return null;
}

// A hook runs under Codex's command shell, directly below the provider process.
// Never accept a PID, path, or assertion of trust from the request. Return only
// a verdict, without transferring command lines or process data to the bridge.
export async function verifyWorkerHook(socket, target) {
  if (process.platform !== "win32" || !target?.dir || !Number.isSafeInteger(target.root) || target.root <= 0
    || socket.remoteAddress !== "127.0.0.1" || !Number.isInteger(socket.remotePort) || !Number.isInteger(socket.localPort)) return false;
  const system = path.join(process.env.SystemRoot, "System32");
  const launch = target.launch === undefined ? workerHookLaunch(process.env, target.helper) : target.launch;
  if (!launch?.provider) return false;
  const powershell = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  const file = path.join(target.dir, "orbit-session.ps1").replaceAll("\\", "/");
  const hook = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ";
  const script = String.raw`
$ErrorActionPreference = 'Stop'
function Read-HookProcess([int]$number) {
  Get-CimInstance Win32_Process -Filter "ProcessId=$number" -Property ProcessId,ParentProcessId,CreationDate,Name,ExecutablePath,CommandLine
}
$peer = & ${quoteWindows(path.join(system, "netstat.exe"))} -ano -p tcp | Select-String '^\s*TCP\s+127\.0\.0\.1:${socket.remotePort}\s+127\.0\.0\.1:${socket.localPort}\s+\S+\s+(\d+)\s*$'
if (@($peer).Count -ne 1) { exit 1 }
$client = Read-HookProcess $peer.Matches[0].Groups[1].Value
if ($client.ExecutablePath -ne ${quoteWindows(powershell)}) { exit 1 }
$shell = Read-HookProcess $client.ParentProcessId
if ($shell.Name -notin @('powershell.exe', 'pwsh.exe') -or $shell.CreationDate -gt $client.CreationDate) { exit 1 }
$expected = ${quoteWindows(hook + quoteWindows(file))}
$suffix = @('if ($?) { exit 0 }', 'if ($LASTEXITCODE) { exit $LASTEXITCODE }', 'exit 1') -join [char]10
$argsLine = ($shell.CommandLine -replace '^("[^"]+"|\S+)\s+', '') -replace '\r', ''
if ($argsLine -ne ('-NoProfile -Command "' + $expected + [char]10 + $suffix + '"')) { exit 1 }
$provider = Read-HookProcess $shell.ParentProcessId
if ($provider.ExecutablePath -ne ${quoteWindows(launch.provider)} -or $provider.CreationDate -gt $shell.CreationDate) { exit 1 }
${launch.node ? `$shim = Read-HookProcess $provider.ParentProcessId
if ($shim.ExecutablePath -ne ${quoteWindows(launch.node)} -or $shim.CreationDate -gt $provider.CreationDate) { exit 1 }
if ($shim.CommandLine -notmatch '^("[^"]+"|\\S+)\\s+("[^"]+"|\\S+)(?:\\s|$)') { exit 1 }
if ($Matches[2].Trim('"').Replace('/', '\\') -ne ${quoteWindows(launch.script)}) { exit 1 }
$provider = $shim` : ""}
${target.helper ? `$wrapper = Read-HookProcess $provider.ParentProcessId
if ($wrapper.Name -ne 'powershell.exe' -or $wrapper.CreationDate -gt $provider.CreationDate) { exit 1 }
$provider = $wrapper` : ""}
if ($provider.ParentProcessId -ne ${target.root}) { exit 1 }
$pane = Read-HookProcess $provider.ParentProcessId
if ($pane.Name -notin @('powershell.exe','pwsh.exe') -or $pane.CreationDate -gt $provider.CreationDate) { exit 1 }
Write-Output 'verified'`;
  try {
    const { stdout } = await run(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 8000, maxBuffer: 4096 });
    return !socket.destroyed && stdout.trim() === "verified";
  } catch {
    return false;
  }
}
