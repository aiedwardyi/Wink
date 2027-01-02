import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { mailboxPostSchema, mailboxRecipient, mailboxScope, mailboxGrant as serverGrant } from "../server/mailbox.ts";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { createTerminalHost } from "./terminal-host.mjs";
import { installOrbitMsg, mailboxGrant, orbitBinFiles, postPaneNote, terminalPaneEnv } from "./terminal-mailbox.mjs";

function fixture(mailbox, resolveCwd = async () => os.tmpdir()) {
  const spawned = [];
  const owner = { id: 1, isDestroyed: () => false, send: () => {} };
  const host = createTerminalHost({
    authorize: () => {},
    resolveCwd,
    mailbox,
    platform: "linux",
    env: { SHELL: "/bin/sh", PATH: "/usr/bin", ORBIT_PANE: "inherited", OMB_COMMS_TOKEN: "leak" },
    loadPty: () => ({ spawn: (_shell, _args, options) => {
      spawned.push(options.env);
      return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
    } }),
  });
  return { host, spawned, event: { sender: owner }, input: { botId: "bot-1", cols: 80, rows: 24 } };
}

describe("terminal pane env", () => {
  it("tags every pane and scopes the grant to it", async () => {
    const f = fixture(async () => ({ url: "http://127.0.0.1:8799", token: "secret", binDir: "/orbit/bin" }));
    const session = await f.host.open(f.event, f.input);
    const env = f.spawned[0];
    expect(env).toMatchObject({ ORBIT_PANE: session.id, ORBIT_BOT: "bot-1", ORBIT_TEACHER: "bot-1", ORBIT_URL: "http://127.0.0.1:8799" });
    expect(env.ORBIT_MSG_AUTH).toBe(serverGrant("secret", session.id, "bot-1", "bot-1"));
    expect(env.ORBIT_MSG_AUTH).not.toContain("secret");
    expect(env.ORBIT_MSG_TOKEN).toBeUndefined();
    expect(env.OMB_COMMS_TOKEN).toBeUndefined();
    expect(env.PATH).toBe(`/orbit/bin${path.delimiter}/usr/bin`);
  });

  it("still opens the pane when the mailbox is unavailable", async () => {
    const f = fixture(async () => { throw new Error("no server"); });
    const session = await f.host.open(f.event, f.input);
    expect(f.spawned[0]).toMatchObject({ ORBIT_PANE: session.id, ORBIT_BOT: "bot-1", ORBIT_TEACHER: "bot-1" });
    expect(f.spawned[0].ORBIT_URL).toBeUndefined();
    expect(f.spawned[0].ORBIT_MSG_AUTH).toBeUndefined();
  });

  it("prepends to a Windows-cased Path key", () => {
    const env = terminalPaneEnv({ Path: "system" }, { pane: "p", bot: "b", mailbox: { url: "u", token: "t", binDir: "orbit-bin" } });
    expect(env.Path).toBe(`orbit-bin${path.delimiter}system`);
    expect(env.PATH).toBeUndefined();
  });

  it("binds ORBIT_TEACHER and the grant to the resolved chief", async () => {
    const f = fixture(async () => ({ url: "http://127.0.0.1:8799", token: "secret", binDir: "/orbit/bin" }),
      async () => ({ cwd: os.tmpdir(), source: "workspace", teacherId: "chief-1" }));
    const session = await f.host.open(f.event, f.input);
    const env = f.spawned[0];
    expect(env.ORBIT_TEACHER).toBe("chief-1");
    expect(env.ORBIT_MSG_AUTH).toBe(serverGrant("secret", session.id, "bot-1", "chief-1"));
  });

  it("falls back to the bot when the resolved teacher is invalid", async () => {
    const f = fixture(async () => ({ url: "http://127.0.0.1:8799", token: "secret", binDir: "/orbit/bin" }),
      async () => ({ cwd: os.tmpdir(), source: "workspace", teacherId: "chief:1" }));
    const session = await f.host.open(f.event, f.input);
    const env = f.spawned[0];
    expect(env.ORBIT_TEACHER).toBe("bot-1");
    expect(env.ORBIT_MSG_AUTH).toBe(serverGrant("secret", session.id, "bot-1", "bot-1"));
  });
});

describe("mailbox routing", () => {
  const roster = [
    { id: "chief", section: "Team", chiefOfStaff: true, threadId: "chief-thread" },
    { id: "worker", section: "Team", threadId: "worker-thread" },
  ];

  it("delivers a pane's notes to the bot that launched it, not its section chief", () => {
    expect(mailboxRecipient(roster, { bot: "worker", teacher: "worker" })?.threadId).toBe("worker-thread");
    expect(mailboxRecipient(roster, { bot: "worker", teacher: "chief" })?.threadId).toBe("worker-thread");
    expect(mailboxRecipient(roster, { bot: "chief", teacher: "chief" })?.threadId).toBe("chief-thread");
    expect(mailboxRecipient(roster, { bot: "ghost", teacher: "chief" })).toBeUndefined();
  });

  it("still rejects a grant whose teacher does not match the headers", () => {
    const headers = { authorization: `Bearer ${serverGrant("secret", "pane-1", "worker", "chief")}`, "x-orbit-pane": "pane-1", "x-orbit-bot": "worker", "x-orbit-teacher": "worker" };
    expect(mailboxScope(headers, "secret")).toEqual({ ok: false, error: "unauthorized" });
  });
});

describe("pane notes from Wink", () => {
  const mail = { url: "http://127.0.0.1:8799", token: "secret" };
  const scope = { pane: "pane-1", bot: "worker-1", teacher: "chief-1" };

  it("posts as the pane with a grant the server accepts", async () => {
    const calls = [];
    await postPaneNote(mail, scope, "STALLED: x", async (url, init) => { calls.push({ url, init }); return new Response("{}"); });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:8799/api/mailbox");
    expect(mailboxScope(calls[0].init.headers, "secret")).toEqual({ ok: true, ...scope });
    expect(mailboxPostSchema.parse(JSON.parse(calls[0].init.body))).toEqual({ text: "STALLED: x", kind: "stall" });
    await postPaneNote(mail, scope, "LIMIT: x", async (url, init) => { calls.push({ url, init }); return new Response("{}"); });
    expect(JSON.parse(calls[1].init.body)).toEqual({ text: "LIMIT: x" });
    await expect(postPaneNote(mail, scope, "x", async () => new Response("{}", { status: 401 }))).rejects.toThrow(/401/);
  });

  it("a stalled worker pane posts its note through the mailbox", async () => {
    const posts = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => { posts.push({ scope: mailboxScope(req.headers, "secret"), body: JSON.parse(body) }); res.end("{}"); });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the stub listens on TCP, never a socket path.
    if (!address || typeof address === "string") throw new Error("no test port");
    const owner = { id: 1, isDestroyed: () => false, send: () => {} };
    const host = createTerminalHost({
      authorize: () => {},
      resolveCwd: async () => ({ cwd: os.tmpdir(), source: "workspace", teacherId: "chief-1" }),
      owner: () => owner,
      mailbox: async () => ({ url: `http://127.0.0.1:${address.port}`, token: "secret", binDir: null }),
      platform: "linux",
      env: { SHELL: "/bin/sh" },
      freeMemory: () => 64 * 1024 ** 3,
      loadPty: () => ({
        spawn: () => {
          let emit = () => {};
          // The worker must draw after its command echo before the 2-minute stall clock applies.
          return { onData: (cb) => { emit = cb; }, onExit() {}, write: (data) => setTimeout(() => emit(`${data}\r\nOpenAI Codex\r\n`), 0), resize() {}, kill() {} };
        },
      }),
      stallMs: 50,
      stallCheckMs: 10,
    });
    try {
      const pane = await host.openForBot("worker-1", { label: "W", command: "codex --model gpt-6-luna 'go'" });
      for (let i = 0; i < 100 && !posts.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(posts).toHaveLength(1);
      expect(posts[0].scope).toEqual({ ok: true, pane: pane.sessionId, bot: "worker-1", teacher: "chief-1" });
      expect(posts[0].body.text).toMatch(/^STALLED: /);
      expect(posts[0].body.kind).toBe("stall");
    } finally {
      host.dispose();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// cmd splits argv on "=", so the -c pairs are matched on the raw line.
const FAKE_GIT_CMD = [
  "@echo off",
  'set "ARGS=%*"',
  'if defined ORBIT_FAKE_GIT_LOG >>"%ORBIT_FAKE_GIT_LOG%" echo %ARGS%',
  'if defined ORBIT_FAKE_GIT_LOG for %%v in (ORBIT_PANE ORBIT_BOT ORBIT_TEACHER ORBIT_URL ORBIT_MSG_AUTH ORBIT_MSG_TOKEN ORBIT_WEB_AUTH) do if defined %%v >>"%ORBIT_FAKE_GIT_LOG%" echo leaked %%v',
  'if "%ORBIT_FAKE_GIT%"=="norepo" exit /b 128',
  'if not "%ARGS:--abbrev-ref=%"=="%ARGS%" echo feat/widget& exit /b 0',
  'if not "%ARGS:--short=%"=="%ARGS%" echo abc1234& exit /b 0',
  'if not "%ARGS: status =%"=="%ARGS%" if "%ORBIT_FAKE_GIT%"=="dirty" echo M dirty.txt',
  "exit /b 0",
  "",
].join("\r\n");

function runOrbitMsg(env, bin, args, input = "") {
  return new Promise((resolve) => {
    const child = execFile("powershell", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(bin, "orbit-msg.ps1"), ...args], { env, encoding: "utf8", windowsHide: true },
      (_error, stdout, stderr) => resolve({ status: child.exitCode, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function withMailboxStub(handler) {
  const posts = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => { posts.push(JSON.parse(body)); res.end("{}"); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the stub listens on TCP, never a socket path.
  if (!address || typeof address === "string") throw new Error("no test port");
  try {
    await handler(`http://127.0.0.1:${address.port}`, posts);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function reportFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "orbit-report-"));
  const fakebin = path.join(dir, "fakebin");
  mkdirSync(fakebin);
  writeFileSync(path.join(fakebin, "git.cmd"), FAKE_GIT_CMD);
  const bin = await installOrbitMsg(path.join(dir, "orbit-bin"), "win32");
  return { dir, fakebin, bin };
}

function reportEnv(url, fakebin, mode) {
  const env = terminalPaneEnv({ SystemRoot: process.env.SystemRoot, PATH: `${fakebin}${path.delimiter}${process.env.PATH}`, PATHEXT: process.env.PATHEXT, COMSPEC: process.env.COMSPEC, PSModulePath: process.env.PSModulePath }, {
    pane: "pane-1", bot: "worker-1", teacher: "chief-1", mailbox: { url, token: "test-token", binDir: null },
  });
  if (mode) env.ORBIT_FAKE_GIT = mode;
  return env;
}

describe.runIf(process.platform === "win32")("orbit-msg --report", () => {
  it("posts the header plus arg text with mocked git state", async () => {
    const f = await reportFixture();
    try {
      await withMailboxStub(async (url, posts) => {
        const run = await runOrbitMsg(reportEnv(url, f.fakebin, "dirty"), f.bin, ["--report", "DONE", "WIDGET", "shipped", "it"]);
        expect(run.status).toBe(0);
        expect(run.stderr).toBe("");
        expect(posts).toHaveLength(1);
        expect(posts[0].text).toBe("DONE WIDGET branch=feat/widget sha=abc1234 dirty=yes\nshipped it");
      });
    } finally {
      await removeTempDir(f.dir);
    }
  }, 30_000);

  it("reports a clean tree and reads the body from stdin", async () => {
    const f = await reportFixture();
    try {
      await withMailboxStub(async (url, posts) => {
        const run = await runOrbitMsg(reportEnv(url, f.fakebin), f.bin, ["--report", "FAIL", "WIDGET"], "piped body");
        expect(run.status).toBe(0);
        expect(posts).toHaveLength(1);
        expect(posts[0].text).toBe("FAIL WIDGET branch=feat/widget sha=abc1234 dirty=no\npiped body");
      });
    } finally {
      await removeTempDir(f.dir);
    }
  }, 30_000);

  it("falls back to none/unknown outside a repo without failing", async () => {
    const f = await reportFixture();
    try {
      await withMailboxStub(async (url, posts) => {
        const run = await runOrbitMsg(reportEnv(url, f.fakebin, "norepo"), f.bin, ["--report", "BLOCKED", "WIDGET"]);
        expect(run.status).toBe(0);
        expect(posts).toHaveLength(1);
        expect(posts[0].text).toBe("BLOCKED WIDGET branch=none sha=none dirty=unknown");
      });
    } finally {
      await removeTempDir(f.dir);
    }
  }, 30_000);

  it("hides the pane grant from git and disables its hooks and fsmonitor", async () => {
    const f = await reportFixture();
    try {
      await withMailboxStub(async (url, posts) => {
        const env = { ...reportEnv(url, f.fakebin, "dirty"), ORBIT_FAKE_GIT_LOG: path.join(f.dir, "git.log") };
        const run = await runOrbitMsg(env, f.bin, ["--report", "DONE", "WIDGET"]);
        expect(run.status).toBe(0);
        expect(posts[0].text).toBe("DONE WIDGET branch=feat/widget sha=abc1234 dirty=yes");
        const calls = readFileSync(env.ORBIT_FAKE_GIT_LOG, "utf8").trim().split(/\r?\n/);
        expect(calls).toHaveLength(3);
        for (const call of calls) expect(call).toMatch(/^-c core\.fsmonitor=false -c core\.hooksPath=NUL (rev-parse|status) /);
      });
    } finally {
      await removeTempDir(f.dir);
    }
  }, 30_000);

  it("reads a report body from --file", async () => {
    const f = await reportFixture();
    try {
      const text = "a | b & c < d > e ^ f \" g % h ! i'j\nline2";
      const file = path.join(f.dir, "body.txt");
      writeFileSync(file, text, "utf8");
      await withMailboxStub(async (url, posts) => {
        const env = reportEnv(url, f.fakebin);
        const viaFile = await runOrbitMsg(env, f.bin, ["--report", "DONE", "WIDGET", "--file", file]);
        expect(viaFile.status).toBe(0);
        expect(posts[0].text).toBe(`DONE WIDGET branch=feat/widget sha=abc1234 dirty=no\n${text}`);
      });
    } finally {
      await removeTempDir(f.dir);
    }
  }, 30_000);

  it("puts the --plain sentence on the line under the header, codes after it", async () => {
    const f = await reportFixture();
    try {
      await withMailboxStub(async (url, posts) => {
        const env = reportEnv(url, f.fakebin);
        const run = await runOrbitMsg(env, f.bin, ["--report", "DONE", "WIDGET", "--plain", "Review passed.  1 thing to fix.", "pr 12 | tsc y"]);
        expect(run).toMatchObject({ status: 0, stderr: "" });
        const piped = await runOrbitMsg(env, f.bin, ["--report", "FAIL", "WIDGET", "--plain", "The build broke."], "piped body");
        expect(piped.status).toBe(0);
        const missing = await runOrbitMsg(env, f.bin, ["--report", "DONE", "WIDGET", "--plain"]);
        expect(missing).toMatchObject({ status: 1, stderr: expect.stringContaining("--plain needs one sentence") });
        expect(posts.map((post) => post.text)).toEqual([
          "DONE WIDGET branch=feat/widget sha=abc1234 dirty=no\nPlain: Review passed. 1 thing to fix.\npr 12 | tsc y",
          "FAIL WIDGET branch=feat/widget sha=abc1234 dirty=no\nPlain: The build broke.\npiped body",
        ]);
      });
    } finally {
      await removeTempDir(f.dir);
    }
  }, 30_000);

  it("rejects a bad status or missing nick", async () => {
    const f = await reportFixture();
    try {
      await withMailboxStub(async (url, posts) => {
        const env = reportEnv(url, f.fakebin);
        const badStatus = await runOrbitMsg(env, f.bin, ["--report", "MAYBE", "WIDGET"]);
        expect(badStatus.status).toBe(1);
        expect(badStatus.stderr).toContain("usage: orbit-msg --report");
        expect(await runOrbitMsg(env, f.bin, ["--report", "DONE"])).toMatchObject({ status: 1 });
        expect(posts).toHaveLength(0);
      });
    } finally {
      await removeTempDir(f.dir);
    }
  }, 30_000);

  it("prints usage for --help without posting", async () => {
    const f = await reportFixture();
    try {
      await withMailboxStub(async (url, posts) => {
        const env = reportEnv(url, f.fakebin);
        for (const flag of ["--help", "-h", "/?"]) {
          const run = await runOrbitMsg(env, f.bin, [flag]);
          expect(run.status).toBe(0);
          expect(run.stdout).toContain("usage: orbit-msg");
        }
        expect(posts).toHaveLength(0);
      });
    } finally {
      await removeTempDir(f.dir);
    }
  }, 30_000);
});

describe("installOrbitMsg", () => {
  it("removes its temp file when the rename fails", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbit-install-"));
    try {
      mkdirSync(path.join(dir, "orbit-msg.ps1", "blocker"), { recursive: true });
      await expect(installOrbitMsg(dir, "win32")).rejects.toThrow();
      expect(readdirSync(dir)).toEqual(["orbit-msg.ps1"]);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("writes the ps1 plus cmd and sh wrappers and the compact hook", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbit-install-"));
    try {
      const bin = await installOrbitMsg(path.join(dir, "orbit-bin"), "win32");
      expect(readdirSync(bin).sort()).toEqual(["claude-session.json", "claude-worker.json", "orbit-clean", "orbit-clean.cmd", "orbit-clean.ps1", "orbit-compact.ps1", "orbit-msg", "orbit-msg.cmd", "orbit-msg.ps1", "orbit-session.ps1", "orbit-status.ps1", "orbit-web", "orbit-web.cmd", "orbit-web.ps1"]);
      const compact = readFileSync(path.join(bin, "orbit-compact.ps1"), "utf8");
      expect(compact).toMatch(/\r\n/);
      expect(compact).not.toMatch(/[^\r]\n/);
      const cmd = readFileSync(path.join(bin, "orbit-msg.cmd"), "utf8");
      expect(cmd).toContain("orbit-msg.ps1");
      expect(cmd).toMatch(/\r\n/);
      expect(cmd).not.toMatch(/[^\r]\n/);
      const sh = readFileSync(path.join(bin, "orbit-msg"), "utf8");
      expect(sh).toMatch(/^#!\/bin\/bash\n/);
      expect(sh).toContain("orbit-msg.ps1");
      expect(sh).not.toContain("\r");
      expect(readFileSync(path.join(bin, "orbit-clean.cmd"), "utf8")).toContain('"%~dp0orbit-clean.ps1"');
      expect(readFileSync(path.join(bin, "orbit-clean"), "utf8")).toContain('"$@"');
      expect(readFileSync(path.join(bin, "orbit-clean"), "utf8")).not.toContain("\r");
    } finally {
      await removeTempDir(dir);
    }
  });

  it("keeps the text of every released .cmd file", () => {
    const now = orbitBinFiles("C:/orbit/bin").filter(([name]) => name.endsWith(".cmd")).map(([name, text]) => [name, createHash("sha256").update(text).digest("hex")]);
    expect(Object.fromEntries(now), "cmd.exe reads a .cmd from the disk piece by piece while it runs, and an update writes it anew under a report that waits, so a changed one sends the report twice. Leave the released file as it is and put new text into a file with a new name, listed here.").toEqual({
      "orbit-msg.cmd": "b088e48650a8aa77a29c6d8a0ed799abcdac2ec1bc7b5f3198406aee06a5d6fa",
      "orbit-clean.cmd": "eec506b9e9da583174b74237cba97072436080e38bed5001841c4b390cb9a0ee",
      "orbit-web.cmd": "957d3ad467eee1a075affffba2ef6c91867c27d7aab27dee8b64da803d87130b",
    });
  });

  it("skips bypass confirmation in fresh Claude worker settings", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbit-install-"));
    try {
      const bin = await installOrbitMsg(path.join(dir, "orbit-bin"), "win32");
      const settings = JSON.parse(readFileSync(path.join(bin, "claude-worker.json"), "utf8"));
      expect(settings.skipDangerousModePermissionPrompt).toBe(true);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("writes Claude worker settings that post a plain WAITING note on permission prompts", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbit-install-"));
    try {
      const bin = await installOrbitMsg(path.join(dir, "orbit-bin"), "win32");
      const settings = JSON.parse(readFileSync(path.join(bin, "claude-worker.json"), "utf8"));
      expect(settings.hooks.Notification).toEqual([{ matcher: "permission_prompt", hooks: [
        { type: "command", command: expect.any(String), timeout: 90 },
        { type: "command", command: expect.stringMatching(/orbit-session\.ps1" prompt$/), timeout: 15 },
      ] }]);
      const { command } = settings.hooks.Notification[0].hooks[0];
      expect(command).toContain(`-File "${path.join(bin, "orbit-msg.ps1").replace(/\\/g, "/")}" "WAITING: `);
      expect(command).toMatch(/ "WAITING: [^"$`!%\\]+"$/);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("compacts Claude workers at a 300k window and hands back the card after", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbit-install-"));
    try {
      const bin = await installOrbitMsg(path.join(dir, "orbit-bin"), "win32");
      const script = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(bin, "orbit-compact.ps1").replace(/\\/g, "/")}"`;
      expect(JSON.parse(readFileSync(path.join(bin, "claude-worker.json"), "utf8"))).toEqual({
        autoCompactWindow: 300000,
        skipDangerousModePermissionPrompt: true,
        permissions: { allow: ["Bash(orbit-clean:*)", "PowerShell(orbit-clean *)"] },
        statusLine: { type: "command", command: expect.stringContaining("orbit-status.ps1") },
        hooks: {
          Notification: [expect.any(Object)],
          SessionStart: [{ matcher: "compact", hooks: [
            { type: "command", command: `${script} card`, timeout: 30 },
            { type: "command", command: `${script} progress`, timeout: 30 },
          ] }, { matcher: "startup|resume", hooks: [{ type: "command", command: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(bin, "orbit-session.ps1").replace(/\\/g, "/")}" web`, timeout: 15 }] }],
        },
      });
    } finally {
      await removeTempDir(dir);
    }
  });
});

describe.runIf(process.platform === "win32")("orbit-clean", () => {
  async function cleanFixture() {
    const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "orbit-clean-")));
    const bin = await installOrbitMsg(path.join(dir, "bin"), "win32");
    const run = (args, temp = dir) => new Promise((resolve) => {
      const child = execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(bin, "orbit-clean.ps1"), ...args],
        { env: { ...process.env, TEMP: temp }, encoding: "utf8", windowsHide: true },
        (_error, stdout, stderr) => resolve({ status: child.exitCode, stdout, stderr }));
      child.stdin.end();
    });
    return { dir, bin, run };
  }

  it("deletes only the named scratch directory and reports its size", async () => {
    const f = await cleanFixture();
    try {
      const target = path.join(f.dir, "wink-CLEAN-1");
      mkdirSync(path.join(target, "nested"), { recursive: true });
      writeFileSync(path.join(target, "nested", "data"), "hello");
      const sibling = path.join(f.dir, "wink-KEEP");
      mkdirSync(sibling);
      writeFileSync(path.join(sibling, "data"), "keep");
      const result = await f.run(["CLEAN-1"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout, result.stderr).toContain(`removed ${target} (5 bytes)`);
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(path.join(sibling, "data"), "utf8")).toBe("keep");
      const missing = await f.run(["CLEAN-1"]);
      expect(missing, missing.stderr).toMatchObject({ status: 0, stdout: expect.stringContaining("nothing to clean") });
    } finally { await removeTempDir(f.dir); }
  }, 30_000);

  it("accepts TEMP in 8.3 form and reports the long path", async () => {
    const f = await cleanFixture();
    try {
      const temp = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEMP).ShortPath"],
        { env: { ...process.env, TEMP: f.dir }, encoding: "utf8", windowsHide: true }).trim();
      const target = path.join(f.dir, "wink-SHORT");
      mkdirSync(target);
      writeFileSync(path.join(target, "data"), "hello");
      const result = await f.run(["SHORT"], temp);
      expect(result, result.stderr).toMatchObject({ status: 0, stdout: expect.stringContaining(`removed ${target} (5 bytes)`) });
      expect(existsSync(target)).toBe(false);
      const missing = await f.run(["SHORT"], temp);
      expect(missing, missing.stderr).toMatchObject({ status: 0, stdout: expect.stringContaining("nothing to clean") });
    } finally { await removeTempDir(f.dir); }
  }, 30_000);

  it("rejects invalid nicknames without touching disk", async () => {
    const f = await cleanFixture();
    try {
      mkdirSync(path.join(f.dir, "wink-SAFE"));
      const before = readdirSync(f.dir);
      for (const args of [[], [""], [".."], ["*"], ["/"], ["\\"], ["lowercase"], ["../SAFE"], ["A.B"], ["-BAD"], ["A".repeat(65)], ["SAFE", "EXTRA"]]) {
        const result = await f.run(args);
        expect(result, `${JSON.stringify(args)}: ${result.stderr}`).toMatchObject({ status: 1, stderr: expect.stringContaining("usage: orbit-clean") });
        expect(readdirSync(f.dir)).toEqual(before);
      }
    } finally { await removeTempDir(f.dir); }
  }, 30_000);

  it("unlinks nested junctions without deleting their sibling target", async () => {
    const f = await cleanFixture();
    try {
      const target = path.join(f.dir, "wink-LINKS");
      const outside = path.join(f.dir, "outside");
      mkdirSync(path.join(target, "nested"), { recursive: true });
      mkdirSync(outside);
      writeFileSync(path.join(outside, "keep.txt"), "survives");
      symlinkSync(outside, path.join(target, "nested", "junction"), "junction");
      symlinkSync(target, path.join(target, "loop"), "junction");
      const result = await f.run(["LINKS"]);
      expect(result, result.stderr).toMatchObject({ status: 0, stdout: expect.stringContaining("(0 bytes)") });
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("survives");
    } finally { await removeTempDir(f.dir); }
  }, 30_000);

  it("refuses a scratch root that is itself a junction", async () => {
    const f = await cleanFixture();
    try {
      const outside = path.join(f.dir, "outside");
      mkdirSync(outside);
      writeFileSync(path.join(outside, "keep.txt"), "survives");
      symlinkSync(outside, path.join(f.dir, "wink-ROOT"), "junction");
      const result = await f.run(["ROOT"]);
      expect(result, result.stderr).toMatchObject({ status: 1, stderr: expect.stringContaining("scratch must be a directory, not a reparse point") });
      expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("survives");
    } finally { await removeTempDir(f.dir); }
  }, 30_000);
});

describe("mailbox grant", () => {
  it("refuses ids that could forge another triple", () => {
    expect(() => mailboxGrant("t", "a:b", "c", "d")).toThrow(/grant/);
  });
});
