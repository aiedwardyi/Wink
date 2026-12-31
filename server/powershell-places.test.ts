import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NAMES_IT = /\b(?:powershell|pwsh)(?:\.exe)?(?=["'`]|\s+-)|\b(?:powershell|pwsh)\.exe\b/i;
const WORSE = {
  encoded: /-EncodedCommand|\s-enc\b|FromBase64String/i,
  compiles: /Add-Type/i,
  web: /\b(?:irm|iwr|iex)\b|Invoke-(?:WebRequest|RestMethod|Expression)|\.Download(?:String|File)\(|Net\.WebClient/,
  unruled: /ExecutionPolicy\W+(?:Bypass|Unrestricted)|PSExecutionPolicyPreference/i,
};
type Sign = keyof typeof WORSE;
// SAFETY: the keys of the object above.
const SIGNS = Object.keys(WORSE) as Sign[];

const RULE = `Virus scanners in Korea end a PowerShell that Wink starts, and the worse ones first: encoded, compiling, fetching from the web, or with the script rule off.
Do it in Node instead: fetch with a checksum and the maker's own program (server/windows-installs.ts), or reg.exe, tasklist.exe, taskkill.exe, tar.exe.`;

/** Every line that starts PowerShell or is worse than a plain start: a part of the line, what is worse about it, and why it stands. */
const PLACES = new Map(Object.entries<[part: string, worse: Sign[], why: string][]>({
  "server/auto-approve.ts": [
    ["const COMMAND_TOOLS", [], "only the name of a bot's tool"],
    ["const LAUNCHERS", [], "only the name, to read a bot's command"],
    ['program === "pwsh"', [], "only the name, to read a bot's command"],
  ],
  "server/device-sync.ts": [['"powershell.exe",', [], "asks once whether this PC has a battery"]],
  "server/drivers/acp/grok.ts": [["https://x.ai/cli/install.ps1", ["web"], "Grok's maker publishes no checksum for grok.exe"]],
  "server/drivers/acp/muse.ts": [["https://dev.meta.ai/install.ps1", ["web", "unruled"], "Muse's own program is a PowerShell script"]],
  "server/drivers/antigravity.ts": [["https://antigravity.google/cli/install.ps1", ["web"], "only when the maker's list reads unlike before, or the net does not answer"]],
  "server/drivers/claude.ts": [
    ["https://claude.ai/install.ps1", ["web"], "only when the maker's list reads unlike before, or the net does not answer"],
    ["const WRITE_TOOLS", [], "only the name of Claude's tool"],
    ['has(["Bash", "PowerShell"])', [], "only the name of Claude's tool"],
    ['call?.name === "PowerShell"', [], "only the name of Claude's tool"],
  ],
  "server/drivers/codex.ts": [["https://chatgpt.com/codex/install.ps1", ["web"], "only when the maker's list reads unlike before, or the net does not answer"]],
  "server/drivers/msp/muse.ts": [["PSExecutionPolicyPreference", ["unruled"], "Muse's own program is a PowerShell script"]],
  "server/drivers/terminal-proxy.ts": [["ORBIT_MSG_PS1", ["unruled"], "Codex in a pane tells Wink that it is done"]],
  "server/install-watch.ts": [["TREE_COMMAND", [], "Grok, Muse and a maker's script: which programs an install started"]],
  "server/procs.ts": [
    ["FromBase64String", ["encoded"], "looks whether a command of the person's own exists, without running it"],
    ['"-EncodedCommand"', ["encoded"], "looks whether a command of the person's own exists, without running it"],
  ],
  "server/provider-updates.ts": [
    ["Invoke-RestMethod $latest", ["web"], "Git's script, only when the release list reads unlike before, or the net does not answer"],
    ["$file.browser_download_url", ["web"], "Git's script, only when the release list reads unlike before, or the net does not answer"],
    ["const ended = spawn(", [], "waits for an update that Muse runs by itself"],
    ['lines.join("\\n")', ["unruled"], "puts Grok and Muse on the PATH"],
    ["windowsInstall(", ["unruled"], "Grok, Muse, and the maker's script where only that knows the way"],
  ],
  "server/uploads.ts": [["execFileSync(", [], "moves an upload without replacing a file of the same name"]],
  "electron/helper-runner.mjs": [
    ["/api/mailbox", ["web"], "a helper in a pane reports to Wink on this PC"],
    ["managedWorkerCommand(", ["encoded"], "starts a helper in a pane"],
    ['return "powershell.exe', ["encoded"], "starts a helper in a pane"],
  ],
  "electron/mailbox-send.mjs": [
    ["__ORBIT_PROFILE__", ["encoded"], "a folder name in any language inside orbit-msg"],
    ["$uris[$i]", ["web"], "orbit-msg sends to Wink on this PC"],
  ],
  "electron/pane-reap.mjs": [
    ["WINDOWS_SCAN", ["compiles"], "finds what a closed pane left running"],
    ["const shell =", [], "finds what a closed pane left running"],
    ["runFile(shell", ["encoded"], "finds what a closed pane left running"],
  ],
  "electron/terminal-host.mjs": [
    ["Add-Type -LiteralPath", ["compiles"], "loads Wink's own library, so a pane gives way to the person's work"],
    ['"-NoExit", "-EncodedCommand"', ["encoded"], "the shell the person sees in a pane"],
    ["const shell = path.join(env.SystemRoot", [], "lists the programs of a pane"],
    ["const shell = path.join(process.env.SystemRoot", [], "ends one program of a pane"],
    ["env.ProgramFiles", [], "the shell the person sees in a pane"],
  ],
  "electron/terminal-launch.mjs": [
    ['hasOnPath("pwsh"', [], "the window the person opens"],
    ['? "pwsh"', [], "the window the person opens"],
    [': "powershell.exe"', [], "the window the person opens"],
    ["Buffer.from(script,", ["encoded", "unruled"], "the window to sign in"],
    ["${installEnv}", ["encoded", "unruled"], "the install window, the last way out"],
    ["${signInEnv(driverKind, platform)}${signIn}", ["encoded", "unruled"], "the sign-in in the install window"],
    ["$window = Start-Process", ["unruled"], "the install window, the last way out"],
    ['run("powershell.exe"', ["unruled"], "the install window, the last way out"],
    ["const opened = await launch(", ["unruled"], "the install window, the last way out"],
  ],
  "electron/terminal-mailbox.mjs": [
    ["SCRIPTS_BLOCKED_PS1]", [], "asks whether this PC lets scripts run"],
    ["mailbox.scriptsBlocked", ["unruled"], "lets orbit-msg run in a pane"],
    ["__ORBIT_PROFILE__", ["encoded"], "a folder name in any language inside orbit-msg"],
    ["!ORBIT_MSG_PS1!", ["unruled"], "orbit-msg from cmd"],
    ["pwsh.exe >", [], "orbit-msg from bash"],
    ["ps=", [], "orbit-msg from bash"],
    ['exec "$ps"', ["unruled"], "orbit-msg from bash"],
    ["orbit-clean.ps1", ["unruled"], "orbit-clean from cmd and bash"],
    ["orbit-msg.ps1", ["unruled"], "Claude's hook in a pane"],
    ["orbit-compact.ps1", ["unruled"], "Claude's hook in a pane"],
    ["orbit-status.ps1", ["unruled"], "Claude's status line in a pane"],
  ],
  "electron/terminal-remote.mjs": [
    ["SCRIPTS_BLOCKED_PS1", ["unruled"], "a pane on another PC of the person"],
    ["http://localhost:", ["web"], "a pane on another PC of the person"],
    ["WriteAllBytes", ["encoded"], "a pane on another PC of the person"],
    ["$claims =", ["encoded"], "reads who is signed in on another PC of the person"],
    ["return `ssh -t", ["encoded"], "a pane on another PC of the person"],
    ["Invoke-Expression", ["encoded", "web"], "looks at another PC of the person"],
    ["notify=[", ["unruled"], "Codex on another PC tells Wink that it is done"],
  ],
  "electron/user-path.mjs": [["Broadcast =", ["compiles"], "puts Grok and Muse on the PATH, and every AI in the install window"]],
  "electron/vendor/electron-updater.cjs": [["PSModulePath", [], "the updater checks the signature of Wink's own setup"]],
  "electron/worker-hook-peer.mjs": [
    ["const powershell =", [], "checks who calls the hook of a pane"],
    ["const hook =", ["unruled"], "only the text the check compares with"],
    ["$shell.Name", [], "only a name in the check"],
    ["$wrapper.Name", [], "only a name in the check"],
    ["$pane.Name", [], "only a name in the check"],
    ["await run(powershell", ["encoded"], "checks who calls the hook of a pane"],
  ],
  "electron/worker-host-runtime.mjs": [
    ["const shell =", [], "starts the host of the panes without Wink's open handles"],
    ["spawn(shell", ["encoded", "unruled"], "starts the host of the panes without Wink's open handles"],
  ],
  "electron/worker-selector.mjs": [["const WRAPPER", ["web"], "only the name, to read a command"]],
  "electron/worker-session.mjs": [
    ["__ORBIT_PROFILE__", ["encoded"], "a folder name in any language inside Claude's hook"],
    ["$env:ORBIT_SESSION_URL", ["web"], "Claude's hook reports to Wink on this PC"],
    ["$($current.url)", ["web"], "Claude's hook reports to Wink on this PC"],
    ["orbit-session.ps1", ["unruled"], "Claude's hook in a pane"],
  ],
  "shared/windows-path.mjs": [
    ["const powershell =", [], "a program whose own launcher is a PowerShell script"],
    ["command: powershell", ["unruled"], "a program whose own launcher is a PowerShell script"],
  ],
}));

const SOURCE = /\.(?:[cm]?[jt]s|tsx|ps1|cmd|bat|vbs)$/, NOT_SHIPPED = /(?:^|\/)(?:node_modules|dist[^/]*|testing)\/|[.-]test\./;
const COMMENT = /^\s*(?:\/\/|\/?\*|#)/;

function problems(file: string, text: string, used = new Set<string>()) {
  return text.split("\n").flatMap((line, at) => {
    const worse = SIGNS.filter((sign) => WORSE[sign].test(line));
    if (COMMENT.test(line) || (!NAMES_IT.test(line) && !worse.length)) return [];
    const place = PLACES.get(file)?.find(([part, signs]) => line.includes(part) && signs.join() === worse.join());
    if (place) used.add(file + " | " + place[0]);
    return place ? [] : [`${file}:${at + 1} ${worse.length ? "PowerShell that is " + worse.join(", ") : "a new start of PowerShell"}: ${line.trim().slice(0, 160)}`];
  });
}

it("starts PowerShell only where it is known, and nowhere in a worse way", () => {
  const used = new Set<string>();
  const found = ["server", "electron", "shared"].flatMap((top) => readdirSync(join(ROOT, top), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && SOURCE.test(entry.name))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .filter((file) => !NOT_SHIPPED.test(file))
    .flatMap((file) => problems(file, readFileSync(join(ROOT, file), "utf8"), used));
  expect(found, RULE).toEqual([]);
  const gone = [...PLACES].flatMap(([file, places]) => places.map(([part]) => file + " | " + part)).filter((place) => !used.has(place));
  expect(gone, "These places are gone, take them off the list").toEqual([]);
});

it.each([
  ["a new start", "server/index.ts", 'execFile("powershell.exe", ["-Command", "Get-Date"]);'],
  ["a known one that is encoded now", "server/device-sync.ts", '"powershell.exe", ["-EncodedCommand", text]'],
  ["one that compiles", "server/uploads.ts", 'execFileSync("powershell.exe", ["-Command", "Add-Type -TypeDefinition $code"]'],
  ["one that fetches", "server/new.ts", 'const script = "irm https://made.up/install.ps1 | iex";'],
  ["one with the script rule off", "server/install-watch.ts", 'run("powershell.exe", ["-ExecutionPolicy", "Bypass", "-Command", TREE_COMMAND]);'],
])("finds %s", (_what, file, line) => {
  expect(problems(file, line)).toHaveLength(1);
});
