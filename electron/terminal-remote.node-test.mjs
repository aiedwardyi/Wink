import assert from "node:assert/strict";
import test from "node:test";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

import { CODEX_PANE_ENV } from "./codex-pane-env.mjs";
import { SCRIPTS_BLOCKED_PS1 } from "./terminal-mailbox.mjs";
import { createRemoteHosts, remoteArgs, remoteHost, remoteLaunchLine, remoteSlot, remoteSshArgs, sshFailure } from "./terminal-remote.mjs";

const GB = 1024 ** 3;
const HOSTS = {
  work: { ssh: "work", root: "D:/wink-remote", account: "Me@Example.com", enabled: true },
  dad: { ssh: "dad", root: "D:/wink-remote", account: "me@example.com", enabled: false },
};
const WORK = remoteHost("work", HOSTS);

test("a registered Home Codex pane probes its own login and reports the native process exit", async () => {
  const { ssh, calls } = probeSsh({ free: 8 * GB, account: WORK.account });
  const remote = createRemoteHosts({ hosts: () => HOSTS, ssh });
  const request = { name: "work", command: "codex -c 'notify=old' 'Read it''s card'", cwd: "D:/project", run: "a".repeat(36), slot: remoteSlot("work", [], 0) };
  const { script } = (await remote.open(request)).start(PANE);
  assert.match(calls[0].script, /CODEX_HOME/);
  assert.doesNotMatch(calls[0].script, /'auth', 'status'/);
  assert.match(script, /D:\\project/);
  assert.match(script, /D:\/wink-remote\/bin\/orbit-msg.ps1/);
  assert.doesNotMatch(script, /notify=old/);
  assert.ok(script.indexOf("::Start($info)") < script.indexOf("Send-HelperReceipt 'start'"));
  assert.match(script, /WaitForExit[\s\S]*ExitCode[\s\S]*Send-HelperReceipt 'exit'/);
  for (const command of ["codex hi; echo bad", "codex hi\nwhoami", "codex \"$(echo bad)\"", "claude hi | more"]) {
    await assert.rejects(remote.open({ ...request, command }), /single worker|literal arguments/);
  }
  const wrong = createRemoteHosts({ hosts: () => HOSTS, ssh: probeSsh({ free: 8 * GB, account: "wrong" }).ssh });
  await assert.rejects(wrong.open(request), { message: "remote-hosts.json names me@example.com for work, but Main for codex there is wrong, so change one of the two." });
});
const GRANT = `0123abcd.${"A".repeat(43)}`;
const PANE = { ORBIT_PANE: "pane-1", ORBIT_BOT: "bot-1", ORBIT_TEACHER: "bot-1", ORBIT_MSG_AUTH: GRANT };
const scriptIn = (command) => {
  const [, typed, asked] = /-EncodedCommand ([\w+/=]+)"?$|FromBase64String\('([\w+/=]+)'\)/.exec(command);
  return typed ? Buffer.from(typed, "base64").toString("utf16le") : Buffer.from(asked, "base64").toString("utf8");
};

function probeSsh(probe) {
  const calls = [];
  const ssh = async (host, body) => {
    calls.push({ target: host.ssh, host, script: scriptIn(remoteSshArgs(host, body).at(-1)) });
    return JSON.stringify({ program: ["C:\\tools\\cli.exe"], ...probe });
  };
  return { ssh, calls };
}

test("reads only enabled hosts with a safe ssh target and root, and an account only when one is there", () => {
  assert.deepEqual(WORK, { name: "work", ssh: "work", root: "D:\\wink-remote", account: "me@example.com", device: undefined });
  assert.deepEqual(remoteHost("lab", { lab: { root: "E:\\wr\\", account: "me@example.com", enabled: true } }), { name: "lab", ssh: "lab", root: "E:\\wr", account: "me@example.com", device: undefined });
  assert.equal(remoteHost("work", { work: { ...HOSTS.work, account: undefined } }).account, undefined);
  for (const name of ["dad", "home", "__proto__", "constructor"]) assert.throws(() => remoteHost(name, HOSTS), new RegExp(`Unknown terminal host: ${name}`));
  for (const entry of [{ ssh: "-oProxyCommand=calc" }, { ssh: "work host" }, { root: "wink-remote" }, { root: "D:/wink-remote/../x" }, { root: "D:/it's" }, { root: "C:/" }, { account: "" }, { account: "me" }]) {
    assert.throws(() => remoteHost("work", { work: { ...HOSTS.work, ...entry } }), /Invalid terminal host: work/);
  }
});

test("a manual root takes spaces and Korean but no shell syntax or disguised parent folders", () => {
  const host = (root) => remoteHost("work", { work: { ...HOSTS.work, root } });
  assert.equal(host("D:/작업 폴더/내 자료/").root, "D:\\작업 폴더\\내 자료");
  for (const part of [".. ", " .", " ", "a ", "a.", "a'b", 'a"b', "a‘b", "a’b", "a“b", "a”b", "a`b", "a$b", "a%a%",
    "a;b", "a&b", "a|b", "a\rb", "a\nb", "a\tb", "a:b", "a[b]", "a(b)", "a*b", "a?b"]) {
    assert.throws(() => host(`D:/work/${part}/dir`), /Invalid terminal host/, part);
  }
});

test("keeps the bot's claude args and drops its home worker settings", () => {
  assert.equal(remoteArgs("claude --dangerously-skip-permissions 'Read card.md'"), " --dangerously-skip-permissions 'Read card.md'");
  assert.equal(remoteArgs("claude --model opus --settings C:\\Users\\me\\.orbit\\bin\\claude-worker.json \"Read card.md\""), " --model opus \"Read card.md\"");
  assert.equal(remoteArgs("& \"claude.exe\" --settings 'C:/Users/me x/.orbit/bin/claude-worker.json' -p hi"), " -p hi");
  assert.equal(remoteArgs("claude --settings D:/mine.json"), " --settings D:/mine.json");
  assert.equal(remoteArgs("claude 'Review --settings C:/x/claude-worker.json handling'"), " 'Review --settings C:/x/claude-worker.json handling'");
  assert.equal(remoteArgs("claude --settings 'C:/h/claude-worker.json' \"keep --settings C:/y/claude-worker.json here\""), " \"keep --settings C:/y/claude-worker.json here\"");
  assert.equal(remoteArgs("claude"), "");
  for (const command of ["codex 'Read card.md'", "$env:A='1'; claude", "claude 'a'\r\nclaude 'b'", "claudex", "", undefined]) {
    assert.throws(() => remoteArgs(command), /one-line claude command/);
  }
});

test("picks a free tunnel port per host and counts the panes still starting there", () => {
  const at = 1_000_000;
  const panes = [{ host: "work", port: 40000, at: at - 61_000 }, { host: "work", port: 40001, at: at - 1_000 }, { host: "dad", port: 40002, at }];
  assert.deepEqual(remoteSlot("work", panes, at, () => 0), { host: "work", port: 40002, at, starting: 1 });
  assert.deepEqual(remoteSlot("dad", panes, at, () => 0), { host: "dad", port: 40000, at, starting: 1 });
  assert.equal(remoteSlot("work", [], at, (count) => count - 1).port, 48999);
  const busy = Array.from({ length: 65 }, (_, index) => ({ host: "work", port: 40000 + index, at: 0 }));
  assert.equal(remoteSlot("work", busy, at, () => 0).port, 40065);
});

test("a host with every tunnel port in use fails that one open plainly", () => {
  const full = Array.from({ length: 9_000 }, (_, index) => ({ host: "work", port: 40000 + index, at: 0 }));
  assert.throws(() => remoteSlot("work", full, 1_000_000), /^Error: All 9000 tunnel ports on work are in use\./);
  assert.equal(remoteSlot("dad", full, 1_000_000, () => 0).port, 40000);
});

test("the typed line has a ticket, but neither the card nor the grant nor the tools", async () => {
  const { ssh } = probeSsh({ free: 8 * GB, hash: "", account: WORK.account });
  const { line, ticket, start } = await createRemoteHosts({ hosts: () => HOSTS, ssh }).open({ name: "work", command: "claude 'Read card.md'", cwd: "D:/wink-remote/wt/it's", slot: { port: 40123, starting: 0 } });
  assert.equal(line, remoteLaunchLine(WORK, 40123, ticket));
  assert.doesNotMatch(line, /[\r\n]/);
  assert.ok(line.startsWith("ssh -t -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ExitOnForwardFailure=yes -R \"40123:$(([uri]$env:ORBIT_URL).Authority)\" work \"powershell -NoProfile -EncodedCommand "));
  const typed = scriptIn(line);
  assert.ok(typed.includes(`Invoke-RestMethod 'http://localhost:40123/api/mailbox' -Headers @{ Authorization = 'Bearer ${ticket}' }`));
  for (const kept of ["card.md", "ORBIT_MSG_AUTH", "claude-worker.json"]) assert.ok(!typed.includes(kept), kept);
  assert.match(ticket, /^[\w-]{32}$/);
  assert.deepEqual(start({ ...PANE, ORBIT_TEACHER: "it's" }).script.split("\n"), [
    "$env:ORBIT_PANE = 'pane-1'", "$env:ORBIT_BOT = 'bot-1'", "$env:ORBIT_TEACHER = 'it''s'", `$env:ORBIT_MSG_AUTH = '${GRANT}'`,
    "$env:ORBIT_URL = 'http://localhost:40123'",
    ". ([scriptblock]::Create([IO.File]::ReadAllText('D:\\wink-remote\\bin\\orbit-remote.ps1')))",
    "Set-Location -LiteralPath 'D:\\wink-remote\\wt\\it''s'",
    "Start-Worker 'C:\\tools\\cli.exe' '\"Read card.md\" \"--settings\" \"D:/wink-remote/bin/claude-worker.json\" \"--strict-mcp-config\"'",
  ]);
  await assert.rejects(createRemoteHosts({ hosts: () => HOSTS, ssh }).open({ name: "work", command: `claude '${"x".repeat(11_000)}'`, slot: { port: 40123, starting: 0 } }), /Remote launch is too long/);
});

for (const shell of ["pwsh", "powershell"]) {
  test(`${shell} runs the typed line and hands ssh the tunnel and the script whole`, { skip: process.platform !== "win32" }, () => {
    const line = remoteLaunchLine(WORK, 40123, "ticket");
    const script = `function ssh { ConvertTo-Json -Compress @($args) }\n${line}`;
    const env = { ...process.env, ORBIT_URL: "http://127.0.0.1:8799" };
    const out = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", env, windowsHide: true, stdio: "pipe" });
    const args = JSON.parse(out);
    assert.deepEqual(args.slice(0, 12), ["-t", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-o", "ExitOnForwardFailure=yes", "-R", "40123:127.0.0.1:8799", "work"]);
    assert.equal(scriptIn(args[12]), scriptIn(line));
  });
}

test("ssh calls run an encoded script with no prompts", () => {
  const args = remoteSshArgs(WORK, ["Get-Date", "'é'"]);
  assert.deepEqual(args.slice(0, 5), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "work"]);
  assert.match(args[5], /^powershell -NoProfile -NonInteractive -Command "Invoke-Expression \(\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('[\w+/=]+'\)\)\)"$/);
  assert.ok(scriptIn(args[5]).endsWith("\nGet-Date\n'é'"));
});

test("ssh failures read as the last line", () => {
  const warning = "** WARNING: connection is not using a post-quantum key exchange algorithm.\r\n";
  assert.equal(sshFailure("work", { code: 1 }, `${warning}Access to the path 'D:\\wink-remote\\bin' is denied.\r\n`).message, "ssh work failed: Access to the path 'D:\\wink-remote\\bin' is denied.");
  assert.equal(sshFailure("work", { code: 255 }, "Warning: something\r\nssh: connect to host work port 22: Connection timed out\r\n").message, "ssh work failed: ssh: connect to host work port 22: Connection timed out");
  assert.equal(sshFailure("work", { code: 1 }, "").message, "ssh work failed: exit 1");
  assert.equal(sshFailure("work", { killed: true }, warning).message, "ssh work failed: timed out");
  assert.equal(sshFailure("work", { code: 1 }, `${warning}Wink: sync is off in Wink there\r\n`).message, "No pane on work: sync is off in Wink there.");
});

test("open probes the host and has the start bring the tools that PC lacks", async () => {
  const { ssh, calls } = probeSsh({ free: 4 * GB, hash: "", account: "ME@example.com" });
  const { files } = (await createRemoteHosts({ hosts: async () => HOSTS, ssh }).open({ name: "work", command: "claude 'Read card.md'", slot: { port: 40123, starting: 0 } })).start(PANE);
  assert.deepEqual(calls.map((call) => call.target), ["work"]);
  for (const part of ["Remove-Item Env:ANTHROPIC_API_KEY", "'auth', 'status'", "FreePhysicalMemory", "$root = 'D:\\wink-remote'", "bin\\orbit-bin.hash"]) assert.ok(calls[0].script.includes(part), part);
  const text = (name) => Buffer.from(files.find((file) => file.name === name).data, "base64").toString("utf8");
  assert.match(text("claude-worker.json"), /D:\/wink-remote\/bin\/orbit-msg\.ps1/);
  assert.match(text("orbit-msg.ps1"), /ORBIT_MSG_AUTH/);
  assert.deepEqual(text("orbit-remote.ps1").split("\n").slice(0, 11), [
    "Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue",
    "$env:CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = 'false'",
    "$claudeConfig = if ($env:CLAUDE_CONFIG_DIR) { Join-Path $env:CLAUDE_CONFIG_DIR '.claude.json' } else { Join-Path $HOME '.claude.json' }",
    "$claudeCaveats = Get-Content -Raw -LiteralPath $claudeConfig -ErrorAction SilentlyContinue",
    "if (-not $env:CLAUDE_CODE_EXPERIMENTAL_CODE_MODE -and $claudeCaveats -match '\"codeModeCaveatsAcceptedV1\"\\s*:\\s*true' -and $claudeCaveats -match '\"codeModeAutoModeCaveatAcceptedV1\"\\s*:\\s*true') { $env:CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = '1' }",
    "$env:PATH = 'D:\\wink-remote\\bin;' + $env:PATH",
    `if (-not $env:PSExecutionPolicyPreference -and ${SCRIPTS_BLOCKED_PS1}) { $env:PSExecutionPolicyPreference = 'RemoteSigned' }`,
    "$env:ORBIT_SCRATCH = 'D:\\wink-remote\\scratch\\' + $env:ORBIT_PANE",
    "New-Item -ItemType Directory -Force $env:ORBIT_SCRATCH | Out-Null",
    "$env:TEMP = $env:ORBIT_SCRATCH; $env:TMP = $env:ORBIT_SCRATCH",
    "function Start-Worker($program, $arguments) {",
  ]);
  assert.equal(files.at(-1).name, "orbit-bin.hash");

  const again = probeSsh({ free: 4 * GB, hash: text("orbit-bin.hash"), account: "me@example.com" });
  const moved = await createRemoteHosts({ hosts: async () => HOSTS, ssh: again.ssh }).open({ name: "work", command: "claude", cwd: "D:/wink-remote/wt/x", slot: { port: 40124, starting: 0 } });
  assert.deepEqual(moved.start(PANE).files, []);
  assert.match(moved.start(PANE).script, /Set-Location -LiteralPath 'D:\\wink-remote\\wt\\x'/);
});

test("open gives the lookup and the probe 12 s together", async () => {
  let clock = 0;
  const timeouts = [];
  const ssh = async (_host, _body, timeout) => {
    timeouts.push(timeout);
    clock += 5_000;
    return JSON.stringify({ program: ["C:\\tools\\cli.exe"], free: 4 * GB, hash: "", account: "me@example.com" });
  };
  const own = async (_name, timeout) => {
    timeouts.push(timeout);
    clock += 1_000;
    return { den: { enabled: true, root: "D:/wink-remote" } };
  };
  for (const name of ["work", "den"]) await createRemoteHosts({ hosts: async () => HOSTS, own, ssh, now: () => clock }).open({ name, command: "claude", slot: { port: 40123, starting: 0 } });
  assert.deepEqual(timeouts, [12_000, 12_000, 11_000]);
});

test("open refuses another account, a host short of memory, or a bad folder", async () => {
  const wrong = probeSsh({ free: 8 * GB, hash: "", account: "dad@example.com" });
  await assert.rejects(createRemoteHosts({ hosts: async () => HOSTS, ssh: wrong.ssh }).open({ name: "work", command: "claude", slot: { port: 40123, starting: 0 } }), { message: "remote-hosts.json names me@example.com for work, but Main for claude there is dad@example.com, so change one of the two." });

  const low = probeSsh({ free: 2.6 * GB, hash: "", account: "me@example.com" });
  const remote = createRemoteHosts({ hosts: async () => HOSTS, ssh: low.ssh });
  await assert.rejects(remote.open({ name: "work", command: "claude", slot: { port: 40123, starting: 1 } }), { message: "Not enough free memory on work (2.6 GB free, 2.7 GB needed), so close a finished pane there or use another PC." });
  await remote.open({ name: "work", command: "claude", slot: { port: 40123, starting: 0 } });

  const none = probeSsh({ free: 8 * GB, hash: "", account: "me@example.com" });
  const strict = createRemoteHosts({ hosts: async () => HOSTS, ssh: none.ssh });
  await assert.rejects(strict.open({ name: "dad", command: "claude", slot: { port: 40123, starting: 0 } }), /Unknown terminal host: dad/);
  for (const cwd of ["wt\\x", "D:\\a\r\nb", "\\\\server\\share"]) {
    await assert.rejects(strict.open({ name: "work", command: "claude", cwd, slot: { port: 40123, starting: 0 } }), /Invalid terminal folder on work/);
  }
  await assert.rejects(strict.open({ name: "work", command: "codex; echo bad", slot: { port: 40123, starting: 0 } }), /one-line claude command/);
  assert.equal(none.calls.length, 0);
});

// Stands in for Claude and Codex on the host: says who is signed in, or notes how it was started.
const STAND_IN = 'const { readFileSync, writeFileSync } = require("fs"), { join } = require("path"), args = process.argv.slice(2);\n'
  + 'if (args[0] === "auth") console.log(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(process.env.USERPROFILE, ".claude"), "who.json"), "utf8"));\n'
  + 'else writeFileSync(join(process.env.USERPROFILE, "ran.json"), JSON.stringify({ file: __filename, args, cwd: process.cwd(), env: process.env }));\n';
const NPM = "AppData/Roaming/npm";
const OWN = { deviceId: "pc-1", folder: "D:\\sync" };
const windows = { skip: process.platform !== "win32" };

/** A PC with its own Wink, both programs only as npm shims off PATH. What goes there runs in a real shell, and its tunnel ends at a real server here. */
async function hostPc(t, kept) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "host's pc ")));
  const starts = new Map();
  const fetched = [];
  const server = createServer((req, res) => {
    if (req.method !== "GET") return res.end("{}");
    const ticket = req.headers.authorization?.slice("Bearer ".length);
    fetched.push(ticket);
    const start = starts.get(ticket)?.(PANE);
    starts.delete(ticket);
    res.writeHead(start?.error ? 403 : start ? 200 : 404, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(start ?? {}));
  }).listen(0, "localhost");
  await once(server, "listening");
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }); });
  const put = (name, text) => {
    const file = join(home, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const install = (folder, engine) => {
    put(`${folder}/${engine}.js`, STAND_IN);
    return put(`${folder}/${engine}.cmd`, `@node "%~dp0\\${engine}.js" %*\r\n`);
  };
  const signIn = (folder) => {
    put(`${folder}/who.json`, '{"email":"main@example.com"}');
    put(`${folder}/auth.json`, JSON.stringify({ tokens: { id_token: `x.${Buffer.from('{"email":"main@example.com"}').toString("base64url")}.x` } }));
  };
  put(".orbit/profile-sync.json", JSON.stringify(OWN));
  put(".orbit/signed-in.json", '{"owner":"me"}');
  if (kept) put(".orbit/accounts.json", JSON.stringify(kept));
  for (const engine of ["claude", "codex"]) install(NPM, engine);
  const { SystemRoot, ProgramFiles, PATHEXT, PSModuleAnalysisCachePath } = process.env;
  const env = { SystemRoot, ProgramFiles, PATHEXT, PSModuleAnalysisCachePath, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), PATH: `${SystemRoot}\\System32;${SystemRoot}\\System32\\WindowsPowerShell\\v1.0;${dirname(process.execPath)}` };
  // Windows' ssh server gives the command to cmd.exe, in quotes when there is no terminal. It takes 8191 characters.
  const shell = async (command) => {
    const running = promisify(execFile)(join(SystemRoot, "System32", "cmd.exe"), ["/c", command], { cwd: home, env, windowsHide: true, windowsVerbatimArguments: true });
    running.child.stdin.end();
    return (await running).stdout;
  };
  const ssh = (host, body) => shell(`"${remoteSshArgs(host, ["function Get-CimInstance { @{ FreePhysicalMemory = 8MB } }", ...body]).at(-1)}"`)
    .catch((error) => { throw sshFailure(host.name, error, error.stderr); });
  const entry = { enabled: true };
  const open = (command, request) => createRemoteHosts({ hosts: () => ({ home: entry }), own: () => ({ home: { ...entry, device: OWN.deviceId } }), owner: () => "me", ssh })
    .open({ name: "home", command, slot: { port: server.address().port, starting: 0 }, ...request });
  const type = async ({ ticket, line, start }) => {
    starts.set(ticket, start);
    await shell(/ home "(.+)"$/.exec(line)[1]);
    return JSON.parse(readFileSync(join(home, "ran.json"), "utf8"));
  };
  return { home, put, install, signIn, ssh, entry, open, type, fetched, start: async (command, request) => type(await open(command, request)), account: (id) => join(home, ".orbit", "accounts", id) };
}

test("a start refused at collection gives one sentence and writes nothing", windows, async (t) => {
  const pc = await hostPc(t);
  pc.signIn(".claude");
  const pane = await pc.open("claude hi");
  await assert.rejects(pc.type({ ...pane, start: undefined }), (error) => error.code === 1 && !error.stderr.includes(NO.person));
  await assert.rejects(pc.type({ ...pane, start: () => ({ error: "Owner changed" }) }), (error) => error.code === 1 && error.stderr.trim() === NO.person + ".");
  assert.equal(existsSync(join(pc.home, ".orbit", "remote")), false);
  assert.equal(existsSync(join(pc.home, "ran.json")), false);
});

test("a host pane runs as the Main that PC's own Wink keeps", windows, async (t) => {
  const pc = await hostPc(t, { defaults: { claude: "acct_c1", codex: "acct_x1" } });
  pc.entry.account = "main@example.com";
  for (const id of ["acct_c1", "acct_x1"]) pc.signIn(`.orbit/accounts/${id}`);
  const claude = await pc.start("claude --model haiku 'Read a & b'");
  assert.equal(claude.env.CLAUDE_CONFIG_DIR, pc.account("acct_c1"));
  assert.deepEqual(claude.args.slice(0, 3), ["--model", "haiku", "Read a & b"]);
  const codex = await pc.start("codex 'Read a & b'", { run: "a".repeat(36) });
  assert.equal(codex.env.CODEX_HOME, pc.account("acct_x1"));
  assert.equal(codex.args[0], "Read a & b");
  for (const { env } of [claude, codex]) assert.deepEqual(Object.fromEntries(Object.keys(PANE).map((key) => [key, env[key]])), PANE);
});

test("a prompt with double quotes or Korean reaches the program in one piece", windows, async (t) => {
  const pc = await hostPc(t);
  for (const folder of [".claude", ".codex"]) pc.signIn(folder);
  for (const prompt of ['Say "a b" and it\'s "c" in D:\\x y\\', '"카드를 읽어 é"']) {
    for (const engine of ["claude", "codex"]) assert.equal((await pc.start(`${engine} '${prompt.replaceAll("'", "''")}'`)).args[0], prompt);
  }
});

test("the default folder counts only when that Wink keeps no Main", windows, async (t) => {
  const pc = await hostPc(t);
  for (const folder of [".claude", ".codex"]) pc.signIn(folder);
  assert.equal((await pc.start("claude hi")).env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal((await pc.start("codex hi")).env.CODEX_HOME, undefined);
  pc.put(".orbit/accounts.json", JSON.stringify({ defaults: { claude: "acct_c1", codex: "acct_x1" } }));
  for (const engine of ["claude", "codex"]) {
    await assert.rejects(pc.open(engine), { message: `${engine} is signed out on home, so sign in to it in Wink there.` });
  }
});

test("a host pane takes the Main that Wink there uses right now and refuses one it would not start", windows, async (t) => {
  const pc = await hostPc(t);
  for (const folder of [".claude", ".codex", ".orbit/accounts/acct_1", ".orbit/accounts/acct_2"]) pc.signIn(folder);
  for (const engine of ["claude", "codex"]) {
    const main = { defaults: { [engine]: "acct_1" } };
    const leaving = (id, destinationId, phase) => ({ drains: { [id]: { destinationId, phase } } });
    for (const [kept, folder] of [
      [{}, undefined], [main, "acct_1"], [leaving(engine, "acct_2", "draining"), "acct_2"],
      [{ ...main, ...leaving("acct_1", "acct_2", "logout") }, "acct_2"], [{ ...main, ...leaving("acct_1", engine, "draining") }, undefined],
    ]) {
      pc.put(".orbit/accounts.json", JSON.stringify(kept));
      assert.equal(/accounts\\(acct_\d)/.exec((await pc.open(`${engine} hi`)).start(PANE).script)?.[1], folder, `${engine} ${JSON.stringify(kept)}`);
    }
    for (const kept of [leaving(engine, "acct_2", "failed"), { ...main, ...leaving("acct_1", "acct_2", "failed") }, { ...main, accounts: [{ id: "acct_1", state: "stopped" }] }]) {
      pc.put(".orbit/accounts.json", JSON.stringify(kept));
      await assert.rejects(pc.open(engine), { message: `Main for ${engine} on home is still moving or not ready, so finish that in Wink there.` }, `${engine} ${JSON.stringify(kept)}`);
    }
  }
});

const NO = {
  id: "another PC answers to this name",
  sync: "sync is off in Wink there",
  unsaid: "Wink there does not say who is signed in, so update it or sign in there",
  person: "Wink there is not signed in as the same person as here",
};

test("every script stops on a PC that is not meant, before it gets a card, a grant or a file", windows, async (t) => {
  const pc = await hostPc(t);
  pc.signIn(".claude");
  const pane = await pc.open("claude hi");
  const host = remoteHost("home", { home: { enabled: true, device: OWN.deviceId } });
  const stops = async (own, who, why) => {
    for (const [name, value] of [["profile-sync", own], ["signed-in", who]]) {
      rmSync(join(pc.home, `.orbit/${name}.json`), { force: true });
      if (value) pc.put(`.orbit/${name}.json`, JSON.stringify(value));
    }
    const no = { message: `No pane on home: ${why}.` };
    await Promise.all([
      assert.rejects(pc.ssh({ ...host, owner: "me" }, []), no),
      assert.rejects(pc.open("claude hi"), no),
      assert.rejects(pc.type(pane), (error) => error.code === 1 && error.stderr.trim() === `Wink: ${why}`),
    ]);
    assert.deepEqual([pc.fetched, readdirSync(join(pc.home, ".orbit")).filter((name) => !name.endsWith(".json")), existsSync(join(pc.home, "ran.json"))], [[], [], false], why);
  };
  await stops(null, { owner: "me" }, NO.id);
  await stops({ ...OWN, deviceId: "pc-2" }, { owner: "me" }, NO.id);
  await stops({ ...OWN, folder: null }, { owner: "me" }, NO.sync);
  await stops(OWN, null, NO.unsaid);
  await stops(OWN, { owner: null }, NO.person);
  await stops(OWN, { owner: "someone else" }, NO.person);
  pc.put(".orbit/signed-in.json", '{"owner":"me"}');
  assert.equal(await pc.ssh({ ...host, owner: "me" }, []), "");
  await assert.rejects(pc.ssh({ ...host, owner: "me" }, ["throw 'the disk is gone'"]), { message: "ssh home failed: the disk is gone" });
  assert.equal((await pc.type(pane)).args[0], "hi");
  const source = readFileSync(new URL("./terminal-remote.mjs", import.meta.url), "utf8");
  assert.equal(source.split("powershell -NoProfile").length, source.split(" hostScript(host,").length + source.split("(hostScript(host,").length - 1, "a script for a host comes from hostScript only");
});

test("a full entry from before works on a PC that does not say who is signed in, but not under somebody else", windows, async (t) => {
  const pc = await hostPc(t);
  pc.signIn(".claude");
  Object.assign(pc.entry, { ssh: "home", root: "D:/wink-remote", account: "main@example.com" });
  rmSync(join(pc.home, ".orbit/signed-in.json"));
  assert.ok((await pc.open("claude hi")).line);
  for (const who of [null, "someone else"]) {
    pc.put(".orbit/signed-in.json", JSON.stringify({ owner: who }));
    await assert.rejects(pc.open("claude hi"), { message: `No pane on home: ${NO.person}.` });
  }
});

test("a shared job takes the same 9 KiB card as a private pane on both engines", windows, async (t) => {
  const pc = await hostPc(t);
  const prefix = '한글 "a b" %TEMP% $HOME ';
  const prompt = prefix + "x".repeat(9 * 1024 - Buffer.byteLength(prefix));
  for (const engine of ["claude", "codex"]) {
    pc.signIn("." + engine);
    for (const run of [undefined, "a".repeat(36)]) {
      assert.equal((await pc.start(`${engine} '${prompt}'`, { run })).args[0], prompt);
    }
  }
});

test("a card as long as in 1.0.356 fits, also on a kept account in a long home folder", async () => {
  const home = "C:\\Users\\Ana López García";
  const codex = `codex --model sample -c model_reasoning_effort=high -c "projects={'D:\\review'={trust_level='trusted'}}" --no-daemon ${CODEX_PANE_ENV.map((value) => `-c "${value}" `).join("")}-c 'notify=old' `;
  const claude = "claude --model opus --effort high --dangerously-skip-permissions ";
  const run = "a".repeat(36);
  for (const [command, length, request] of [[claude, 9_918], [codex, 9_703], [claude, 7_454, { run }], [codex, 8_206, { run }]]) {
    const card = "x".repeat(length);
    const { ssh } = probeSsh({ free: 8 * GB, account: "me@example.com", root: `${home}\\.orbit\\remote`, folder: `${home}\\.orbit\\accounts\\acct_00000000-0000-4000-8000-000000000001`,
      program: [command === codex ? `${home}\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe` : `${home}\\.local\\bin\\claude.exe`] });
    const remote = createRemoteHosts({ hosts: () => null, own: () => ({ home: { enabled: true, device: "pc-1" } }), ssh });
    assert.ok((await remote.open({ name: "home", command: `${command}'${card}'`, slot: { port: 40123, starting: 0 }, ...request })).start(PANE).script.includes(card));
  }
});

test("the desktop opens a PC with a full entry while its own server is silent, and asks it which PC any other name means", async () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n").split("remote: createRemoteHosts(")[1].split("),\n  scratchRoot")[0];
  const asked = [];
  let answer = null;
  const files = { "remote-hosts.json": { ...HOSTS, den: { enabled: true } }, "signed-in.json": { owner: "me" } };
  const options = new Function("deviceData", "fs", "app", "path", `return ${main}`)(
    (...request) => { asked.push(request); return answer; }, { promises: { readFile: async (file) => JSON.stringify(files[basename(file)]) } }, { getPath: () => "C:\\Users\\me" }, { join });
  const { ssh, calls } = probeSsh({ free: 8 * GB, account: WORK.account, root: "C:\\Users\\me\\.orbit\\remote" });
  const open = (name) => createRemoteHosts({ ...options, ssh, now: () => 0 }).open({ name, command: "claude", slot: { port: 40123, starting: 0 } });
  await open("work");
  await assert.rejects(open("dad"), /Unknown terminal host: dad/);
  assert.deepEqual(asked, []);
  await assert.rejects(open("den"), /Unknown terminal host: den/);
  const { message } = sshFailure("den", { code: 1 }, "Wink: Wink there does not say who is signed in, so update it or sign in there\r\n");
  answer = { hosts: { den: { no: message } } };
  await assert.rejects(open("den"), { message: "No pane on den: Wink there does not say who is signed in, so update it or sign in there." });
  answer = { hosts: { den: { enabled: true, device: "pc-1" }, attic: { enabled: true, device: "pc-2" } } };
  for (const name of ["den", "attic"]) await open(name);
  await assert.rejects(open("my shed"), /Unknown terminal host: my shed/);
  assert.deepEqual(asked, ["den", "den", "den", "attic", "my%20shed"].map((name) => [`/api/devices?hosts=1&name=${name}`, undefined, 12_000]));
  assert.deepEqual(calls.map(({ target, host }) => [target, host.device, host.owner]), [["work", undefined, "me"], ["den", "pc-1", "me"], ["attic", "pc-2", "me"]]);
});

test("Codex runs from where that PC's own Wink runs it", windows, async (t) => {
  const pc = await hostPc(t);
  pc.signIn(".codex");
  const updated = pc.install("updated", "codex");
  pc.put(".orbit/updated-clis.json", JSON.stringify({ codex: updated }));
  assert.equal((await pc.start("codex hi")).file, updated.replace(/cmd$/, "js"));
  rmSync(updated);
  assert.equal((await pc.start("codex hi")).file, join(pc.home, NPM, "codex.js"));
  rmSync(join(pc.home, NPM, "codex.cmd"));
  await assert.rejects(pc.open("codex hi"), { message: "codex is not installed on home." });
});

test("a helper on a host that blocks scripts gets a rule for its own window only", windows, async (t) => {
  const pc = await hostPc(t);
  pc.signIn(".claude");
  const pane = await pc.open("claude hi");
  for (const [rule, expected] of [["Undefined", "RemoteSigned"], ["Restricted", "RemoteSigned"], ["AllSigned", undefined], ["Bypass", undefined]]) {
    const start = (env) => { const { files, script } = pane.start(env); return { files, script: `function Get-ExecutionPolicy { [pscustomobject]@{ Scope = 'LocalMachine'; ExecutionPolicy = '${rule}' } }\n${script}` }; };
    assert.equal((await pc.type({ ...pane, start })).env.PSExecutionPolicyPreference, expected, rule);
  }
});

test("a host without a folder of its own works in Wink's folder there", windows, async (t) => {
  const pc = await hostPc(t);
  for (const folder of [".claude", ".codex"]) pc.signIn(folder);
  const root = join(pc.home, ".orbit", "remote");
  const { cwd, env } = await pc.start("claude hi");
  assert.equal(cwd, root);
  assert.ok(env[Object.keys(env).find((name) => /^path$/i.test(name))].startsWith(`${root}\\bin;`));
  assert.equal(env.TEMP, join(root, "scratch", "pane-1"));
  assert.match((await pc.start("codex hi")).args.join(" "), new RegExp(`'''${root.replaceAll("\\", "/")}/bin/orbit-msg\\.ps1'''`));
});
