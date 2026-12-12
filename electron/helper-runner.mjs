import { quoteWindows } from "./worker-session.mjs";

// Only literal arguments survive crossing from a pane command to a native process.
export function helperArgv(command) {
  if (!command || /[\r\n\0]/.test(command)) throw new Error("Expected a single worker command");
  let rest = command.trim().replace(/^&\s+/, "");
  const argv = [];
  while (rest) {
    const match = /^(?:'((?:[^']|'')*)'|"([^"$`]*)"|([^\s'"$;&|<>(){}`]+))(?=\s|$)/.exec(rest);
    if (!match) throw new Error("Use literal arguments in a single worker command");
    argv.push(match[1]?.replaceAll("''", "'") ?? match[2] ?? match[3]);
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
    "  try { Invoke-RestMethod -Method Post -Uri ($env:ORBIT_URL + '/api/mailbox') -Headers $headers -ContentType 'application/json' -Body ($body | ConvertTo-Json -Compress) -TimeoutSec 1 -MaximumRedirection 0 | Out-Null; return $true } catch {}",
    ...(profile ? [
      "  if ($eventName -eq 'exit' -and $env:ORBIT_URL -match '^http://127\\.0\\.0\\.1:\\d+$') {",
      "    try {",
      `      $profileDir = ${quoteWindows(profile)}`,
      "      $dir = [IO.Path]::Combine($profileDir, 'mailbox-outbox')",
      "      [void][IO.Directory]::CreateDirectory($dir)",
      "      $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
      "      $tmp = [IO.Path]::Combine($profileDir, ($body.run + '.tmp'))",
      "      $entry = @{ url = $env:ORBIT_URL; headers = $headers; payload = $body } | ConvertTo-Json -Depth 5 -Compress",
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
    `$info.FileName = (Get-Command -Name ${quoteWindows(executable)} -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source`,
    `$info.Arguments = ${quoteWindows(args.map(nativeArg).join(" "))}`,
    "$child = [Diagnostics.Process]::Start($info)",
    "if (!$child) { throw 'Worker failed to start' }",
    "$started = Send-HelperReceipt 'start'",
    "while (!$child.WaitForExit(30000)) { if ($started) { $null = Send-HelperReceipt 'pulse' } else { $started = Send-HelperReceipt 'start' } }",
    "$code = $child.ExitCode",
    "$child.Dispose()",
    "if (!$started -or !(Send-HelperReceipt 'exit' $code)) { Write-Warning 'Worker exit receipt unconfirmed' }",
    "exit $code",
  ].join("\n");
}

export function helperLine(run, command, profile) {
  const script = helperScript(run, helperArgv(command), profile);
  if (script.length > 11000) throw new Error("Shared worker command too long");
  return "powershell.exe -NoProfile -EncodedCommand " + Buffer.from(script, "utf16le").toString("base64");
}
