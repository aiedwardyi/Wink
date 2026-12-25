import { isWindowsQuote, quoteWindows } from "./worker-session.mjs";
import { managedWorkerCommand } from "./terminal-worker.mjs";
import { parseCmdShim, windowsFile, windowsNode } from "../shared/windows-path.mjs";

// Only literal arguments survive crossing from a pane command to a native process.
export function helperArgv(command) {
  if (!command || /[\r\n\0]/.test(command)) throw new Error("Expected a single worker command");
  let rest = command.trim().replace(/^&\s+/, "");
  const argv = [];
  while (rest) {
    const match = /^(?:'((?:[^']|'')*)'|"([^"$`]*)"|([^\s'"$;&|<>(){}`]+))(?=\s|$)/.exec(rest);
    if (!match) throw new Error("Use literal arguments in a single worker command");
    const literal = match[1]?.replace(/(.)\1/gu, (pair, mark) => isWindowsQuote(mark) ? mark : pair);
    argv.push(literal ?? match[2] ?? match[3]);
    rest = rest.slice(match[0].length).trimStart();
  }
  if (!argv.length) throw new Error("Missing worker executable");
  return argv;
}

const nativeArg = value => '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1") + '"';

export function helperScript(run, [program, ...args], profile) {
  if (!/^[a-f0-9-]{36}$/.test(run)) throw new Error("Invalid helper run");
  const executable = /\.exe$/i.test(program) ? program : program + ".exe";
  return [
    "$ErrorActionPreference = 'Stop'",
    "if (!$env:ORBIT_MSG_AUTH -or !$env:ORBIT_URL) { throw 'Missing pane mailbox' }",
    "$headers = @{ Authorization = 'Bearer ' + $env:ORBIT_MSG_AUTH; 'X-Orbit-Helper' = '1'; 'X-Orbit-Bot' = $env:ORBIT_BOT; 'X-Orbit-Pane' = $env:ORBIT_PANE; 'X-Orbit-Teacher' = $env:ORBIT_TEACHER }",
    "function Send-HelperReceipt($eventName, $code) {",
    `  $body = @{ run = '${run}'; event = $eventName }`,
    "  if ($null -ne $code) { $body.code = $code }",
    "  $url = $env:ORBIT_URL",
    ...(profile ? [
      `  $profileDir = ${quoteWindows(profile)}`,
      "  if ($url -match '^http://127\\.0\\.0\\.1:\\d+$') {",
      "    $current = try { [IO.File]::ReadAllText([IO.Path]::Combine($profileDir, 'terminal-discovery.json')) | ConvertFrom-Json } catch { $null }",
      "    if ($current.mailboxUrl -is [string] -and $current.mailboxUrl -match '^http://127\\.0\\.0\\.1:\\d+$') { $url = $current.mailboxUrl }",
      "  }",
    ] : []),
    "  try { Invoke-RestMethod -Method Post -Uri ($url + '/api/mailbox') -Headers $headers -ContentType 'application/json' -Body ($body | ConvertTo-Json -Compress) -TimeoutSec 1 -MaximumRedirection 0 | Out-Null; return $true } catch {}",
    ...(profile ? [
      "  if ($eventName -eq 'exit' -and $env:ORBIT_URL -match '^http://127\\.0\\.0\\.1:\\d+$') {",
      "    try {",
      "      $dir = [IO.Path]::Combine($profileDir, 'mailbox-outbox')",
      "      [void][IO.Directory]::CreateDirectory($dir)",
      "      $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
      "      $tmp = [IO.Path]::Combine($profileDir, ($body.run + '.tmp'))",
      "      $entry = @{ url = $env:ORBIT_URL; headers = $headers; payload = $body; retryStart = !$started } | ConvertTo-Json -Depth 5 -Compress",
      "      [IO.File]::WriteAllText($tmp, $entry, (New-Object Text.UTF8Encoding $false))",
      "      [IO.File]::Move($tmp, [IO.Path]::Combine($dir, ($stamp.ToString() + '-' + $body.run + '.json')))",
      "    } catch {}",
      "  }",
    ] : []),
    "  return $false",
    "}",
    "$info = New-Object System.Diagnostics.ProcessStartInfo",
    "$info.UseShellExecute = $false",
    "$info.WorkingDirectory = (Get-Location).ProviderPath",
    `$info.Arguments = ${quoteWindows(args.map(nativeArg).join(" "))}`,
    ...(program === "claude" ? [
      // The remote PC may have only an npm shim. Resolve its target without interpreting the batch file.
      "$exe = Get-Command claude.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1",
      "if ($exe) { $info.FileName = $exe.Source } else {",
      "  $shim = (Get-Command claude.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source",
      "  $dir = Split-Path -Parent $shim",
      String.raw`  $targets = [regex]::Matches([IO.File]::ReadAllText($shim), '(?i)"%~?dp0%?[\\/]?([^"\r\n]+\.(?:[cm]?js|exe))"')`,
      "  foreach ($match in $targets) {",
      "    $file = Join-Path $dir $match.Groups[1].Value",
      "    if (!(Test-Path -LiteralPath $file -PathType Leaf) -or (Split-Path -Leaf $file) -eq 'node.exe') { continue }",
      "    if ([IO.Path]::GetExtension($file) -eq '.exe') { $info.FileName = $file; break }",
      "    $node = Join-Path $dir 'node.exe'",
      "    if (!(Test-Path -LiteralPath $node -PathType Leaf)) { $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }",
      "    $info.FileName = $node",
      `    $info.Arguments = '"' + $file + '" ' + $info.Arguments`,
      "    break",
      "  }",
      "  if (!$info.FileName) { throw 'Cannot resolve shared worker command' }",
      "}",
    ] : [`$info.FileName = (Get-Command -Name ${quoteWindows(executable)} -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source`]),
    "$child = [Diagnostics.Process]::Start($info)",
    "if (!$child) { throw 'Worker failed to start' }",
    "$started = Send-HelperReceipt 'start'",
    "while (!$child.WaitForExit(30000)) { if ($started) { $null = Send-HelperReceipt 'pulse' } else { $started = Send-HelperReceipt 'start' } }",
    "$code = $child.ExitCode",
    "$child.Dispose()",
    "if (!$started) { $started = Send-HelperReceipt 'start' }",
    "if (!(Send-HelperReceipt 'exit' $code)) { Write-Warning 'Worker exit receipt unconfirmed' }",
    "exit $code",
  ].join("\n");
}

// Resolve on the launching PC, using the pane's PATH. Never send a local path to a remote pane.
function localArgv(command, env) {
  const argv = helperArgv(command);
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const find = cli => windowsFile(cli, path, env.PATHEXT);
  const file = find(argv[0]);
  if (file && /\.(cmd|bat)$/i.test(file)) {
    const direct = parseCmdShim(file, dir => windowsNode(dir, find));
    if (!direct) throw new Error("Cannot resolve shared worker command");
    return [direct.command, ...direct.args, ...argv.slice(1)];
  }
  if (file && /\.exe$/i.test(file)) argv[0] = file;
  return argv;
}

export function helperLine(run, command, profile, env = process.env, binDir) {
  const worker = command?.executable ? command : null;
  const literal = worker ? managedWorkerCommand({ ...worker, clearEnv: [] }, env, "win32", binDir) : command;
  const script = helperScript(run, localArgv(literal, env), profile);
  if (script.length > 11000) throw new Error("Shared worker command too long");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  // The pane shell owns cleanup, including a failed helper start.
  if (worker?.clearEnv?.length) return managedWorkerCommand({ executable: "powershell.exe", args: ["-NoProfile", "-EncodedCommand", encoded], clearEnv: worker.clearEnv }, env, "win32");
  return "powershell.exe -NoProfile -EncodedCommand " + encoded;
}
