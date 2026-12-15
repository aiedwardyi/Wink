import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { paneWebGrant as serverGrant } from "../server/mailbox.ts";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { WEB_READ_KINDS } from "../shared/web-read.ts";
import { installOrbitMsg, ORBIT_WEB_HELP, ORBIT_WEB_HINT, terminalPaneEnv } from "./terminal-mailbox.mjs";

const SECRET = "c".repeat(64);
const SCOPE = { pane: "pane-1", bot: "bot-1", teacher: "chief-1" };
// cmd reads & as a command break, % as a variable and ! under delayed expansion.
const ODD_URL = "https://news.example/story?a=1&b=%20x!y&c=100%";
const PAGE = "status: ok\n\nThe tide turns. 조수 ✓\n";
const WIDE_URL = "https://ko.example/위키/대한민국?q=값&n=café";
const JOB = "e".repeat(64);

function run(file, args, env, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { env, encoding: "buffer", windowsHide: true, timeout: 30_000, ...options },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") }));
  });
}

const gitBash = () => path.resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).trim(), "..", "..", "..", "bin", "bash.exe");

describe.runIf(process.platform === "win32")("orbit-web", () => {
  let dir, bin, server, url;
  const hits = [];
  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "orbit-web-"));
    bin = await installOrbitMsg(path.join(dir, "orbit-bin"), "win32");
    server = createServer((req, res) => {
      hits.push({ url: new URL(req.url, "http://127.0.0.1"), headers: req.headers });
      const ok = [serverGrant(SECRET, SCOPE.pane, SCOPE.bot, SCOPE.teacher), JOB].some((grant) => req.headers.authorization === `Bearer ${grant}`);
      res.writeHead(ok ? 200 : 401, { "content-type": "text/plain; charset=utf-8" });
      res.end(ok ? PAGE : "orbit-web: unauthorized\n");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await removeTempDir(dir);
  });

  const env = (token = SECRET) => terminalPaneEnv({ SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, COMSPEC: process.env.COMSPEC, PSModulePath: process.env.PSModulePath },
    { ...SCOPE, mailbox: { url, token, binDir: bin } });
  // The three ways an engine reaches it: cmd, PowerShell (which picks the .ps1) and Git Bash (the sh shim).
  const launchers = {
    cmd: (args, e) => run(process.env.COMSPEC, ["/d", "/s", "/c", `""${path.join(bin, "orbit-web.cmd")}" ${args.map((a) => `"${a}"`).join(" ")}"`], e, { windowsVerbatimArguments: true }),
    powershell: (args, e) => run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ["orbit-web", ...args.map((a) => `'${a}'`)].join(" ")], e),
    sh: (args, e) => run(gitBash(), ["-c", 'orbit-web "$@"', "orbit-web", ...args], e),
  };

  it.each(Object.keys(launchers))("%s sends the URL intact with this pane's grant and prints the page", async (name) => {
    hits.length = 0;
    const result = await launchers[name](["read", ODD_URL], env());
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: PAGE });
    expect(hits).toHaveLength(1);
    expect(hits[0].url.pathname).toBe("/api/pane/web-read");
    expect(hits[0].url.searchParams.get("url")).toBe(ODD_URL);
    expect(hits[0].headers).toMatchObject({ authorization: `Bearer ${env().ORBIT_WEB_AUTH}`, "x-orbit-pane": SCOPE.pane, "x-orbit-bot": SCOPE.bot, "x-orbit-teacher": SCOPE.teacher });
    expect(result.stdout + result.stderr).not.toContain(env().ORBIT_WEB_AUTH);
  }, 30_000);

  it.each(Object.keys(launchers))("%s keeps a non-ASCII URL", async (name) => {
    hits.length = 0;
    const result = await launchers[name](["read", WIDE_URL], env());
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: PAGE });
    expect(hits[0].url.searchParams.get("url")).toBe(WIDE_URL);
  }, 30_000);

  it.each(Object.keys(launchers))("%s fails with the server's reason on a refused grant", async (name) => {
    const result = await launchers[name](["read", "https://news.example/"], env("d".repeat(64)));
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain("orbit-web: unauthorized");
  }, 30_000);

  it.each(Object.keys(launchers))("%s prints usage on --help and refuses outside a pane", async (name) => {
    expect(await launchers[name](["--help"], env())).toMatchObject({ code: 0, stdout: `${ORBIT_WEB_HELP.join("\r\n")}\r\n`.replace(name === "sh" ? /\r\n/g : /^$/, "\n") });
    expect((await launchers[name]([], env())).code).toBe(1);
    const outside = env();
    delete outside.ORBIT_WEB_AUTH;
    expect(await launchers[name](["read", "https://news.example/"], outside)).toMatchObject({ code: 1, stderr: expect.stringContaining("not inside a Wink terminal pane") });
  }, 30_000);

  it("powershell outside a pane reads with Wink's boot job file and leaves the session as it was", async () => {
    hits.length = 0;
    const home = path.join(dir, "home");
    mkdirSync(path.join(home, ".orbit"), { recursive: true });
    writeFileSync(path.join(home, ".orbit", "web-job.json"), JSON.stringify({ url, token: JOB }));
    const job = { ...env(), USERPROFILE: home, ORBIT_JOB: "scan" };
    for (const name of ["ORBIT_URL", "ORBIT_WEB_AUTH", "ORBIT_PANE", "ORBIT_BOT", "ORBIT_TEACHER"]) delete job[name];
    const after = "[Console]::Out.Write('|' + $env:ORBIT_WEB_AUTH + $env:ORBIT_URL + $env:ORBIT_PANE)";
    const result = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `orbit-web read '${ODD_URL}'; ${after}`], job);
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: `${PAGE}|` });
    expect(hits).toHaveLength(1);
    expect(hits[0].url.searchParams.get("url")).toBe(ODD_URL);
    expect(hits[0].headers).toMatchObject({ authorization: `Bearer ${JOB}`, "x-orbit-pane": "job-scan" });
    expect(result.stdout + result.stderr).not.toContain(JOB);
  }, 30_000);

  it("powershell in a pane reads under StrictMode and ErrorAction Stop without touching the job file", async () => {
    hits.length = 0;
    const home = path.join(dir, "strict-home");
    mkdirSync(path.join(home, ".orbit"), { recursive: true });
    writeFileSync(path.join(home, ".orbit", "web-job.json"), JSON.stringify({ url, token: JOB }));
    const strict = "Set-StrictMode -Version Latest; $ErrorActionPreference = 'Stop'";
    const result = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${strict}; orbit-web read '${ODD_URL}'`], { ...env(), USERPROFILE: home });
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: PAGE });
    expect(hits).toHaveLength(1);
    expect(hits[0].headers).toMatchObject({ authorization: `Bearer ${env().ORBIT_WEB_AUTH}`, "x-orbit-pane": SCOPE.pane });
  }, 30_000);

  it("powershell outside a pane reads the job file in OMB_DATA_DIR when it is set", async () => {
    hits.length = 0;
    const data = path.join(dir, "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(path.join(data, "web-job.json"), JSON.stringify({ url, token: JOB }));
    const job = { ...env(), USERPROFILE: path.join(dir, "no-home"), OMB_DATA_DIR: data };
    for (const name of ["ORBIT_URL", "ORBIT_WEB_AUTH", "ORBIT_PANE", "ORBIT_BOT", "ORBIT_TEACHER"]) delete job[name];
    const result = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `orbit-web read '${ODD_URL}'`], job);
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: PAGE });
    expect(hits).toHaveLength(1);
    expect(hits[0].headers).toMatchObject({ authorization: `Bearer ${JOB}` });
    expect(result.stdout + result.stderr).not.toContain(JOB);
  }, 30_000);
});

describe("orbit-web hint", () => {
  it("is one short line naming the command", () => {
    expect(ORBIT_WEB_HINT.length).toBeLessThanOrEqual(50);
    expect(ORBIT_WEB_HINT).toContain("orbit-web read <url>");
    expect(ORBIT_WEB_HELP[0]).toBe("usage: orbit-web read <url>");
    expect(ORBIT_WEB_HELP[1]).toContain(WEB_READ_KINDS);
  });

  it("keeps the optional web hint out of the always-present launch instructions", () => {
    const playbook = readFileSync(new URL("../docs/harness-playbook.md", import.meta.url), "utf8");
    const [launch, details] = playbook.split("<!-- on demand -->");
    expect(launch).toContain("terminal_playbook");
    expect(launch).not.toContain(ORBIT_WEB_HINT);
    expect(details).toContain("## Panes");
  });

  it.runIf(process.platform === "win32")("is what Claude's startup hook prints, only with the grant and only for Claude", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbit-web-hook-"));
    try {
      const bin = await installOrbitMsg(path.join(dir, "orbit-bin"), "win32");
      for (const file of ["claude-worker.json", "claude-session.json"]) {
        const settings = JSON.parse(readFileSync(path.join(bin, file), "utf8"));
        const startup = settings.hooks.SessionStart.find((entry) => entry.matcher === "startup|resume").hooks[0].command;
        expect(startup).toMatch(/orbit-session\.ps1" web$/);
      }
      const hook = (args, web) => new Promise((resolve) => {
        const child = execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(bin, "orbit-session.ps1"), ...args],
          { encoding: "utf8", windowsHide: true, env: { ...process.env, ORBIT_WEB_AUTH: web, ORBIT_SESSION_URL: "" } }, (_error, stdout) => resolve(stdout));
        child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", source: "startup" }));
      });
      expect(await hook(["web"], "grant")).toBe(`${ORBIT_WEB_HINT}\r\n`);
      expect(await hook(["web"], "")).toBe("");
      expect(await hook([], "grant")).toBe("");
    } finally {
      await removeTempDir(dir);
    }
  }, 30_000);
});
