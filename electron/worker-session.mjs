import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { workerActivity, workerModelEvent } from "./worker-activity.mjs";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const canonical = (cwd) => process.platform === "win32" ? path.resolve(cwd).toLowerCase() : path.resolve(cwd);

export const WORKER_SESSION_PS1 = String.raw`$ErrorActionPreference = 'Stop'
# Claude's hook passes "web": its stdout joins the session's context.
if ($args.Count -ge 1 -and $args[0] -eq 'web' -and $env:ORBIT_WEB_AUTH) { [Console]::Out.WriteLine('__ORBIT_WEB_HINT__') }
if (-not $env:ORBIT_SESSION_URL -or -not $env:ORBIT_SESSION_AUTH -or -not $env:ORBIT_SESSION_GENERATION) { exit 0 }
if ($env:ORBIT_SESSION_URL -notmatch '^http://127\.0\.0\.1:\d+/v1/terminal/session$') { exit 1 }
try {
  [Console]::InputEncoding = [Text.Encoding]::UTF8
  $text = (Get-Variable -Name input -Scope Script -ValueOnly -ErrorAction SilentlyContinue | ForEach-Object { $_ }) -join ([string][char]10)
  if (-not $text -and [Console]::IsInputRedirected) { $text = [Console]::In.ReadToEnd() }
  $hook = $text | ConvertFrom-Json
  $fields = @{ pane = $env:ORBIT_PANE; launchGeneration = $env:ORBIT_SESSION_GENERATION; session_id = $hook.session_id; cwd = $hook.cwd }
  if ($hook.hook_event_name -eq 'SessionStart' -and @('startup','resume') -contains $hook.source) {
    $fields.source = $hook.source
    $fields.transcript_path = $hook.transcript_path
  } elseif ($hook.hook_event_name -eq 'Notification' -and $hook.notification_type -eq 'permission_prompt') {
    $fields.source = 'permission_prompt'
    $fields.started = ([DateTimeOffset][Diagnostics.Process]::GetCurrentProcess().StartTime).ToUnixTimeMilliseconds()
  } elseif (@('PermissionRequest','PreModelRequest','Stop','Interrupt') -contains $hook.hook_event_name -and $hook.turn_id) {
    $fields.source = $hook.hook_event_name
    $fields.turn = $hook.turn_id
    $fields.eventId = [Guid]::NewGuid().ToString()
    $fields.started = ([DateTimeOffset][Diagnostics.Process]::GetCurrentProcess().StartTime).ToUnixTimeMilliseconds()
    if ($fields.source -eq 'PermissionRequest') {
      # Codex fires this hook before automatic review too. Only the turn context names the reviewer.
      try {
        $stream = [IO.File]::Open($hook.transcript_path, 'Open', 'Read', [IO.FileShare]'ReadWrite, Delete')
        $reader = [IO.StreamReader]::new($stream)
        try {
          $reviewer = $null
          while ($null -ne ($line = $reader.ReadLine())) {
            if (-not $line.Contains('"turn_context"') -or -not $line.Contains($hook.turn_id)) { continue }
            $row = $line | ConvertFrom-Json
            if ($row.type -ceq 'turn_context' -and $row.payload.turn_id -ceq $hook.turn_id) {
              $reviewer = $row.payload.approvals_reviewer
            }
          }
          if ($reviewer -ceq 'auto_review') { exit 0 }
        } finally { $reader.Dispose() }
      } catch {} # Keep notifying when the current turn cannot be verified.
      $operation = ConvertTo-Json -InputObject $hook.tool_input -Depth 64 -Compress
      $bytes = [Text.Encoding]::UTF8.GetBytes([string]$hook.tool_name + [char]0 + $operation)
      $fields.operation = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    }
  } else { exit 0 }
  $body = $fields | ConvertTo-Json -Compress
  $direct = if ($PSVersionTable.PSVersion.Major -ge 6) { @{ NoProxy = $true } } else { [Net.WebRequest]::DefaultWebProxy = $null; @{} }
  $direct.MaximumRedirection = 0
  try {
    Invoke-RestMethod -Uri $env:ORBIT_SESSION_URL -Method Post -Headers @{ Authorization = "Bearer $env:ORBIT_SESSION_AUTH" } -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 10 @direct | Out-Null
  } catch {
    $orbitProfile = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__ORBIT_PROFILE__'))
    $current = [IO.File]::ReadAllText([IO.Path]::Combine($orbitProfile, 'terminal-discovery.json')) | ConvertFrom-Json
    if ($current.url -notmatch '^http://127\.0\.0\.1:\d+$') { throw 'invalid terminal discovery' }
    if ($fields.source -eq 'PermissionRequest' -and "$($current.url)/v1/terminal/session" -eq $env:ORBIT_SESSION_URL) { throw }
    Invoke-RestMethod -Uri "$($current.url)/v1/terminal/session" -Method Post -Headers @{ Authorization = "Bearer $env:ORBIT_SESSION_AUTH" } -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 10 @direct | Out-Null
  }
} catch { exit 1 }
exit 0
`;

// PowerShell reads each of these as a single quote, and a pair of them inside a single-quoted string as the second one.
export const isWindowsQuote = (mark) => mark?.length === 1 && "'\u2018\u2019\u201a\u201b".includes(mark);

export const engineStatusLine = (line) => /^(?:◆ |\u25b0)/.test(line);

export const quoteWindows = (value) => `'${value.replace(/./gsu, (mark) => isWindowsQuote(mark) ? mark + mark : mark)}'`;

/** Claude's startup and resume hook; Codex builds its own in codexSessionArgs. */
export function workerSessionHook(dir, mode = "web") {
  return `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(dir, "orbit-session.ps1").replace(/\\/g, "/")}" ${mode}`;
}

function claudeSettings(args) {
  const index = args.findLastIndex((arg) => arg === "--settings" || arg.startsWith("--settings="));
  if (index < 0) return { index, inline: false, value: {} };
  const inline = args[index].startsWith("--settings=");
  try {
    const value = JSON.parse(inline ? args[index].slice(11) : args[index + 1]);
    return value && typeof value === "object" && !Array.isArray(value) ? { index, inline, value } : null;
  } catch { return null; }
}

const claudeSessionHook = (dir) => ({ matcher: "startup|resume", hooks: [{ type: "command", command: workerSessionHook(dir), timeout: 15 }] });

export const claudePromptHook = dir => ({ type: "command", command: workerSessionHook(dir, "prompt"), timeout: 15 });

function claudeHooks(dir, hooks = {}) {
  return {
    ...hooks,
    SessionStart: [...(hooks.SessionStart ?? []), claudeSessionHook(dir)],
    Notification: [...(hooks.Notification ?? []), { matcher: "permission_prompt", hooks: [claudePromptHook(dir)] }],
  };
}

export const claudeSessionSettings = (dir) => `${JSON.stringify({ hooks: claudeHooks(dir) }, null, 2)}\n`;

export function claudeSessionArgs(args, dir) {
  const existing = claudeSettings(args);
  if (!existing) return args;
  const { index, inline, value } = existing;
  // Windows PowerShell 5.1 strips the double quotes from an inline JSON argument, so the hook alone goes by file.
  if (index < 0) return [...args, "--settings", path.join(dir, "claude-session.json")];
  const settings = JSON.stringify({ ...value, hooks: claudeHooks(dir, value.hooks) });
  args[inline ? index : index + 1] = inline ? `--settings=${settings}` : settings;
  return args;
}

export function codexSessionArgs(dir, platform) {
  // Windows PowerShell 5.1 strips embedded double quotes from native arguments, so these values use only single quotes.
  const command = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${quoteWindows(path.join(dir, "orbit-session.ps1").replace(/\\/g, "/"))}`;
  // Trust only this declaration in the invocation layer, never all discovered hooks.
  const source = platform === "win32" ? "C:\\<session-flags>\\config.toml" : "/<session-flags>/config.toml";
  const args = [], states = [];
  for (const [event, event_name, matcher] of [
    ["SessionStart", "session_start", "startup|resume"],
    ["PermissionRequest", "permission_request", ".*"],
    ["PreModelRequest", "pre_model_request", null],
    ["Stop", "stop", null],
    ["Interrupt", "interrupt", null],
  ]) {
    const background = event === "PreModelRequest" || event === "Interrupt";
    const timeout = event === "Interrupt" ? 3 : 15;
    const identity = { event_name, hooks: [{ async: background, command, timeout, type: "command" }], matcher: matcher ?? undefined };
    const hash = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    args.push("-c", `hooks.${event}=[{${matcher ? `matcher='${matcher}',` : ""}hooks=[{type='command',command='''${command}''',timeout=${timeout},async=${background}}]}]`);
    states.push(`'${source}:${event_name}:0:0'={enabled=true,trusted_hash='sha256:${hash}'}`);
  }
  // The provider hook inherits the launch credential. Tool shells must never inherit it.
  return [...args, "-c", `hooks.state={${states.join(",")}}`, "-c", "shell_environment_policy.set.ORBIT_SESSION_AUTH=''"];
}

export function createWorkerSession(worker, pane, cwd, bridgeUrl) {
  const launch = worker?.session;
  if (!launch || !["claude", "codex"].includes(launch.engine)) return null;
  if (launch.engine === "claude" && !worker.workerSettings && !claudeSettings(worker.args)) return null;
  const auth = randomBytes(24).toString("hex");
  const run = { pane, launchGeneration: launch.launchGeneration, engine: launch.engine, nativeId: launch.nativeId,
    cwd, accountId: worker.account.id, accountGeneration: worker.account.generation, model: launch.model, effort: launch.effort, lifecycle: "running", authHash: createHash("sha256").update(`Bearer ${auth}`).digest("hex") };
  if (launch.template) run.template = launch.template;
  if (launch.recoveredFrom) run.recoveredFrom = launch.recoveredFrom;
  if (worker.kind === "unrouted") run.unrouted = true;
  return {
    auth,
    env: { ORBIT_SESSION_URL: bridgeUrl ? `${bridgeUrl}/v1/terminal/session` : "", ORBIT_SESSION_AUTH: auth, ORBIT_SESSION_GENERATION: launch.launchGeneration },
    run,
  };
}

export function captureWorkerSession(sessions, runs, authorization, input) {
  const session = sessions.get(input?.pane);
  if (!session) {
    const prior = [...(runs?.restarted().values() ?? [])].flat().find(run => run.id === input?.pane);
    return workerSessionAuthorized((prior?.session ?? prior?.helperSession)?.authHash, authorization) && runs.capture(input, authorization);
  }
  const capture = session?.workerSession;
  if (!capture || session.retired || session.workerFinished || session.exitCode !== null || !runs) return false;
  const received = Buffer.from(typeof authorization === "string" ? authorization : "");
  const expected = Buffer.from(`Bearer ${capture.auth}`);
  // A pane kept through a restart still holds the credential it was launched with; only its hash was saved.
  if (capture.auth === null ? !workerSessionAuthorized(capture.run.authHash, authorization) : received.length !== expected.length || !timingSafeEqual(received, expected)) return false;
  if (input.source === "permission_prompt") {
    const run = capture.run;
    if (run.engine !== "claude" || !run.nativeId || !matchesSession(run, input)
      || !Number.isSafeInteger(input.started) || input.started < session.spawnedAt) return false;
    workerModelEvent(session, input);
    return true;
  }
  if (!runs.capture(input, authorization)) return false;
  // A resumed launch learns its native ID only when the ledger accepts the session.
  capture.run.nativeId = input.session_id;
  capture.confirmed = input.source;
  workerActivity(session, input);
  return true;
}

export function workerSessionAuthorized(hash, authorization) {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- The hash comes from the ledger and authorization comes from HTTP.
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) || typeof authorization !== "string") return false;
  return timingSafeEqual(Buffer.from(hash, "hex"), createHash("sha256").update(authorization).digest());
}

export function resumeSessionReason(run) {
  const session = run?.session;
  if (run?.state !== "running" || !["claude", "codex"].includes(session?.engine)) return "unsupported engine";
  if (session.lifecycle !== "running") return "run ended";
  if (run.recovery) return "resume interrupted";
  if (!session.nativeId || !UUID.test(session.nativeId)) return "no id";
  if (!["startup", "resume"].includes(session.source)) return "no confirmed id";
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Recovery metadata comes from disk.
  if (typeof session.template?.executable !== "string" || session.template.executable.toLowerCase() !== session.engine || !Array.isArray(session.template.args)
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Ledger argv comes from disk.
    || !session.template.args.every((arg) => typeof arg === "string")) return "no launch template";
  return null;
}

function matchesSession(session, input) {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hook identity and working directory arrive over HTTP.
  return input.launchGeneration === session.launchGeneration && typeof input.session_id === "string" && UUID.test(input.session_id)
    && (!session.nativeId || session.nativeId.toLowerCase() === input.session_id.toLowerCase())
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Only paths can be canonicalized.
    && typeof input.cwd === "string" && canonical(input.cwd) === canonical(session.cwd);
}

export function capturedSession(run, input, permissionEvent = false) {
  const session = run?.session ?? run?.helperSession;
  // A report can arrive while the provider is still running. Only its verified
  // events can settle the outstanding batch, never the report itself.
  if (!session || (run.state !== "running" && !(permissionEvent && run.state === "reported"))
    || input?.pane !== run.id || !matchesSession(session, input)
    || !["startup", "resume"].includes(input.source)
    || (input.transcript_path !== null && (typeof input.transcript_path !== "string" || input.transcript_path.length > 4096 || !path.isAbsolute(input.transcript_path)))) return null;
  return { ...session, nativeId: input.session_id, transcriptPath: input.transcript_path, source: input.source };
}
