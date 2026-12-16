import { createHash, createHmac, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { WORKER_SESSION_PS1, claudePromptHook, claudeSessionSettings, workerSessionHook } from "./worker-session.mjs";
import { MAILBOX_ID_PS1, MAILBOX_DELIVERY_PS1 } from "./mailbox-send.mjs";

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const GRANT_PREFIX = "orbit-mailbox-v1";
const WEB_GRANT_PREFIX = "orbit-web-v1";
/** Workers learn orbit-web from this one line: card template, Claude session hooks and --help. */
export const ORBIT_WEB_HINT = "Read any web page with: orbit-web read <url>";
const SECRET_RE = /^[a-f0-9]{64}$/;

/** The server writes it at boot; null until then so the pane opens without orbit-msg. */
export async function readMailboxSecret(dir) {
  const secret = (await fs.readFile(path.join(dir, "mailbox-secret"), "utf8").catch(() => "")).trim();
  return SECRET_RE.test(secret) ? secret : null;
}

function paneGrant(prefix, token, pane, bot, teacher) {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Grant inputs cross the Electron/server process boundary.
  if (typeof token !== "string" || !token || ![pane, bot, teacher].every((id) => typeof id === "string" && ID_RE.test(id))) {
    throw new Error("Invalid mailbox grant");
  }
  const keyId = createHash("sha256").update(`${GRANT_PREFIX}:key:${token}`).digest("hex").slice(0, 8);
  return `${keyId}.${createHmac("sha256", token).update(`${prefix}:${pane}:${bot}:${teacher}`).digest("base64url")}`;
}

/** Scoped to one pane/bot/teacher triple so a pane can only post as itself. */
export const mailboxGrant = (token, pane, bot, teacher) => paneGrant(GRANT_PREFIX, token, pane, bot, teacher);

export async function postHelperRecovery(mailbox, run, event) {
  const { id: pane, botId: bot } = run;
  const teacher = run.teacher ?? bot;
  const grant = paneGrant("orbit-helper-recovery-v1", mailbox.token, pane, bot, teacher);
  const headers = { authorization: `Bearer ${grant}`, "content-type": "application/json", "x-orbit-helper": "recovery",
    "x-orbit-pane": pane, "x-orbit-bot": bot, "x-orbit-teacher": teacher };
  const payload = { event, run: run.helperRun, replacement: run.recovery?.target };
  if (event === "failed" && run.doneReported) payload.code = 0;
  if (event === "report") payload.code = run.doneReported ? 0 : 1;
  const response = await fetch(`${mailbox.url}/api/mailbox`, { method: "POST", headers, body: JSON.stringify(payload), redirect: "error" }).catch(() => null);
  if (response?.ok) return;
  if (event === "resume" || !mailbox.profile || response?.status === 403) throw new Error(`Mailbox post failed: ${response?.status ?? "offline"}`);
  // A handoff cannot be retried after the replacement pane has gone away.
  const dir = path.join(mailbox.profile, "mailbox-outbox");
  const temporary = path.join(mailbox.profile, randomUUID() + ".tmp");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(temporary, JSON.stringify({ url: mailbox.url, headers, payload }));
  await fs.rename(temporary, path.join(dir, `${Date.now()}-${randomUUID()}.json`));
}

/** orbit-web's grant: the server also checks the pane is still open. */
export const paneWebGrant = (token, pane, bot, teacher) => paneGrant(WEB_GRANT_PREFIX, token, pane, bot, teacher);

export function maskMailboxGrants(text) {
  return text.replace(/(?<![A-Za-z0-9_-])((?:[a-f0-9]\n?){8})\.((?:\n?[A-Za-z0-9_-]){43})(?![A-Za-z0-9_-])/g, (_, keyId, secret) => {
    const start = secret.search(/[A-Za-z0-9_-]/);
    return `${keyId}.${secret.slice(0, start)}***${secret.slice(start).replace(/[^\n]/g, "")}`;
  });
}

/** Posts as the pane itself, so the note takes orbit-msg's route to the teacher. */
export async function postPaneNote(mailbox, { pane, bot, teacher }, text, fetchImpl = fetch, identity, permission) {
  // A pane knows its mailbox grant. Only the host can bind a permission transition to a receipt.
  const event = permission ?? (identity?.turnEnded ? `turn-end:${identity.sentAt}` : null);
  const proof = event ? paneGrant(`orbit-permission-v1:${identity.messageId}:${event}:${text}`, mailbox.token, pane, bot, teacher) : null;
  const response = await fetchImpl(`${mailbox.url}/api/mailbox`, {
    method: "POST",
    headers: { authorization: `Bearer ${mailboxGrant(mailbox.token, pane, bot, teacher)}`, "content-type": "application/json", "x-orbit-pane": pane, "x-orbit-bot": bot, "x-orbit-teacher": teacher,
      ...(proof ? { "x-orbit-permission": "Bearer " + proof } : {}) },
    body: JSON.stringify({ text, permission, turnEnded: identity?.turnEnded, kind: !identity?.turnEnded && text.startsWith("STALLED:") ? "stall" : undefined, messageId: identity?.messageId, sentAt: identity?.sentAt, queued: identity?.queued }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Mailbox post failed: ${response.status}`);
}

export function terminalPaneEnv(base, { pane, bot, teacher = bot, mailbox = null }) {
  const env = { ...base, ORBIT_PANE: pane, ORBIT_BOT: bot, ORBIT_TEACHER: teacher };
  if (!mailbox) return env;
  env.ORBIT_URL = mailbox.url;
  env.ORBIT_MSG_AUTH = mailboxGrant(mailbox.token, pane, bot, teacher);
  env.ORBIT_WEB_AUTH = paneWebGrant(mailbox.token, pane, bot, teacher);
  if (mailbox.binDir) {
    const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    env[key] = env[key] ? `${mailbox.binDir}${path.delimiter}${env[key]}` : mailbox.binDir;
  }
  return env;
}

// Exit 1, never 2: a Claude Code Stop hook treats exit 2 as "keep working".
// The .cmd and extensionless shims forward argv here; this script holds the only logic.
const ORBIT_MSG_PS1 = String.raw`$ErrorActionPreference = 'Stop'
$mode = if ($args.Count -ge 2 -and ($args[0] -eq '--hook' -or $args[0] -eq '--notify')) { $args[0] }
if ($args.Count -ge 1 -and @('--help', '-h', '/?') -contains $args[0]) {
  [Console]::Out.WriteLine('usage: orbit-msg "text" | orbit-msg --file <path> | orbit-msg - | orbit-msg --report <DONE|FAIL|BLOCKED> <TASK-NICK> [--plain "<sentence>"] [text]')
  exit 0
}
$auth = if ($env:ORBIT_MSG_AUTH) { $env:ORBIT_MSG_AUTH } else { $env:ORBIT_MSG_TOKEN }
if (-not $env:ORBIT_PANE -or -not $env:ORBIT_URL -or -not $auth) {
  if ($mode) { exit 0 }
  [Console]::Error.WriteLine('orbit-msg: not inside a Wink terminal pane')
  exit 1
}
$report = $null
if ($args.Count -ge 1 -and $args[0] -eq '--report') {
  if ($args.Count -lt 3 -or @('DONE','FAIL','BLOCKED') -notcontains $args[1] -or [string]::IsNullOrWhiteSpace($args[2])) {
    [Console]::Error.WriteLine('usage: orbit-msg --report <DONE|FAIL|BLOCKED> <TASK-NICK> [--plain "<sentence>"] [text|--file <path>|-]')
    exit 1
  }
  $report = @{ status = $args[1]; nick = ($args[2] -replace '\s+', '_'); rest = 3 }
  if ($args.Count -ge 4 -and $args[3] -eq '--plain') {
    if ($args.Count -lt 5 -or [string]::IsNullOrWhiteSpace($args[4])) {
      [Console]::Error.WriteLine('orbit-msg: --plain needs one sentence')
      exit 1
    }
    $report.plain = ([string]$args[4] -replace '\s+', ' ').Trim()
    $report.rest = 5
  }
}
if ([Console]::IsInputRedirected) { try { [Console]::InputEncoding = [Text.Encoding]::UTF8 } catch {} }
function Read-OrbitFile([string]$Path) {
  if (-not $Path) {
    [Console]::Error.WriteLine('orbit-msg: --file needs a path')
    exit 1
  }
  try {
    return [IO.File]::ReadAllText($Path, (New-Object Text.UTF8Encoding $false))
  } catch {
    [Console]::Error.WriteLine("orbit-msg: cannot read file $Path")
    exit 1
  }
}
function Read-OrbitStdin {
  # Get-Variable, not a literal $input: that makes powershell -File swallow stdin first.
  # -Scope Script: a function's own automatic input is empty. The pipeline is on the script.
  try { [Console]::InputEncoding = [Text.Encoding]::UTF8 } catch {}
  $text = (Get-Variable -Name input -Scope Script -ValueOnly -ErrorAction SilentlyContinue | ForEach-Object { $_ }) -join ([string][char]10)
  if (-not $text -and [Console]::IsInputRedirected) { $text = [Console]::In.ReadToEnd() }
  return $text
}
function Get-OrbitMessage {
  # A splatted range arrives as one nested array. Flatten once or -join prints System.Object[].
  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($a in $args) {
    if ($null -ne $a -and $a -is [System.Array]) { foreach ($x in $a) { [void]$parts.Add([string]$x) } }
    else { [void]$parts.Add([string]$a) }
  }
  if ($parts.Count -eq 0) { return (Read-OrbitStdin) }
  if ($parts.Count -eq 1 -and ($parts[0] -eq '-' -or $parts[0] -eq '--stdin')) { return (Read-OrbitStdin) }
  if ($parts -contains '--file') {
    if ($parts.Count -ne 2 -or $parts[0] -ne '--file') {
      [Console]::Error.WriteLine('orbit-msg: --file needs one path and no other message text')
      exit 1
    }
    return (Read-OrbitFile $parts[1])
  }
  return ($parts -join ' ')
}
if ($report) {
  if ($args.Count -gt $report.rest) {
    $rest = @($args[$report.rest..($args.Count - 1)])
    $text = Get-OrbitMessage @rest
  } else { $text = Get-OrbitMessage }
  $reportText = $text
  $branch = 'none'; $sha = 'none'; $dirty = 'unknown'
  # Repo config can run fsmonitor or hooks; neither may see the pane grant.
  $paneVars = @('ORBIT_PANE', 'ORBIT_BOT', 'ORBIT_TEACHER', 'ORBIT_URL', 'ORBIT_MSG_AUTH', 'ORBIT_MSG_TOKEN', 'ORBIT_WEB_AUTH')
  $saved = @{}
  foreach ($name in $paneVars) { $saved[$name] = [Environment]::GetEnvironmentVariable($name); [Environment]::SetEnvironmentVariable($name, $null) }
  try {
    $b = git -c core.fsmonitor=false -c core.hooksPath=NUL rev-parse --abbrev-ref HEAD 2>$null | Select-Object -First 1
    $s = git -c core.fsmonitor=false -c core.hooksPath=NUL rev-parse --short HEAD 2>$null | Select-Object -First 1
    if ($b -and $s) {
      $branch = ([string]$b).Trim() -replace '\s+', '_'
      $sha = ([string]$s).Trim() -replace '\s+', '_'
      $dirty = if (git -c core.fsmonitor=false -c core.hooksPath=NUL status --porcelain 2>$null | Select-Object -First 1) { 'yes' } else { 'no' }
    }
  } catch {} finally {
    foreach ($name in $paneVars) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  }
  $header = "$($report.status) $($report.nick) branch=$branch sha=$sha dirty=$dirty"
  # shared/pane-note.ts reads the line under the header as the sentence a person sees first.
  if ($report.plain) { $header += "` + "`" + String.raw`nPlain: $($report.plain)" }
  $text = if ($text.Trim()) { "$header` + "`" + String.raw`n$text" } else { $header }
} elseif ($mode -eq '--hook') {
  $text = [string](([Console]::In.ReadToEnd() | ConvertFrom-Json).($args[1]))
} elseif ($mode) {
  # Codex notify appends its JSON as one argv and spawns us directly, so no shell re-parses it.
  # Codex also notifies other events and title-naming turns; only a real agent-turn-complete message is a report.
  $event = $args[$args.Count - 1] | ConvertFrom-Json
  $text = if ($event.type -eq 'agent-turn-complete') { [string]($event.($args[1])) } else { '' }
  if ($text.Trim()) {
    try {
      $obj = $text | ConvertFrom-Json -ErrorAction Stop
      if ($obj -is [pscustomobject] -and (@($obj.PSObject.Properties.Name) -join ',') -eq 'title') { $text = '' }
    } catch {}
  }
} elseif ($args.Count) {
  $text = Get-OrbitMessage @args
} else {
  $text = Read-OrbitStdin
}
if (-not $text.Trim()) {
  if ($mode) { exit 0 }
  [Console]::Error.WriteLine('usage: orbit-msg "text"')
  exit 1
}
${MAILBOX_ID_PS1}
$max = 8000
$reportPath = $null
$reportFailed = $false
do {
  $clip = if ($text.Length -gt $max) { $text.Substring(0, $max) + "` + "`" + String.raw`n[truncated]" } else { $text }
  if ($report -and $text.Length -gt $max -and $env:ORBIT_URL -match '^http://127\.0\.0\.1:\d+$' -and $env:ORBIT_BOT -match '^[a-zA-Z0-9_-]{1,128}$') {
    if (-not $reportPath -and -not $reportFailed) {
      try {
        $profile = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__ORBIT_PROFILE__'))
        if (-not $profile) { throw 'orbit-msg: report storage is unavailable' }
        $dir = [IO.Path]::Combine($profile, 'mailbox-reports', $env:ORBIT_BOT)
        $mutex = New-Object Threading.Mutex($false, "Local\OrbitReports-$($env:ORBIT_BOT)")
        $held = $false
        try {
          try { $held = $mutex.WaitOne(10000) } catch [Threading.AbandonedMutexException] { $held = $true }
          if (-not $held) { throw 'orbit-msg: report storage is busy' }
          [void][IO.Directory]::CreateDirectory($dir)
          $reportPath = [IO.Path]::GetFullPath([IO.Path]::Combine($dir, "$([DateTime]::UtcNow.Ticks.ToString('D19'))-$messageId.txt"))
          [IO.File]::WriteAllText($reportPath, $reportText, (New-Object Text.UTF8Encoding $false))
          $files = @(Get-ChildItem -LiteralPath $dir -File -Filter '*.txt' | Where-Object { $_.Name -match '^\d{19}-[a-f0-9-]{36}\.txt$' } | Sort-Object Name -Descending)
          foreach ($file in @($files | Select-Object -Skip 100)) { [IO.File]::Delete($file.FullName) }
        } finally {
          if ($held) { $mutex.ReleaseMutex() }
          $mutex.Dispose()
        }
      } catch { $reportPath = $null; $reportFailed = $true }
    }
    if ($reportPath) {
      $clip += "` + "`" + String.raw`nFull report: $reportPath"
    }
  }
  $payload = @{ text = $clip; messageId = $messageId; sentAt = $sentAt }
  if ($report) { $payload.kind = 'report' } elseif ($mode) { $payload.kind = 'auto' }
  $body = [Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress))
  $max = [int]($max / 2)
} while ($body.Length -gt 16000)
${MAILBOX_DELIVERY_PS1}
if ($failure) {
  if ($failure.Exception.Message -match 'timed out') {
    $line = 'orbit-msg: Wink did not answer in 10s'
  } else {
    # Windows PowerShell leaves ErrorDetails empty; the server's reason is still on the response stream.
    $detail = $failure.ErrorDetails.Message
    if (-not $detail) { $detail = try { (New-Object IO.StreamReader($failure.Exception.Response.GetResponseStream())).ReadToEnd() } catch { $null } }
    $reason = try { ($detail | ConvertFrom-Json).error } catch { $null }
    $line = "orbit-msg: $(if ($reason) { $reason } else { $failure.Exception.Message })"
  }
  if ($report -and $env:ORBIT_REPORT_SIGNAL) { try { [IO.File]::WriteAllText($env:ORBIT_REPORT_SIGNAL, $line) } catch {} }
  [Console]::Error.WriteLine($line)
  exit 1
}
# Run by name, PowerShell keeps git's 128 from the branch probe in $LASTEXITCODE outside a repo.
exit 0
`;

// Each argument is stored with %~1 while delayed expansion is off, then
// re-quoted and inserted with delayed expansion on. That happens after cmd
// parses the powershell line, so a quote, pipe or redirect in the text cannot
// split it. powershell -File treats a bare "-" as its own switch, so a lone
// "-" that is the whole message is rewritten. A dash inside other text is not.
const ORBIT_MSG_CMD = String.raw`@echo off
setlocal DisableDelayedExpansion
rem Save the script path first: shift also moves the batch name.
set "ORBIT_MSG_PS1=%~dp0orbit-msg.ps1"
set "N=0"
:orbit_msg_next
if "%~1"=="" goto orbit_msg_run
set /a N+=1 >nul
set "A%N%=%~1"
shift
goto orbit_msg_next
:orbit_msg_run
setlocal EnableDelayedExpansion
rem orbit-msg - , or orbit-msg --report STATUS NICK [--plain SENTENCE] -
if "%N%"=="1" if "!A1!"=="-" set "A1=--stdin"
if "%N%"=="4" if /I "!A1!"=="--report" if "!A4!"=="-" set "A4=--stdin"
if "%N%"=="6" if /I "!A1!"=="--report" if "!A4!"=="--plain" if "!A6!"=="-" set "A6=--stdin"
set "ORBIT_MSG_FWD="
for /L %%I in (1,1,!N!) do if defined ORBIT_MSG_FWD (set "ORBIT_MSG_FWD=!ORBIT_MSG_FWD! "!A%%I!"") else (set "ORBIT_MSG_FWD="!A%%I!"")
where pwsh >nul 2>nul
if errorlevel 1 (
  powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "!ORBIT_MSG_PS1!" !ORBIT_MSG_FWD!
) else (
  pwsh -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "!ORBIT_MSG_PS1!" !ORBIT_MSG_FWD!
)
`;

const ORBIT_MSG_SH = String.raw`#!/bin/bash
if command -v pwsh.exe >/dev/null 2>&1; then
  ps=pwsh.exe
else
  ps=powershell.exe
fi
script=$(dirname "$0")/orbit-msg.ps1
# powershell -File binds a bare "-" as its own switch and never passes it on.
# Rewrite only a lone "-" that is the whole message.
if [ "$#" -eq 1 ] && [ "$1" = "-" ]; then
  set -- --stdin
elif [ "$#" -eq 4 ] && [ "$1" = "--report" ] && [ "$4" = "-" ]; then
  set -- "$1" "$2" "$3" --stdin
elif [ "$#" -eq 6 ] && [ "$1" = "--report" ] && [ "$4" = "--plain" ] && [ "$6" = "-" ]; then
  set -- "$1" "$2" "$3" "$4" "$5" --stdin
fi
exec "$ps" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$script" "$@"
`;

const ORBIT_CLEAN_PS1 = String.raw`$ErrorActionPreference = 'Stop'
if ($args.Count -ne 1 -or [string]$args[0] -cnotmatch '^[A-Z0-9][A-Z0-9-]{0,63}$') {
  [Console]::Error.WriteLine('usage: orbit-clean <NICKNAME> (uppercase letters, digits and hyphens)')
  exit 1
}
try {
  if (-not $env:TEMP) { throw 'TEMP is not set' }
  $temp = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $env:TEMP).ProviderPath).TrimEnd([IO.Path]::DirectorySeparatorChar)
  $target = [IO.Path]::GetFullPath([IO.Path]::Combine($temp, 'wink-' + $args[0]))
  if (-not [string]::Equals([IO.Path]::GetDirectoryName($target), $temp, [StringComparison]::OrdinalIgnoreCase)) { throw 'scratch must be directly inside TEMP' }
  if (-not (Test-Path -LiteralPath $target)) {
    [Console]::Out.WriteLine('orbit-clean: nothing to clean: ' + $target)
    exit 0
  }
  $root = Get-Item -LiteralPath $target -Force
  if (-not $root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'scratch must be a directory, not a reparse point' }
  $pending = New-Object 'System.Collections.Generic.Stack[string]'
  $pending.Push($target)
  [long]$size = 0
  while ($pending.Count) {
    $dir = $pending.Pop()
    foreach ($item in (Get-ChildItem -LiteralPath $dir -Force)) {
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName) }
        else { [IO.File]::Delete($item.FullName) }
      } elseif ($item.PSIsContainer) { $pending.Push($item.FullName) }
      else { $size += $item.Length }
    }
  }
  Remove-Item -LiteralPath $target -Recurse -Force
  [Console]::Out.WriteLine('orbit-clean: removed ' + $target + ' (' + $size + ' bytes)')
} catch {
  [Console]::Error.WriteLine('orbit-clean: ' + $_.Exception.Message)
  exit 1
}
`;

const ORBIT_CLEAN_CMD = String.raw`@echo off
setlocal DisableDelayedExpansion
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0orbit-clean.ps1" %*
exit /b %errorlevel%
`;

const ORBIT_CLEAN_SH = String.raw`#!/bin/bash
exec powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$(dirname "$0")/orbit-clean.ps1" "$@"
`;

export const ORBIT_WEB_HELP = [
  "usage: orbit-web read <url>",
  "Prints a public web page as text through Wink's reader: pages, PDFs, YouTube, Hacker News, GitHub, arXiv.",
  "It opens many sites your own fetch tool can't. Quote URLs that hold & or spaces.",
];

// All three launchers make this one curl call: the grant and pane ids come in through --variable,
// never the command line, and curl encodes the URL itself.
const ORBIT_WEB_CURL = [
  "-sS", "-G", "--noproxy", "*", "--max-time", "60", "--fail-with-body",
  ...["ORBIT_URL", "ORBIT_WEB_AUTH", "ORBIT_PANE", "ORBIT_BOT", "ORBIT_TEACHER"].flatMap((name) => ["--variable", `%${name}`]),
  "--expand-header", "authorization: Bearer {{ORBIT_WEB_AUTH}}",
  ...["pane", "bot", "teacher"].flatMap((name) => ["--expand-header", `x-orbit-${name}: {{ORBIT_${name.toUpperCase()}}}`]),
];
const ORBIT_WEB_ROUTE = "{{ORBIT_URL}}/api/pane/web-read";

// cmd parses %~2 once, inside quotes, with delayed expansion off: & % ! in the URL stay text.
const ORBIT_WEB_CMD = [
  "@echo off",
  "setlocal DisableDelayedExpansion",
  'if /I not "%~1"=="read" goto orbit_web_usage',
  'if "%~2"=="" goto orbit_web_usage',
  "if not defined ORBIT_WEB_AUTH (",
  "  echo orbit-web: not inside a Wink terminal pane 1>&2",
  "  exit /b 1",
  ")",
  `"%SystemRoot%\\System32\\curl.exe" ${ORBIT_WEB_CURL.map((arg) => (/[\s:]/.test(arg) ? `"${arg}"` : arg).replaceAll("%", "%%")).join(" ")} --data-urlencode "url=%~2" --expand-url "${ORBIT_WEB_ROUTE}"`,
  "exit /b %errorlevel%",
  ":orbit_web_usage",
  ...ORBIT_WEB_HELP.map((line) => `echo ${line.replace(/[<>&|^]/g, "^$&")}`),
  'if /I "%~1"=="--help" exit /b 0',
  'if /I "%~1"=="-h" exit /b 0',
  'if "%~1"=="/?" exit /b 0',
  "exit /b 1",
  "",
].join("\n");

// PowerShell runs this in place of the .cmd, so its own argument passing never meets cmd's parser.
const ORBIT_WEB_PS1 = [
  "if ($args.Count -ne 2 -or $args[0] -ne 'read' -or -not [string]$args[1]) {",
  ...ORBIT_WEB_HELP.map((line) => `  [Console]::Out.WriteLine('${line.replaceAll("'", "''")}')`),
  "  exit $(if ($args.Count -eq 1 -and @('--help', '-h', '/?') -contains $args[0]) { 0 } else { 1 })",
  "}",
  "# Outside a pane, a job on this PC reads with the token Wink writes at each boot.",
  "$jobUrl = ''; $jobToken = ''",
  "if (-not $env:ORBIT_WEB_AUTH) {",
  "  try {",
  "    $dir = if ($env:OMB_DATA_DIR) { $env:OMB_DATA_DIR } else { Join-Path $env:USERPROFILE '.orbit' }",
  "    $job = [IO.File]::ReadAllText((Join-Path $dir 'web-job.json')) | ConvertFrom-Json",
  "    $jobUrl = [string]$job.url; $jobToken = [string]$job.token",
  "  } catch {}",
  "}",
  "if (-not ($jobUrl -and $jobToken) -and (-not $env:ORBIT_WEB_AUTH -or -not $env:ORBIT_URL)) {",
  "  [Console]::Error.WriteLine('orbit-web: not inside a Wink terminal pane')",
  "  exit 1",
  "}",
  "# Run in place, so the job's values must not outlive this call in the caller's session.",
  "$saved = @{}",
  "if ($jobUrl -and $jobToken) {",
  "  $name = if ($env:ORBIT_JOB) { $env:ORBIT_JOB } else { 'default' }",
  "  $vars = @{ ORBIT_URL = $jobUrl; ORBIT_WEB_AUTH = $jobToken; ORBIT_PANE = 'job-' + $name; ORBIT_BOT = 'job'; ORBIT_TEACHER = 'job' }",
  "  foreach ($key in $vars.Keys) { $saved[$key] = [Environment]::GetEnvironmentVariable($key); [Environment]::SetEnvironmentVariable($key, $vars[$key]) }",
  "}",
  "# A captured native stream is decoded with the console code page; pages are UTF-8.",
  "$encoding = [Console]::OutputEncoding",
  "try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}",
  "try {",
  `  & "$env:SystemRoot\\System32\\curl.exe" ${ORBIT_WEB_CURL.map((arg) => `'${arg}'`).join(" ")} --data-urlencode ('url=' + $args[1]) --expand-url '${ORBIT_WEB_ROUTE}'`,
  "  $code = $LASTEXITCODE",
  "} finally {",
  "  try { [Console]::OutputEncoding = $encoding } catch {}",
  "  foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key, $saved[$key]) }",
  "}",
  "exit $code",
  "",
].join("\n");

// Git's curl turns non-ASCII arguments into "?": sh sends the URL on stdin, cmd and ps1 skip Git's curl.
const ORBIT_WEB_SH = [
  "#!/bin/sh",
  'if [ "$#" -ne 2 ] || [ "$1" != read ] || [ -z "$2" ]; then',
  ...ORBIT_WEB_HELP.map((line) => `  printf '%s\\n' '${line.replaceAll("'", "'\\''")}'`),
  '  case "$1" in --help|-h) exit 0 ;; esac',
  "  exit 1",
  "fi",
  'if [ -z "$ORBIT_WEB_AUTH" ] || [ -z "$ORBIT_URL" ]; then',
  "  echo 'orbit-web: not inside a Wink terminal pane' >&2",
  "  exit 1",
  "fi",
  `printf '%s' "$2" | curl ${ORBIT_WEB_CURL.map((arg) => `'${arg}'`).join(" ")} --data-urlencode url@- --expand-url '${ORBIT_WEB_ROUTE}'`,
  "",
].join("\n");

// Claude Code swaps hook stdout over 10,000 chars for a 2,000-char preview, so each part stays under 9,900.
// "card" prints the first card; "progress" prints follow-up cards, then the card's progress file.
const ORBIT_COMPACT_PS1 = String.raw`$ErrorActionPreference = 'Stop'
$part = [string]$args[0]
$max = 9900
$nl = [string][char]10
$utf8 = New-Object Text.UTF8Encoding $false
function Get-Clip([string]$Text, [int]$Keep, [bool]$Tail) {
  if ($Tail) {
    $start = $Text.Length - $Keep
    if ($start -gt 0 -and [char]::IsLowSurrogate($Text[$start])) { $start += 1 }
    return $Text.Substring($start)
  }
  if ($Keep -gt 0 -and [char]::IsHighSurrogate($Text[$Keep - 1])) { $Keep -= 1 }
  return $Text.Substring(0, $Keep)
}
function Get-Block([string]$Label, [string]$Path, [string]$Text, [int]$Keep, [bool]$Tail) {
  $head = $Label + ': ' + $Path + $nl
  if ($Text.Length -le $Keep) { return $head + $Text }
  $clip = Get-Clip $Text ([Math]::Max(0, $Keep)) $Tail
  if ($Tail) { return $head + '[cut] Read ' + $Path + ' for the start.' + $nl + $clip }
  return $head + $clip + $nl + '[cut] Read ' + $Path + ' for the rest.'
}
try {
  $hook = (New-Object IO.StreamReader([Console]::OpenStandardInput(), $utf8)).ReadToEnd() | ConvertFrom-Json
  if ($part -eq 'card' -and $hook.hook_event_name -eq 'SessionStart' -and $hook.source -eq 'compact' -and $env:ORBIT_COMPACT_SIGNAL) {
    # Hook stdout belongs to Claude; the pane watches this file instead.
    try { [IO.File]::WriteAllText($env:ORBIT_COMPACT_SIGNAL, '') } catch {}
  }
  $cwd = [string]$hook.cwd
  $ask = New-Object Text.RegularExpressions.Regex('^\s*Read\s+"?(.+?\.md)"?\s+and do it')
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $cards = New-Object System.Collections.Generic.List[string]
  $stream = New-Object IO.FileStream([string]$hook.transcript_path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
  $reader = New-Object IO.StreamReader($stream, $utf8, $false, 1048576)
  try {
    # Tool results and summaries can quote a card prompt too; only a message that starts with one counts.
    while ($null -ne ($line = $reader.ReadLine())) {
      if ($line.IndexOf(' and do it', [StringComparison]::Ordinal) -lt 0) { continue }
      # Claude Code writes compact JSONL; these literals assume no space after the colon.
      if ($line.IndexOf('"content":"Read ', [StringComparison]::Ordinal) -lt 0 -and $line.IndexOf('"prompt":"Read ', [StringComparison]::Ordinal) -lt 0 -and $line.IndexOf('"text":"Read ', [StringComparison]::Ordinal) -lt 0) { continue }
      try {
        $o = $line | ConvertFrom-Json
        $text = $null
        if ($o.type -eq 'user') {
          $c = $o.message.content
          $text = if ($c -is [string]) { $c } else { @($c | Where-Object { $_.type -eq 'text' } | ForEach-Object { [string]$_.text })[0] }
        } elseif ($o.type -eq 'attachment' -and $o.attachment.type -eq 'queued_command') {
          $text = [string]$o.attachment.prompt
        }
        $m = $ask.Match([string]$text)
        if (-not $m.Success) { continue }
        $card = $m.Groups[1].Value
        if ($cwd) { $card = [IO.Path]::Combine($cwd, $card) }
        if ($seen.Add($card)) { [void]$cards.Add($card) }
      } catch {}
    }
  } finally { $reader.Dispose() }
  $hint = if ($part -eq 'card' -and $env:ORBIT_WEB_AUTH) { '__ORBIT_WEB_HINT__' } else { '' }
  if ($cards.Count -eq 0 -and -not $hint) { exit 0 }
  $card = if ($cards.Count) { $cards[0] } else { $null }
  # A listed card that is gone throws here, so both parts stay silent.
  $cardText = if ($card) { [IO.File]::ReadAllText($card, $utf8) } else { $null }
  if (-not $card) {
    $out = $hint
  } elseif ($part -eq 'card') {
    $out = $(if ($hint) { $hint + $nl + $nl } else { '' }) + 'Context was just compacted. Your card follows word for word; its follow-ups and progress file come in a second note.' + $nl + $nl
    $cut = '[cut] Read ' + $card + ' for the rest.'
    $out += Get-Block 'Card' $card $cardText ($max - $out.Length - ('Card: ' + $card).Length - $cut.Length - 2) $false
  } elseif ($part -eq 'progress') {
    $out = 'Context was just compacted. The follow-ups and progress file for ' + $card + ' follow word for word.'
    foreach ($follow in ($cards | Select-Object -Skip 1)) {
      try { $text = [IO.File]::ReadAllText($follow, $utf8) } catch { continue }
      $block = Get-Block 'Follow-up' $follow $text 1000 $false
      if ($out.Length + $block.Length -gt 6000) { $block = 'Follow-up: ' + $follow + $nl + '[cut] Read ' + $follow + ' for the rest.' }
      $out += $nl + $nl + $block
    }
    $progress = Join-Path (Split-Path $card) ([IO.Path]::GetFileNameWithoutExtension($card) + '.progress.md')
    $text = try { [IO.File]::ReadAllText($progress, $utf8) } catch { $null }
    if ($null -eq $text) {
      $out += $nl + $nl + 'Progress: ' + $progress + $nl + 'No progress file yet.'
    } else {
      $out += $nl + $nl
      $cut = '[cut] Read ' + $progress + ' for the start.'
      $out += Get-Block 'Progress' $progress $text ($max - $out.Length - ('Progress: ' + $progress).Length - $cut.Length - 2) $true
    }
  } else { exit 0 }
  $bytes = $utf8.GetBytes($out)
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
} catch {}
exit 0
`;

// Claude Code runs status lines like hooks, in Git Bash; the user's own line runs there too, scaled to the compact window.
// The pane parses the last line, "ctx 241k/300k", for its context note.
const ORBIT_STATUS_PS1 = String.raw`$ErrorActionPreference = 'Stop'
$window = [int]$args[0]
$utf8 = New-Object Text.UTF8Encoding $false
function Get-StatusBash {
  $wsl = '[\\/](?:System32|SysWOW64|Sysnative)[\\/]bash\.exe$'
  if ($env:CLAUDE_CODE_GIT_BASH_PATH -and $env:CLAUDE_CODE_GIT_BASH_PATH -notmatch $wsl) { return $env:CLAUDE_CODE_GIT_BASH_PATH }
  $git = (Get-Command git.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if ($git) {
    $root = Split-Path (Split-Path $git)
    foreach ($candidate in @((Join-Path $root 'bin\bash.exe'), (Join-Path (Split-Path $root) 'bin\bash.exe'))) {
      if ($candidate -notmatch $wsl -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
  }
  foreach ($command in (Get-Command bash.exe -All -ErrorAction SilentlyContinue)) {
    if ($command.Source -and $command.Source -notmatch $wsl) { return $command.Source }
  }
}
$out = ''
try {
  $status = (New-Object IO.StreamReader([Console]::OpenStandardInput(), $utf8)).ReadToEnd() | ConvertFrom-Json
  $ctx = $status.context_window
  $tokens = [int64]$ctx.total_input_tokens
  $ctx.context_window_size = $window
  if ($null -ne $ctx.used_percentage) {
    $ctx.used_percentage = [Math]::Min(100, [int][Math]::Round($tokens * 100 / $window))
    $ctx.remaining_percentage = 100 - $ctx.used_percentage
  }
  try {
    $dir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }
    $command = [string]([IO.File]::ReadAllText((Join-Path $dir 'settings.json'), $utf8) | ConvertFrom-Json).statusLine.command
    $bash = Get-StatusBash
    if ($command -and $command.IndexOf('orbit-status.ps1', [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      $info = New-Object Diagnostics.ProcessStartInfo($bash, '-c "eval \"$ORBIT_STATUS_COMMAND\""')
      $info.EnvironmentVariables['ORBIT_STATUS_COMMAND'] = $command
      $info.UseShellExecute = $false
      $info.CreateNoWindow = $true
      $info.RedirectStandardInput = $true
      $info.RedirectStandardOutput = $true
      $info.StandardOutputEncoding = $utf8
      $user = [Diagnostics.Process]::Start($info)
      $bytes = $utf8.GetBytes(($status | ConvertTo-Json -Depth 32 -Compress))
      $user.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
      $user.StandardInput.Close()
      $out = $user.StandardOutput.ReadToEnd().TrimEnd()
      $user.WaitForExit()
      if ($out) { $out += [char]10 }
    }
  } catch {}
  $out += 'ctx ' + [Math]::Round($tokens / 1000) + 'k/' + [Math]::Round($window / 1000) + 'k'
} catch {}
$bytes = $utf8.GetBytes($out)
$stdout = [Console]::OpenStandardOutput()
$stdout.Write($bytes, 0, $bytes.Length)
$stdout.Flush()
exit 0
`;

const WAITING_NOTE = "WAITING: this worker is stuck on an on-screen prompt (permission check or question). terminal_read its pane, then answer with key presses or tell the user.";

// permission_prompt also fires for AskUserQuestion; idle_prompt would repeat after every finished turn.
// A plain note, not --hook: the report dedup can swallow an auto note.
// Compacts at about 267k (window minus 33k), well before the 1M default.
const CLAUDE_COMPACT_WINDOW = 300_000;

function claudeWorkerSettings(dir) {
  const command = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(dir, "orbit-msg.ps1").replace(/\\/g, "/")}" "${WAITING_NOTE}"`;
  const compact = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(dir, "orbit-compact.ps1").replace(/\\/g, "/")}"`;
  const status = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(dir, "orbit-status.ps1").replace(/\\/g, "/")}" ${CLAUDE_COMPACT_WINDOW}`;
  return `${JSON.stringify({
    autoCompactWindow: CLAUDE_COMPACT_WINDOW,
    skipDangerousModePermissionPrompt: true,
    permissions: { allow: ["Bash(orbit-clean:*)", "PowerShell(orbit-clean *)"] },
    statusLine: { type: "command", command: status },
    hooks: {
      Notification: [{ matcher: "permission_prompt", hooks: [{ type: "command", command, timeout: 90 }, claudePromptHook(dir)] }],
      SessionStart: [{ matcher: "compact", hooks: ["card", "progress"].map((part) => ({ type: "command", command: `${compact} ${part}`, timeout: 30 })) },
        { matcher: "startup|resume", hooks: [{ type: "command", command: workerSessionHook(dir), timeout: 15 }] }],
    },
  }, null, 2)}\n`;
}

/** orbit-msg and the Claude worker hook settings rendered for `dir`, as [name, content] pairs. */
export function orbitBinFiles(dir, profile = "") {
  // Keep paths ASCII for Windows PowerShell's ANSI script reader.
  const encodedProfile = Buffer.from(profile, "utf8").toString("base64");
  return [
    ["orbit-msg.ps1", ORBIT_MSG_PS1.replaceAll("__ORBIT_PROFILE__", encodedProfile).replace(/\r?\n/g, "\r\n")],
    ["orbit-msg.cmd", ORBIT_MSG_CMD.replace(/\r?\n/g, "\r\n")],
    ["orbit-msg", ORBIT_MSG_SH],
    ["orbit-clean.ps1", ORBIT_CLEAN_PS1.replace(/\r?\n/g, "\r\n")],
    ["orbit-clean.cmd", ORBIT_CLEAN_CMD.replace(/\r?\n/g, "\r\n")],
    ["orbit-clean", ORBIT_CLEAN_SH],
    ["orbit-web.ps1", ORBIT_WEB_PS1.replace(/\r?\n/g, "\r\n")],
    ["orbit-web.cmd", ORBIT_WEB_CMD.replace(/\r?\n/g, "\r\n")],
    ["orbit-web", ORBIT_WEB_SH],
    ["orbit-compact.ps1", ORBIT_COMPACT_PS1.replaceAll("__ORBIT_WEB_HINT__", ORBIT_WEB_HINT).replace(/\r?\n/g, "\r\n")],
    ["orbit-status.ps1", ORBIT_STATUS_PS1.replace(/\r?\n/g, "\r\n")],
    ["orbit-session.ps1", WORKER_SESSION_PS1.replaceAll("__ORBIT_PROFILE__", encodedProfile).replaceAll("__ORBIT_WEB_HINT__", ORBIT_WEB_HINT).replace(/\r?\n/g, "\r\n")],
    ["claude-worker.json", claudeWorkerSettings(dir)],
    ["claude-session.json", claudeSessionSettings(dir)],
  ];
}

/** Writes orbit-msg and the Claude worker hook settings into `dir`; Windows only, returns null elsewhere. */
export async function installOrbitMsg(dir, platform = process.platform, profile = path.dirname(dir)) {
  if (platform !== "win32") return null;
  await fs.mkdir(dir, { recursive: true });
  for (const [name, content] of orbitBinFiles(dir, profile)) {
    const target = path.join(dir, name);
    if ((await fs.readFile(target, "utf8").catch(() => null)) !== content) {
      const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, content);
      try {
        await fs.rename(tmp, target);
      } catch (error) {
        await fs.rm(tmp, { force: true });
        throw error;
      }
    }
  }
  await fs.rm(path.join(dir, "orbit-mailbox.ps1"), { force: true });
  return dir;
}
