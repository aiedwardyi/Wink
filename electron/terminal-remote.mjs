import { execFile } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { homedir } from "node:os";
import { orbitBinFiles, SCRIPTS_BLOCKED_PS1 } from "./terminal-mailbox.mjs";
import { quoteWindows } from "./terminal-worker.mjs";
import { helperArgv, helperScript, startLiterals, startScript } from "./helper-runner.mjs";
import { CLAUDE_PANE_ENV, CODE_MODE_CAVEATS } from "../shared/claude-launch-env.mjs";
import { windowsKnownDirs } from "../shared/windows-path.mjs";

const GB = 1024 ** 3;
const RESERVE = 1.5 * GB;
const PANE_MEMORY = 0.6 * GB;
// A new claude's memory reaches the probe only after it has loaded.
export const STARTING_MS = 60_000;
// Looking up the host and the probe share this, so even with a 15 s shell start an open beats the proxy's 30 s spawn deadline.
const OPEN_MS = 12_000;
const FIRST_PORT = 40_000;
const PORT_COUNT = 9_000;
// A shared job's receipt script runs outside the worker's Windows command line.
const ARG_LIMIT = 11_000;
const ENV_KEYS = ["ORBIT_PANE", "ORBIT_BOT", "ORBIT_TEACHER", "ORBIT_MSG_AUTH"];
const SSH_LAUNCH = "-o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ExitOnForwardFailure=yes";
const BIN_HASH = "orbit-bin.hash";
const BIN_START = "orbit-remote.ps1";
const SSH_RE = /^\w[\w.@-]{0,63}$/;
const OTHER_OWNER = "Wink there is not signed in as the same person as here";
const ROOT_RE = /^[A-Za-z]:(?:[\\/][\w\p{Script=Hangul} .-]+)+$/u;
const CLAUDE_RE = /^\s*&?\s*["']?(?:[^\s"';&|]*[\\/])?claude(?:\.(?:exe|cmd|ps1))?["']?(?=\s|$)/i;
// Quoted text matches first and is kept, so only a top-level flag is dropped.
const WORKER_SETTINGS_RE = /("[^"]*"|'[^']*')|\s--settings\s+(?:"[^"]*claude-worker\.json"|'[^']*claude-worker\.json'|[^\s"']*claude-worker\.json)(?=\s|$)/gi;
// Where a Wink looks for its programs after PATH, spelled so the host fills in its own folders.
const KNOWN_DIRS = windowsKnownDirs({ SystemRoot: "$env:SystemRoot", APPDATA: "$env:APPDATA", LOCALAPPDATA: "$env:LOCALAPPDATA", ProgramFiles: "$env:ProgramFiles" })
  .map((dir) => dir.replace(homedir(), () => "$HOME")).join(";");

/** The only way to send a script to a host: on any PC but the one meant, or with somebody else signed in to Wink there, it ends before `body`. */
function hostScript({ device, owner }, body) {
  const stop = (when, why) => `if (${when}) { [Console]::Error.WriteLine('Wink: ${why}'); exit 1 }`;
  return [
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
    "trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }",
    "$wink = Join-Path $HOME '.orbit'",
    "function Read-Kept($name) { $file = Join-Path $wink $name; if (Test-Path -LiteralPath $file) { Get-Content -Raw -Encoding UTF8 -LiteralPath $file | ConvertFrom-Json } }",
    "$own = try { Read-Kept 'profile-sync.json' } catch {}",
    "$who = try { Read-Kept 'signed-in.json' } catch {}",
    ...(device ? [
      stop(`$own.deviceId -cne ${quoteWindows(device)}`, "another PC answers to this name"),
      stop("!$own.folder", "sync is off in Wink there"),
      stop("!$who", "Wink there does not say who is signed in, so update it or sign in there"),
    ] : []),
    ...(device || owner ? [stop(`$who -and $who.owner -cne ${quoteWindows(owner ?? "")}`, OTHER_OWNER)] : []),
    ...body,
  ].join("\n");
}

const gb = (bytes) => (bytes / GB).toFixed(1);

/** Panes opened too recently for a free-memory reading to show them. */
export const startingPanes = (panes, at) => panes.filter((pane) => at - pane.at < STARTING_MS);

/** A remote-hosts.json entry that says all by itself which PC it means, the way they all once had to. */
export const fullEntry = (entry) => Boolean(entry.root && entry.account && !entry.device);

/** A terminal_spawn host by name; only `enabled: true` ones run panes. Without a root the probe names Wink's folder there. */
export function remoteHost(name, hosts) {
  const entry = hosts && Object.hasOwn(hosts, name) ? hosts[name] : null;
  if (entry?.enabled !== true) throw new Error(entry?.no ?? `Unknown terminal host: ${name}; pc_load shows which PCs take panes.`);
  const ssh = String(entry.ssh ?? name);
  const root = entry.root === undefined ? undefined : String(entry.root).replace(/[\\/]+$/, "").replace(/\//g, "\\");
  const account = entry.account === undefined ? undefined : String(entry.account).toLowerCase();
  if (!SSH_RE.test(ssh) || (root !== undefined && (!ROOT_RE.test(root) || root.split("\\").some((part) => /[. ]$/.test(part)))) || (account !== undefined && !/^[^@\s]+@[^@\s]+$/.test(account))) {
    throw new Error(`Invalid terminal host: ${name}`);
  }
  return { name, ssh, root, account, device: entry.device ? String(entry.device) : undefined };
}

/** The bot's claude args minus its home worker settings; claude is the only remote engine so far. */
export function remoteArgs(command) {
  const match = CLAUDE_RE.exec(command ?? "");
  if (!match || /[\r\n]/.test(command)) throw new Error("Remote terminals run a one-line claude command");
  return command.slice(match[0].length).replace(WORKER_SETTINGS_RE, (_, quoted) => quoted ?? "");
}

/** Picks a free tunnel port on the host and counts its panes still starting; `panes` are its live and opening ones. */
export function remoteSlot(host, panes, at, random = randomInt) {
  const there = panes.filter((pane) => pane.host === host);
  const used = new Set(there.map((pane) => pane.port));
  const free = Array.from({ length: PORT_COUNT }, (_, index) => FIRST_PORT + index).filter((port) => !used.has(port));
  if (free.length === 0) throw new Error(`All ${PORT_COUNT} tunnel ports on ${host} are in use. Close a finished pane with terminal_close or open it on another PC with host.`);
  return { host, port: free[random(free.length)], at, starting: startingPanes(there, at).length };
}

/** What every start there has in common. It goes over with the reporting tools, so the start keeps its room for the card. */
const remoteStart = (root) => [
  "Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue",
  "$env:CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = 'false'",
  // Read-only: the remote's own Claude must have saved the caveats, or Code Mode would ask in a pane nobody watches.
  "$claudeConfig = if ($env:CLAUDE_CONFIG_DIR) { Join-Path $env:CLAUDE_CONFIG_DIR '.claude.json' } else { Join-Path $HOME '.claude.json' }",
  "$claudeCaveats = Get-Content -Raw -LiteralPath $claudeConfig -ErrorAction SilentlyContinue",
  ...Object.entries(CLAUDE_PANE_ENV).map(([name, value]) => `if (-not $env:${name} -and ${CODE_MODE_CAVEATS.map((caveat) => `$claudeCaveats -match '"${caveat}"\\s*:\\s*true'`).join(" -and ")}) { $env:${name} = ${quoteWindows(value)} }`),
  `$env:PATH = ${quoteWindows(`${root}\\bin;`)} + $env:PATH`,
  `if (-not $env:PSExecutionPolicyPreference -and ${SCRIPTS_BLOCKED_PS1}) { $env:PSExecutionPolicyPreference = 'RemoteSigned' }`,
  `$env:ORBIT_SCRATCH = ${quoteWindows(`${root}\\scratch\\`)} + $env:ORBIT_PANE`,
  "New-Item -ItemType Directory -Force $env:ORBIT_SCRATCH | Out-Null",
  "$env:TEMP = $env:ORBIT_SCRATCH; $env:TMP = $env:ORBIT_SCRATCH",
  `function Start-Worker($program, $arguments) {\n${startScript("$program", "$arguments")}\n$child.WaitForExit()\nexit $child.ExitCode\n}`,
].join("\n");

/** The typed line. The tools that PC lacks, the grant and the card are not in it: the pane fetches them with its ticket, once it runs on the right PC. */
export function remoteLaunchLine(host, port, ticket) {
  const script = hostScript(host, [
    `try { $start = Invoke-RestMethod 'http://localhost:${port}/api/mailbox' -Headers @{ Authorization = 'Bearer ${ticket}' } -UseBasicParsing }`,
    `catch { if ($_.Exception.Response.StatusCode -eq 403) { throw '${OTHER_OWNER}.' }; throw }`,
    `$bin = ${quoteWindows(`${host.root}\\bin`)}`,
    "New-Item -ItemType Directory -Force $bin | Out-Null",
    "foreach ($file in $start.files) { [IO.File]::WriteAllBytes((Join-Path $bin $file.name), [Convert]::FromBase64String($file.data)) }",
    "& ([scriptblock]::Create($start.script))",
  ]);
  return `ssh -t ${SSH_LAUNCH} -R "${port}:$(([uri]$env:ORBIT_URL).Authority)" ${host.ssh} "powershell -NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}"`;
}

function launchScript({ host, port, cwd, accountEnv = {}, launch }) {
  const script = [
    // localhost skips orbit-msg's 127.0.0.1 fallback ports, which belong to the host's own Wink.
    `$env:ORBIT_URL = 'http://localhost:${port}'`,
    ...Object.entries(accountEnv).map(([name, value]) => `$env:${name} = ${quoteWindows(value)}`),
    // Read as text: Windows runs no script files until someone allows it.
    `. ([scriptblock]::Create([IO.File]::ReadAllText(${quoteWindows(`${host.root}\\bin\\${BIN_START}`)})))`,
    `Set-Location -LiteralPath ${quoteWindows(cwd)}`,
    launch,
  ].join("\n");
  return script;
}

// Windows' ssh server gives a command to cmd.exe, which takes 8191 characters. As UTF-16 the probe is longer.
export const remoteSshArgs = (host, body) => ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host.ssh,
  `powershell -NoProfile -NonInteractive -Command "Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(hostScript(host, body)).toString("base64")}')))"`];

/** What the guard there said, for the bot to read; nothing when no guard answered. */
export function hostRefusal(target, text) {
  const no = /^Wink: (.+?)\r?$/m.exec(text)?.[1];
  return no && `No pane on ${target}: ${no}.`;
}

/** What went wrong stands last; ssh writes its warnings ahead of it. */
export function sshFailure(target, error, stderr) {
  const text = String(stderr);
  const no = hostRefusal(target, text);
  if (no) return new Error(no);
  const reason = error.killed ? "timed out" : text.trim().split(/\r?\n/).pop();
  return new Error(`ssh ${target} failed: ${reason || `exit ${error.code}`}`);
}

/** Runs PowerShell lines on the host over ssh. */
function runSsh(host, body, timeout) {
  return new Promise((resolve, reject) => {
    execFile("ssh", remoteSshArgs(host, body), { windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(sshFailure(host.name, error, stderr));
      else resolve(stdout);
    }).stdin.end();
  });
}

function remoteCwd(cwd, host) {
  if (cwd === undefined) return host.root;
  if (!/^[A-Za-z]:[\\/]/.test(cwd) || /\p{Cc}/u.test(cwd)) throw new Error(`Invalid terminal folder on ${host.name}`);
  return cwd.replace(/\//g, "\\");
}

/** What accountLaunch in server/account-policy.ts gives a pane on an account Wink keeps. */
export function keptAccountLaunch(engine, folder) {
  if (engine === "claude") return { env: { CLAUDE_CONFIG_DIR: folder, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }, args: ["--setting-sources", "user,project,local"] };
  const state = `${folder}\\state`;
  return { env: { CODEX_HOME: folder, CODEX_SQLITE_HOME: state }, args: ["-c", `sqlite_home='''${state}'''`, "-c", "forced_login_method='chatgpt'", "-c", "model_provider='openai'"] };
}

/** Asks what the host's own Wink would use for this engine: the folder of its Main, the sign-in there and the program. */
const probeScript = (host, engine) => [
  "Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue",
  `$root = ${host.root ? quoteWindows(host.root) : "Join-Path $wink 'remote'"}`,
  `$hash = try { [IO.File]::ReadAllText((Join-Path $root 'bin\\${BIN_HASH}')).Trim() } catch { '' }`,
  "$kept = Read-Kept 'accounts.json'",
  `$main = $kept.defaults.${engine}; if (!$main) { $main = '${engine}' }`,
  "$drain = $kept.drains.$main; if ($drain -and $drain.phase -ne 'failed') { $main = $drain.destinationId }",
  // Wink there starts nothing on an account that is leaving or not ready.
  "$held = $kept.drains.$main -or ($kept.accounts | Where-Object { $_.id -eq $main -and $_.state -ne 'ready' })",
  "$folder = if ($main -like 'acct_*') { Join-Path $wink \"accounts\\$main\" }",
  `if ($folder) { $env:${engine === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"} = $folder }`,
  `$env:PATH += ";${KNOWN_DIRS}"`,
  `$found = (Read-Kept 'updated-clis.json').${engine}`,
  `if (!$found -or !(Test-Path -LiteralPath $found)) { $found = (Get-Command ${engine} -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source }`,
  // npm leaves only a batch shim. Its target runs without a batch file reading the arguments.
  "$program = @(if ($found -like '*.exe') { $found } elseif ($found) {",
  "  $dir = Split-Path -Parent $found",
  String.raw`  foreach ($match in [regex]::Matches([IO.File]::ReadAllText($found), '(?i)"%~?dp0%?[\\/]?([^"\r\n]+\.(?:[cm]?js|exe))"')) {`,
  "    $file = Join-Path $dir $match.Groups[1].Value",
  "    if (!(Test-Path -LiteralPath $file -PathType Leaf) -or (Split-Path -Leaf $file) -eq 'node.exe') { continue }",
  "    if ($file -notlike '*.exe') {",
  "      $node = Join-Path $dir 'node.exe'",
  "      if (Test-Path -LiteralPath $node -PathType Leaf) { $node } else { (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source }",
  "    }",
  "    $file",
  "    break",
  "  }",
  "})",
  ...(engine === "codex" ? [
    "$homeDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }",
    "$account = try {",
    "  $auth = Get-Content -Raw -LiteralPath (Join-Path $homeDir 'auth.json') | ConvertFrom-Json",
    "  $part = $auth.tokens.id_token.Split('.')[1].Replace('-','+').Replace('_','/')",
    "  $claims = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($part.PadRight([Math]::Ceiling($part.Length / 4) * 4, '='))) | ConvertFrom-Json",
    "  if (!$env:OPENAI_API_KEY -and !$env:CODEX_API_KEY -and ($null -eq $auth.auth_mode -or $auth.auth_mode -eq 'chatgpt')) { $claims.email }",
    "} catch { '' }",
  ] : ["$account = try { (& $program[0] (@($program | Select-Object -Skip 1) + 'auth', 'status') | Out-String | ConvertFrom-Json).email } catch { '' }"]),
  "$answer = @{ free = [int64](Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory * 1024; hash = $hash; held = [bool]$held; account = [string]$account; folder = [string]$folder; root = $root; program = $program } | ConvertTo-Json -Compress",
  // ssh carries the answer in the host's own code page, so a folder like José's travels escaped.
  "[regex]::Replace($answer, '[^\\x00-\\x7f]', { '\\u{0:x4}' -f [int][char]$args[0].Value })",
];

/** `own` looks a name up in the person's own list of PCs, `owner` is the mark of the person signed in here. */
export function createRemoteHosts({ hosts, own = async () => null, owner = async () => null, ssh = runSsh, now = Date.now }) {
  return {
    owner,
    /** Probes the host, refuses a signed-out or another account or too little memory, and returns the line to type with the start its pane fetches by `ticket`. */
    async open({ name, command, cwd, slot, run, openedBy }) {
      const codex = /^\s*codex(?:\.exe)?(?:\s|$)/i.test(command);
      const engine = codex ? "codex" : "claude";
      const argv = helperArgv(codex ? command : engine + remoteArgs(command)).slice(1);
      if (argv.join(" ").length >= ARG_LIMIT) throw new Error("Remote launch is too long; keep the prompt under 10 KB");
      const deadline = now() + OPEN_MS;
      const left = () => Math.max(1, deadline - now());
      const person = openedBy === undefined ? await owner() : openedBy;
      const entries = await hosts();
      const entry = entries?.[name];
      // Any other entry leaves it to that list which PC it means.
      const settled = entry && (entry.enabled !== true || fullEntry(entry));
      const host = { ...remoteHost(name, settled ? entries : await own(name, left())), owner: person };
      const dir = remoteCwd(cwd, host);
      const probe = JSON.parse(await ssh(host, probeScript(host, engine), left()));
      if (!probe.program?.length) throw new Error(`${engine} is not installed on ${name}.`);
      if (probe.held) throw new Error(`Main for ${engine} on ${name} is still moving or not ready, so finish that in Wink there.`);
      if (!probe.account) throw new Error(`${engine} is signed out on ${name}, so sign in to it in Wink there.`);
      if (host.account && probe.account.toLowerCase() !== host.account) throw new Error(`remote-hosts.json names ${host.account} for ${name}, but Main for ${engine} there is ${probe.account}, so change one of the two.`);
      const needed = RESERVE + PANE_MEMORY * (1 + slot.starting);
      if (!(probe.free >= needed)) throw new Error(`Not enough free memory on ${name} (${gb(probe.free)} GB free, ${gb(needed)} GB needed), so close a finished pane there or use another PC.`);
      host.root ??= probe.root;
      const bin = host.root.replace(/\\/g, "/") + "/bin";
      if (codex) {
        for (let i = 0; i < argv.length; i++) {
          if (argv[i] === "-c" && /^notify\s*=/.test(argv[i + 1])) argv.splice(i--, 2);
        }
        argv.push("-c", `notify=['powershell.exe','-NoProfile','-ExecutionPolicy','Bypass','-File','''${bin}/orbit-msg.ps1''','--notify','last-assistant-message']`);
      } else argv.push("--settings", bin + "/claude-worker.json", "--strict-mcp-config");
      const files = [...orbitBinFiles(`${host.root}\\bin`), [BIN_START, remoteStart(host.root)]].map(([file, content]) => ({ name: file, data: Buffer.from(content).toString("base64") }));
      const hash = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16);
      // The hash goes last, so an interrupted copy is redone on the next open.
      const missing = probe.hash === hash ? [] : [...files, { name: BIN_HASH, data: Buffer.from(hash).toString("base64") }];
      const kept = probe.folder ? keptAccountLaunch(engine, probe.folder) : { args: [] };
      const line = [...probe.program, ...argv, ...kept.args];
      const script = launchScript({ host, port: slot.port, cwd: dir ?? host.root, accountEnv: kept.env, launch: run ? helperScript(run, line) : `Start-Worker ${startLiterals(line).join(" ")}` });
      const ticket = randomBytes(24).toString("base64url");
      return {
        ticket,
        line: remoteLaunchLine(host, slot.port, ticket),
        sameOwner: async () => !person || await owner() === person,
        start: (env) => ({ files: missing, script: [...ENV_KEYS.map((key) => `$env:${key} = ${quoteWindows(env[key] ?? "")}`), script].join("\n") }),
      };
    },
  };
}
