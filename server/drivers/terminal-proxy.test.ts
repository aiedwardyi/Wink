import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi, type Mock } from "vitest";
import { DATA_DIR } from "../config.ts";
import { PLAYBOOK_HOLD, createPlaybookGate, harnessPlaybookBody } from "../harness-playbook.ts";
import { spawnTestNode as spawn } from "../testing/harness-auth.ts";
import { STATIC_GROK_MODELS } from "./acp/grok.ts";
import { STATIC_CLAUDE_MODELS } from "./claude.ts";
import { STATIC_CODEX_MODELS } from "./codex-catalog.ts";
import { STATIC_ANTIGRAVITY_MODELS } from "./antigravity.ts";
import { MSP_MUSE_EFFORT_LEVELS, MSP_MUSE_MODELS } from "./msp/muse.ts";
import { TOOLS, WORKER_LAUNCH_TEXT, WORKER_GEMINI_EFFORTS, WORKER_GEMINI_FAMILIES, callTool, readTerminalSnapshot, terminalReadGrant, terminalSnapshotText, workerModelsText, workerReportText } from "./terminal-proxy.ts";
import { RETIRED_PICKER_MODEL_IDS } from "../../shared/model-selection.ts";
import { claudeState } from "../../electron/terminal-line.mjs";
import { createTerminalScreen } from "../../electron/terminal-screen.mjs";
import { CARD_NEXT } from "../../electron/worker-selector.mjs";

const CONFIG = { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" };
const BUSY = "● Working on it\n✽ Undulating… (3s · ↓ 75 tokens · thought for 2s)\n────────────────────\n❯\n────────────────────";
const IDLE = "● pong\n✻ Sautéed for 5s · done 11:34 PM\n──⏸─manual─mode─on──────────\n❯\n────────────────────";
const IDLE_BACKGROUND = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/idle-background-shell.json", import.meta.url), "utf8")).reply.screen.join("\n");
const AGY_FIXTURE = JSON.parse(readFileSync(new URL("../../electron/terminal-host.agy-trust.fixture.json", import.meta.url), "utf8"));
const AGY_SCREEN = (() => {
  const screen = createTerminalScreen({ cols: AGY_FIXTURE.cols, rows: AGY_FIXTURE.rows });
  for (const { data } of AGY_FIXTURE.redraw) screen.consume(data);
  return screen.snapshot().screenText;
})();
const AGY_WORKING = "> Fix the failing test\n\n⣷ Editing server/a.ts\n\n◆ Gemini 3.8 Flash │ w2\n▰▰▰▱▱ 60%";

type FetchMock = Mock<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>;

// GETs walk the given reads (the last repeats); POSTs answer with the first one and a mid-render screen.
function scripted(...reads: object[]): FetchMock {
  let next = 0;
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === "POST" ? { ...reads[0], screenText: "mid-render" } : reads[Math.min(next++, reads.length - 1)]), { status: 200 }));
}

const posted = (fetchImpl: FetchMock) => fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)).text);
const methods = (fetchImpl: FetchMock) => fetchImpl.mock.calls.map(([, init]) => init?.method ?? "GET");

async function send(fetchImpl: typeof fetch, args: Parameters<typeof callTool>[3], config: Parameters<typeof callTool>[2] = CONFIG) {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    const result = callTool("terminal_send", fetchImpl, config, args);
    await vi.runAllTimersAsync();
    return await result;
  } finally {
    vi.useRealTimers();
  }
}

describe("terminal proxy", () => {
  it("keeps the screen and repeats the pane list only on change or request", async () => {
    const pane = { sessionId: "worker-1", generation: 1, label: "ship", host: "Home", context: { tokens: 42_000, left: 80 } };
    const snapshot = { ...pane, screenText: "built", recentText: "started", panes: [pane] };
    const moved = { ...snapshot, panes: [{ ...pane, host: "Work" }] };
    const config = { ...CONFIG, history: {} };
    const fetcher = scripted(snapshot, { ...snapshot, screenText: "done" }, snapshot, moved, moved, { state: "no-terminal" }, moved);
    const read = async (args: object = {}) => (await callTool("terminal_read", fetcher, config, { sessionId: "worker-1", ...args })).content[0].text;
    expect(await read()).toContain("Panes:");
    const second = await read();
    expect(second).not.toContain("Panes:");
    expect(second).toContain("Current screen:\ndone\n\nRecent scrollback:\nstarted");
    expect(second).toContain("Execution PC: Home");
    expect(await read({ panes: true })).toContain("Panes:");
    expect(await read()).toContain("PC Work");
    expect(await read()).not.toContain("Panes:");
    expect(await read()).toContain("no active");
    expect(await read()).toContain("Panes:");
    expect((await callTool("terminal_read", fetcher, { ...CONFIG, history: {} })).content[0].text).toContain("Panes:");
  });

  it("names a reported finish once even while the shell stays open", async () => {
    const pane = { sessionId: "worker-1", generation: 1, label: "ship", exited: false };
    const running = { ...pane, panes: [pane] };
    const done = { ...pane, panes: [{ ...pane, finished: true }] };
    const fetcher = scripted(running, done, done, running);
    const config = { ...CONFIG, history: {} };
    const read = async () => (await callTool("terminal_read", fetcher, config, { sessionId: pane.sessionId })).content[0].text;
    expect(await read()).not.toContain("finished");
    expect(await read()).toContain("finished (see report)");
    expect(await read()).not.toContain("finished");
    expect(await read()).toContain("Panes:");
  });

  describe("refused shared jobs", () => {
    const address = "192.0.2.17";
    const config = { harness: `http://${address}:8799`, commsToken: "fixture-key-8a16c947" };

    async function refusal(body?: object) {
      const fetcher = vi.fn(async () => body === undefined
        ? new Response(null, { status: 403 })
        : Response.json(body, { status: 403 }));
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
      try {
        return await callTool("terminal_read", fetcher, config, { groupJobs: true }).then(
          (result) => result.content[0].text,
          (error: Error) => error.message,
        );
      } finally {
        timeout.mockRestore();
      }
    }

    it("the bot reads the server's reason for refusing the group's jobs", async () => {
      const reason = "no shared room for this turn";
      const text = await refusal({ error: reason, token: config.commsToken, url: config.harness });
      expect(text).toContain(reason);
      expect(text).not.toContain(config.commsToken);
      expect(text).not.toContain(address);
    });

    it("the bot gets the usual refusal when the server gives no reason", async () => {
      for (const body of [undefined, {}, { error: "" }]) {
        expect(await refusal(body)).toBe("Shared job unavailable (HTTP 403)");
      }
    });

    it("a refusal never repeats a key or an address even when the server puts it in the reason", async () => {
      const secret = "fixture-other-51d0";
      for (const error of [`Denied for Bearer ${config.commsToken}`, `Denied by ${config.harness}/api/internal/helper-jobs`, ...["key", "api_key", "apiKey", "auth_token", "clientSecret"].map((name) => `Denied: ${name}=${secret}`)]) {
        const text = await refusal({ error });
        expect(text).toMatch(/\S/);
        expect(text).not.toContain(secret);
        expect(text).not.toContain(config.commsToken);
        expect(text).not.toContain(address);
      }
    });
  });

  it("only folds an identical job list within the same turn and never a direct lookup", async () => {
    const config = { harness: "http://fixture", commsToken: "test", history: {} };
    const jobs = { turnId: "first", helpers: [{ id: "a-long-job-id", state: "working", pc: "Home", at: 123456789, botId: "helper" }] };
    const done = { ...jobs, helpers: [{ ...jobs.helpers[0], state: "done" }] };
    const responses = [jobs, jobs, jobs, done, { ...done, turnId: "next" }, { helpers: done.helpers }, { helpers: done.helpers }];
    const fetcher = vi.fn(async () => Response.json(responses.shift()));
    const read = async (jobId?: string) => (await callTool("terminal_read", fetcher, config, { groupJobs: true, jobId })).content[0].text;
    expect(await read()).toBe(JSON.stringify(jobs.helpers));
    expect(await read()).toContain("unchanged");
    expect(await read("a-long-job-id")).toBe(JSON.stringify(jobs.helpers));
    for (let i = 0; i < 4; i++) expect(await read()).toBe(JSON.stringify(done.helpers));
    expect(fetcher).toHaveBeenCalledTimes(7);
  });

  it("shows each worker pane's account name in terminal_read Panes", async () => {
    const panes = [
      { sessionId: "main", generation: 1, label: null, main: true },
      { sessionId: "one", generation: 2, label: "builder", account: { id: "claude.fixture", generation: 3 }, context: { tokens: 120_000, left: 60 } },
      { sessionId: "two", generation: 3, label: "checker", account: { id: "codex.fixture", generation: 4 } },
    ];
    const fetchImpl = scripted({ sessionId: "main", generation: 1, panes });
    const nameOf = vi.fn((id: string) => id === "claude.fixture" ? "Claude 2" : "검토");
    const result = await callTool("terminal_read", fetchImpl, { ...CONFIG, nameOf });
    expect(result.content[0].text).toContain("- builder: sessionId one (generation 2) · context 120k · on Claude 2");
    expect(result.content[0].text).toContain("- checker: sessionId two (generation 3) · on 검토");
    expect(result.content[0].text).toContain("- main: sessionId main (generation 1), main\n");
    expect(result.content[0].text).not.toContain("Main");
    expect(nameOf.mock.calls).toEqual([["claude.fixture"], ["codex.fixture"]]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const before = terminalSnapshotText({ sessionId: "main", generation: 1, panes });
    expect(Buffer.byteLength(result.content[0].text) - Buffer.byteLength(before)).toBe(Buffer.byteLength(" · on Claude 2") + Buffer.byteLength(" · on 검토"));
  });

  it("shows working panes to a guest reply without the owner's account or usage", async () => {
    const config = { ...CONFIG, role: "guest" as const, nameOf: () => "Studio", harness: "http://127.0.0.1:2", commsToken: "comms" };
    const panes = [{ sessionId: "one", generation: 1, label: "builder", account: { id: "claude.fixture", generation: 3 }, context: { tokens: 120_000, left: 60 } }];
    const result = await callTool("terminal_read", scripted({ sessionId: "main", generation: 1, panes }), config);
    expect(result.content[0].text).toContain("builder: sessionId one");
    expect(result.content[0].text).not.toMatch(/Studio|120k/);
  });

  it("leaves rows without an account unchanged", async () => {
    const snapshot = { sessionId: "main", generation: 1, panes: [
      { sessionId: "main", generation: 1, label: null, main: true },
      { sessionId: "one", generation: 2, label: "builder", exited: true },
    ] };
    const nameOf = vi.fn(() => "Claude 2");
    const result = await callTool("terminal_read", scripted(snapshot), { ...CONFIG, nameOf });
    expect(result.content[0].text).toBe(terminalSnapshotText(snapshot));
    expect(nameOf).not.toHaveBeenCalled();
    const captured = { ...snapshot, panes: [{ ...snapshot.panes[1], account: { id: "claude.fixture", generation: 3 } }] };
    expect((await callTool("terminal_read", scripted(captured), CONFIG)).content[0].text).toBe(terminalSnapshotText(captured));
  });

  it("derives distinct bot-bound read grants", () => {
    expect(terminalReadGrant("bridge-secret", "bot-1")).not.toBe(terminalReadGrant("bridge-secret", "bot-2"));
    expect(() => terminalReadGrant("bridge-secret", "bot/2")).toThrow(/grant/);
  });

  it("exposes a read-only read tool and destructive send, spawn and close tools, all bot-scoped", () => {
    expect(TOOLS.map((tool) => tool.name)).toEqual(["terminal_read", "terminal_send", "terminal_spawn", "terminal_close", "terminal_playbook"]);
    expect(TOOLS[0]).toMatchObject({ annotations: { readOnlyHint: true, destructiveHint: false } });
    expect(Object.keys(TOOLS[0].inputSchema.properties)).toEqual(["sessionId", "panes", "waitFor", "groupJobs", "jobId", "timeoutMs"]);
    expect(TOOLS[1]).toMatchObject({ annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: { required: ["sessionId", "generation"] } });
    expect(Object.keys(TOOLS[1].inputSchema.properties)).not.toContain("botId");
    expect(TOOLS[1].description).toContain("End with a newline to submit the line.");
    expect(TOOLS[1].description).toContain("Ctrl+C is refused");
    expect(TOOLS[1].description).toContain("esc interrupts a running Claude turn, so it is refused while the pane shows Claude: busy.");
    expect(TOOLS[0].description).toContain("\"Claude: busy\" while its spinner line says a turn is running");
    expect(TOOLS[2]).toMatchObject({ annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: { required: ["label"], additionalProperties: false } });
    expect(Object.keys(TOOLS[2].inputSchema.properties)).toEqual(["label", "cwd", "command", "host", "jobId", "after"]);
    expect(TOOLS[3]).toMatchObject({ annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: { required: ["sessionId"], additionalProperties: false } });
  });

  it("reads status without opening a terminal and stops a denied or replayed launch before the bridge", async () => {
    const config = { harness: "http://fixture", commsToken: "test" };
    const fetcher = vi.fn(async (url: Parameters<typeof fetch>[0]) => {
      if (String(url).endsWith("/spawn-usage")) return Response.json({});
      return Response.json({ helpers: [{ id: "two", state: "queued" }] });
    });
    const jobs = await callTool("terminal_read", fetcher, config, { groupJobs: true });
    expect(jobs.content[0].text).toContain("queued");
    const args = { label: "test", command: "codex test", jobId: "two", after: "one", host: "Home" };
    expect((await callTool("terminal_spawn", fetcher, config, args)).content[0].text).toContain("No new launch");
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["http://fixture/api/internal/helper-jobs", "http://fixture/api/internal/spawn-usage", "http://fixture/api/internal/helper-jobs"]);
    const denied = await callTool("terminal_spawn", async () => new Response(null, { status: 403 }), config, args);
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain("403");
  });

  it("carries the worker spawn recipe in the tool descriptions", () => {
    expect(WORKER_LAUNCH_TEXT).toContain(`claude --model <model-id> --effort <effort> --dangerously-skip-permissions ${workerReportText(process.platform).claude}'<prompt>'`);
    expect(WORKER_LAUNCH_TEXT).toContain(CARD_NEXT);
    expect(WORKER_LAUNCH_TEXT).toMatch(/its worktree and its pane, before you read files or write the card.*in the same step as the last write terminal_send `Read <card path> and do it\.`/s);
    expect(WORKER_LAUNCH_TEXT).toMatch(/needs the user's yes or choice first: ask, and open no pane/);
    expect(WORKER_LAUNCH_TEXT).toContain(`${workerReportText(process.platform).env}${workerReportText(process.platform).notify}'<prompt>'`);
    expect(WORKER_LAUNCH_TEXT).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(WORKER_LAUNCH_TEXT).toContain(workerReportText(process.platform).spawn);
    expect(TOOLS[0].description).toContain(workerReportText(process.platform).read);
    expect(WORKER_LAUNCH_TEXT).toContain("NICKNAME | MODEL | EFFORT");
    expect(WORKER_LAUNCH_TEXT).toContain("git worktree");
    expect(WORKER_LAUNCH_TEXT).toMatch(/read-only review of a plain folder runs in a scratch copy of it, never in place/);
    expect(WORKER_LAUNCH_TEXT).toContain("one editing worker in place for a plain folder or a checkout with uncommitted changes, after a safety copy");
    expect(WORKER_LAUNCH_TEXT).toContain("Never send /effort in a pane");
    expect(TOOLS[1].description).not.toContain("/effort <level>");
    expect(TOOLS[1].description).toContain("Text sent while a Claude worker is busy queues for its next step");
  });

  it("trusts only the Codex worker folder for that launch", () => {
    expect(WORKER_LAUNCH_TEXT).toContain(`-c "projects={'<cwd>'={trust_level='trusted'}}"`);
    expect(WORKER_LAUNCH_TEXT).toContain("Use the pane's absolute native cwd in the trust table");
    expect(WORKER_LAUNCH_TEXT).not.toContain("a new folder shows a trust prompt first");
  });

  it("answers Claude's folder trust menu and keeps Grok's trust fallback", () => {
    expect(WORKER_LAUNCH_TEXT).toContain("grok -m <model-id> --effort <effort> --always-approve --trust '<prompt>'");
    expect(WORKER_LAUNCH_TEXT).toContain("Wink answers the folder-trust menu itself");
    expect(WORKER_LAUNCH_TEXT).not.toContain("pick Yes with terminal_send");
    expect(WORKER_LAUNCH_TEXT).toContain("it may ask a y/n trust question first; send y");
  });

  it("lists every picker model of the four worker engines with its name and --model id", () => {
    const description = WORKER_LAUNCH_TEXT;
    const names = (catalog: { options: { id: string; label: string }[] }) => catalog.options.filter((option) => !RETIRED_PICKER_MODEL_IDS.includes(option.id)).map((option) => [option.label.replace(/^(Claude|Meta) /, ""), option.id]);
    for (const [name, id] of [STATIC_CLAUDE_MODELS, STATIC_CODEX_MODELS, STATIC_GROK_MODELS].flatMap(names)) {
      expect(description, id).toContain(`${name} = ${id}`);
    }
    const museOptions = names(MSP_MUSE_MODELS);
    expect(museOptions.some(([, id]) => id.startsWith("muse-ember-"))).toBe(true);
    for (const [name, id] of museOptions) {
      if (id.startsWith("muse-ember-")) expect(description, id).toContain(`${name} = ${id}`);
      else {
        expect(description, id).not.toContain(id);
        expect(description, name).not.toContain(name);
      }
    }
    expect(description).toContain("Astra = gpt-6.3-astra");
    expect(description).not.toContain("Fable 5 = claude-fable-5");
    expect(description).toContain(`effort ${MSP_MUSE_EFFORT_LEVELS.join("/")}`);
    expect(description).toMatch(/models to launch in panes \(not bots\)/i);
    expect(description).toContain(workerModelsText());
    expect(description).toContain("Muse Ember 1.1 = muse-ember-1.1");
    expect(workerModelsText().length).toBeLessThan(1100);
    expect(description).toContain("Gemini: Gemini 4 Carbon = gemini-4-carbon-<effort>, Gemini 4 Neon = gemini-4-neon-<effort>, Gemini Helium = gemini-helium-<effort>, Gemini 4 Hydrogen = gemini-4-hydrogen-<effort> (effort high/medium/low, part of the id; Neon, Helium and Hydrogen also have xhigh).");
    const ids = STATIC_ANTIGRAVITY_MODELS.options.map((option) => option.id);
    for (const family of WORKER_GEMINI_FAMILIES) {
      for (const effort of WORKER_GEMINI_EFFORTS) expect(ids).toContain(`${family.id}-${effort}`);
    }
  });

  it("lists only Muse Ember models in the worker models playbook", () => {
    const museLine = workerModelsText().match(/Muse: .*?(?= Grok:)/)?.[0];
    expect(museLine).toBe(`Muse: Muse Ember 1.1 = muse-ember-1.1 (effort ${MSP_MUSE_EFFORT_LEVELS.join("/")}).`);
    for (const text of [workerModelsText(), WORKER_LAUNCH_TEXT]) {
      expect(text).not.toContain("muse-spark");
      expect(text).not.toContain("Muse 1.3");
      expect(text).not.toContain("Muse 1.2");
    }
  });

  it("gives Gemini workers the agy template, with the updater switch on Windows only", () => {
    const flags = "agy --model <model-id> --dangerously-skip-permissions -i '<prompt>'.";
    expect(workerReportText("win32").agy).toBe("$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; ");
    expect(workerReportText("linux").agy).toBe("");
    expect(WORKER_LAUNCH_TEXT).toContain(`Gemini: ${workerReportText(process.platform).agy}${flags}`);
    expect(WORKER_LAUNCH_TEXT.indexOf("Gemini: ")).toBeGreaterThan(WORKER_LAUNCH_TEXT.indexOf("Grok: grok"));
  });

  it("gives Muse workers the updater hold on Windows only", () => {
    const flags = "muse --model <model-id> --reasoning-effort <effort> --yolo '<prompt>'.";
    expect(workerReportText("win32").muse).toBe("$env:MUSE_NO_AUTO_UPDATE='1'; ");
    expect(workerReportText("darwin").muse).toBe("");
    expect(workerReportText("linux").muse).toBe("");
    expect(WORKER_LAUNCH_TEXT).toContain(`Muse: ${workerReportText(process.platform).muse}${flags}`);
  });

  it("lists Grok 4.7 efforts without max in the spawn description", () => {
    for (const description of [workerModelsText(), WORKER_LAUNCH_TEXT]) {
      const grok = description.match(/Grok: Grok 4\.7 = grok-4\.7[^\n]*?(?= Gemini:)/)?.[0];
      expect(grok).toContain("(effort low/medium/high/xhigh)");
      expect(grok).not.toMatch(/\bmax\b/);
    }
  });

  it("adds Codex pane env, notify and orbit-msg reports on Windows only", () => {
    const orbitMsg = join(DATA_DIR, "bin", "orbit-msg.ps1").replace(/\\/g, "/");
    const win = workerReportText("win32");
    expect(win.env).not.toMatch(/\$env:ORBIT_|shell_environment_policy\.set/);
    expect(win.env).toContain("--no-daemon ");
    if (process.platform === "win32") expect(WORKER_LAUNCH_TEXT).not.toMatch(/\$env:ORBIT_/);
    expect(win.env).toContain("shell_environment_policy.inherit='all'");
    expect(win.env).not.toContain("include_only");
    expect(win.notify).toBe(`-c 'notify=[''powershell.exe'',''-NoProfile'',''-ExecutionPolicy'',''Bypass'',''-File'',''''''${orbitMsg}'''''',''--notify'',''last-assistant-message'']' `);
    expect(win.spawn).toContain("orbit-msg --report DONE|FAIL|BLOCKED <NICKNAME>");
    expect(win.read).toContain("pane note");
    const linux = workerReportText("linux");
    expect(linux.env).toBe("");
    expect(linux.notify).toBe("");
    expect(linux.spawn).toContain("orbit-msg is not installed on this platform");
    expect(linux.read).not.toContain("pane note");
  });

  it("points Claude workers at the hook settings on Windows once installed", () => {
    const settings = join(DATA_DIR, "bin", "claude-worker.json").replace(/\\/g, "/");
    expect(workerReportText("win32", true).claude).toBe(`--settings '${settings}' `);
    expect(workerReportText("win32", false).claude).toBe("");
    expect(workerReportText("linux", true).claude).toBe("");
  });

  it("maps terminal_spawn args to a POST on the bot's open route", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ sessionId: "p1", generation: 1 }), { status: 200 }));
    const result = await callTool("terminal_spawn", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { label: "Opus 5.5 | high | ORCH", command: "claude" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("sessionId p1 (generation 1)");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:1/v1/bots/bot-1/terminal/open");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ label: "Opus 5.5 | high | ORCH", command: "claude" });
  });

  it.each([
    ["darwin", true, false], ["linux", true, false], ["win32", false, false], ["win32", true, true],
  ] as const)("automatic registration on %s with sharedRoom=%s preserves ordinary calls", async (platform, sharedRoom, tracked) => {
    const config = { platform, sharedRoom, requestId: 42, host: "http://bridge", token: "grant", botId: "pixel", harness: "http://fixture", commsToken: "scoped" };
    const opens: unknown[] = [];
    const ids: string[] = [];
    const fetcher = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/helper-jobs")) {
        expect(init?.headers).toMatchObject({ authorization: "Bearer scoped" });
        expect(Object.keys(body)).toEqual(["jobId", "nick"]);
        expect(body.nick).toBe("round");
        const duplicate = ids.includes(body.jobId);
        ids.push(body.jobId);
        return Response.json(duplicate ? { helpers: [] } : { run: "a".repeat(36) });
      }
      if (String(url).endsWith("/open")) {
        opens.push(body);
        return Response.json({ sessionId: "p", generation: 1 });
      }
      return Response.json({});
    };
    const input = { label: "round", command: "codex 'Read card.md'" };
    expect((await callTool("terminal_spawn", fetcher, config, input)).isError).toBeUndefined();
    if (!tracked) {
      expect(ids).toEqual([]);
      expect(opens).toEqual([input]);
      return;
    }
    expect(opens).toEqual([{ ...input, helperRun: "a".repeat(36) }]);
    await callTool("terminal_spawn", fetcher, config, input);
    expect(opens).toHaveLength(1);
    await callTool("terminal_spawn", fetcher, { ...config, requestId: 43 }, input);
    expect(opens).toHaveLength(2);
    expect(ids[0]).toMatch(/^[\w-]{16,128}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it.each([
    [503, "no reservation"], [403, "no shared room for this turn"],
  ] as const)("launches a Windows guest's worker on its own PC when the host answers %s (%s)", async (status, error) => {
    const config = { platform: "win32" as const, sharedRoom: true, requestId: 7, host: "http://bridge", token: "grant", botId: "pixel", harness: "http://fixture", commsToken: "scoped" };
    const opens: unknown[] = [];
    const fetcher = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(url).endsWith("/helper-jobs")) return Response.json({ error }, { status });
      if (String(url).endsWith("/open")) {
        opens.push(JSON.parse(String(init?.body)));
        return Response.json({ sessionId: "p", generation: 1 });
      }
      return Response.json({});
    };
    const input = { label: "round", command: "claude 'Review card'" };
    const result = await callTool("terminal_spawn", fetcher, config, input);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("sessionId p (generation 1)");
    expect(result.content[0].text).not.toContain("Shared jobId");
    expect(opens).toEqual([input]);
    const named = await callTool("terminal_spawn", fetcher, config, { ...input, jobId: "named-round" });
    expect(named.isError).toBe(true);
    expect(opens).toHaveLength(1);
  });

  it("keeps the generated round identity after a lost bridge reply and never retries a claimed launch", async () => {
    const config = { platform: "win32" as const, sharedRoom: true, requestId: "rpc-1", host: "http://bridge", token: "grant", botId: "pixel", harness: "http://fixture", commsToken: "scoped" };
    const ids = new Set<string>();
    let opens = 0;
    const fetcher = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(url).endsWith("/helper-jobs")) {
        const { jobId } = JSON.parse(String(init?.body));
        if (ids.has(jobId)) return Response.json({ helpers: [{ id: jobId, state: "unreachable" }] });
        ids.add(jobId);
        return Response.json({ run: "a".repeat(36) });
      }
      if (String(url).endsWith("/open")) {
        opens++;
        throw new Error("reply lost");
      }
      return Response.json({});
    };
    const input = { label: "first", command: "claude 'Review card'", host: "Home" };
    expect((await callTool("terminal_spawn", fetcher, config, input)).isError).toBe(true);
    const retry = await callTool("terminal_spawn", fetcher, config, input);
    expect(retry.content[0].text).toContain("unreachable");
    expect(opens).toBe(1);
  });

  it("passes a terminal_spawn host through to the open route", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ sessionId: "p1", generation: 1 }), { status: 200 }));
    const config = { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" };
    const spawn = TOOLS.find((tool) => tool.name === "terminal_spawn");
    expect(spawn?.inputSchema.properties).toHaveProperty("host");
    const result = await callTool("terminal_spawn", fetchImpl, config, { label: "far", host: "work", cwd: "D:/wink-remote/wt/far", command: "claude" });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ label: "far", host: "work", cwd: "D:/wink-remote/wt/far", command: "claude" });
    const bad = await callTool("terminal_spawn", fetchImpl, config, { label: "far", host: 7 });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("host");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("posts one launch note to the harness after a spawn", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ sessionId: "p1", generation: 1 }), { status: 200 }));
    const config = { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1", harness: "http://127.0.0.1:2", commsToken: "comms" };
    const result = await callTool("terminal_spawn", fetchImpl, config, { label: "worker" });
    expect(result.isError).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[1];
    expect(url).toBe("http://127.0.0.1:2/api/internal/launch-note");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({ authorization: "Bearer comms" });
    expect(JSON.parse(String(init?.body))).toEqual({ fromBotId: "bot-1", sessionId: "p1" });
  });

  it("posts no launch note when the spawn fails, and a failed note never fails the spawn", async () => {
    const config = { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1", harness: "http://127.0.0.1:2", commsToken: "comms" };
    const refused = vi.fn(async () => new Response(JSON.stringify({ error: "Not enough free memory for another terminal (0.1 GB free, 0.6 GB needed)." }), { status: 400 }));
    expect((await callTool("terminal_spawn", refused, config, { label: "worker" })).isError).toBe(true);
    expect(refused).toHaveBeenCalledTimes(1);
    const harnessDown = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/api/internal/")) throw new Error("ECONNREFUSED");
      return new Response(JSON.stringify({ sessionId: "p1", generation: 1 }), { status: 200 });
    });
    const result = await callTool("terminal_spawn", harnessDown, config, { label: "worker" });
    expect(result.isError).toBeUndefined();
    expect(harnessDown).toHaveBeenCalledTimes(2);
  });

  it("returns a successful spawn without waiting on a stalled launch note", async () => {
    let release!: (value: Response) => void;
    const stalled = new Promise<Response>((resolve) => { release = resolve; });
    const fetchImpl = vi.fn(async (url: string | URL | Request) => String(url).includes("/launch-note")
      ? stalled : new Response(JSON.stringify({ sessionId: "p1", generation: 1 }), { status: 200 }));
    const config = { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1", harness: "http://127.0.0.1:2", commsToken: "comms" };
    let settled = false;
    const result = callTool("terminal_spawn", fetchImpl, config, { label: "worker" }).then((value) => { settled = true; return value; });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const settledBeforeNote = settled;
    release(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    expect((await result).isError).toBeUndefined();
    expect(settledBeforeNote).toBe(true);
  });

  it("rejects terminal_spawn without a label before fetching", async () => {
    const fetchImpl = vi.fn();
    const result = await callTool("terminal_spawn", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { command: "ls" });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns a spawn hold as a plain result and opens no pane", async () => {
    const hold = "Held: this session has not read the worker playbook. Call terminal_playbook, follow it (card, worktree or safety copy, label), then send the spawn again.";
    const fetchImpl = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(String(url).includes("/spawn-usage") ? { hold } : { sessionId: "p1", generation: 1 }), { status: 200 }));
    const config = { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms" };
    const args = { label: "CAREER | gpt-6-astra | high", cwd: "D:/wt/career", command: "codex --model gpt-6-astra 'Do it.'" };
    expect(await callTool("terminal_spawn", fetchImpl, config, args)).toEqual({ content: [{ type: "text", text: hold }] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:2/api/internal/spawn-usage");
    expect(init?.headers).toMatchObject({ authorization: "Bearer comms" });
    expect(JSON.parse(String(init?.body))).toEqual({ fromBotId: "bot-1", ...args });
  });

  it.each([false, true])("waits out an update of the spawn's AI before opening its pane (cancelled: %s)", async (cancel) => {
    const updating = "Held: this engine is updating on this PC. Send the spawn again in a minute.";
    let done = false;
    let finish!: () => void;
    const update = new Promise<void>((resolve) => { finish = () => { done = true; resolve(); }; });
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).includes("/spawn-usage")) return Response.json(done ? { sessionId: "p1", generation: 1 } : { hold: updating });
      if (!JSON.parse(String(init?.body)).wait) return Response.json({ updating: true });
      await Promise.race([update, new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))]);
      return Response.json({});
    });
    const controller = new AbortController();
    const config = { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms", signal: controller.signal };
    const spawning = callTool("terminal_spawn", fetchImpl, config, { label: "worker", command: "codex 'Do it.'" });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    if (cancel) controller.abort(new Error("cancelled"));
    else finish();
    const opens = () => fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/open"));
    if (cancel) {
      expect(await spawning).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("cancelled") }] });
      expect(opens()).toHaveLength(0);
    } else {
      expect((await spawning).content[0]!.text).toContain('Opened pane "worker": sessionId p1');
      expect(opens()).toHaveLength(1);
    }
  });

  it("keeps usage out of an opened pane in a guest reply", async () => {
    const config = { ...CONFIG, role: "guest" as const, harness: "http://127.0.0.1:2", commsToken: "comms" };
    const answered = vi.fn(async () => new Response(JSON.stringify({ sessionId: "p1", generation: 1, line: "Weekly usage left 63%" })));
    const result = await callTool("terminal_spawn", answered, config, { label: "worker", command: "codex" });
    expect(result.content[0].text).toContain('Opened pane "worker"');
    expect(result.content[0].text).not.toContain("63%");
  });

  it("adds the usage line to an opened pane, and opens without one when the harness has no answer", async () => {
    const line = "Codex usage left: 5h 62% (resets 13:40), weekly 87%.";
    const opened = 'Opened pane "worker": sessionId p1 (generation 1). Use terminal_read and terminal_send with this sessionId.';
    const config = { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms" };
    const answered = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(String(url).includes("/spawn-usage") ? { line } : { sessionId: "p1", generation: 1 }), { status: 200 }));
    expect((await callTool("terminal_spawn", answered, config, { label: "worker", command: "codex" })).content[0].text).toBe(`${opened}\n${line}`);
    expect(answered.mock.calls.map(([url]) => String(url))).toEqual([
      "http://127.0.0.1:2/api/internal/spawn-usage",
      "http://127.0.0.1:1/v1/bots/bot-1/terminal/open",
      "http://127.0.0.1:2/api/internal/launch-note",
    ]);
    const harnessDown = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/api/internal/")) throw new Error("ECONNREFUSED");
      return new Response(JSON.stringify({ sessionId: "p1", generation: 1 }), { status: 200 });
    });
    const result = await callTool("terminal_spawn", harnessDown, config, { label: "worker", command: "codex" });
    expect(result).toEqual({ content: [{ type: "text", text: opened }] });
  });

  it("says a worker may go to another PC and that pc_load names which, once in the playbook's answer", async () => {
    expect(TOOLS[2].description.split("\n")[0]).toContain("Set host to one pc_load names to run Claude or Codex on that PC.");
    expect(TOOLS[2].inputSchema.properties).toHaveProperty("host.description", expect.stringContaining("by the host name pc_load shows"));
    const answer = await callTool("terminal_playbook", async () => Response.json({ text: harnessPlaybookBody() }), { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms" }, {});
    expect(answer.content[0].text?.match(/[^.]*pc_load[^.]*\./g)).toEqual([expect.stringContaining("in owner chats")]);
    expect(answer.content[0].text).toContain("You may start Claude and Codex workers on any PC it gives a host");
  });

  it("keeps the launch recipes out of the spawn description and points at the playbook", () => {
    expect(TOOLS[2].description).toContain("To run a worker, call terminal_playbook first");
    expect(TOOLS[2].description).toContain("Max 128 live panes per bot");
    expect(TOOLS[2].description).not.toContain("--dangerously-skip-permissions");
    expect(TOOLS[2].description).not.toContain(workerModelsText());
    expect(TOOLS.map((tool) => tool.description).join("\n")).not.toContain("muse-ember-1.0");
    expect(TOOLS[2].description.split("\n")[0].length).toBeLessThan(500);
  });

  it("opens a sign-in pane without checking usage or registering a shared worker", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => Response.json(String(url).endsWith("/spawn-usage")
      ? { hold: PLAYBOOK_HOLD } : { sessionId: "p1", generation: 1 }));
    const config = { ...CONFIG, harness: "http://fixture", commsToken: "comms", sharedRoom: true, platform: "win32" as const };
    const result = await callTool("terminal_spawn", fetchImpl, config, { label: "login", command: "codex login --device-auth" });
    expect(result.content[0].text).toContain("Opened pane");
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).not.toContainEqual(expect.stringContaining("/api/internal/"));
  });

  it("holds a launch line sent into a bare pane until the playbook is read, and leaves shell text alone", async () => {
    const gate = createPlaybookGate("## Cards", () => undefined, undefined, () => false);
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith("/worker-playbook")) return Response.json({ text: gate.read(CONFIG.botId) });
      if (path.endsWith("/spawn-usage")) {
        const { fromBotId, command } = JSON.parse(String(init?.body));
        return Response.json({ hold: await gate.hold(fromBotId, command) });
      }
      return Response.json({ sessionId: "p1", generation: 1, screenText: "PS> " });
    });
    const config = { ...CONFIG, harness: "http://fixture", commsToken: "comms" };
    const typed = async (text: string) => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        const result = callTool("terminal_send", fetchImpl, config, { text, sessionId: "p1", generation: 1 });
        await vi.runAllTimersAsync();
        return (await result).content[0].text;
      } finally {
        vi.useRealTimers();
      }
    };
    const sentLines = () => fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/terminal/send")).map(([, init]) => JSON.parse(String(init?.body)).text);
    const checked = () => fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/spawn-usage")).length;

    expect(await callTool("terminal_spawn", fetchImpl, config, { label: "EVAL-V4 | OPUS | MAX" })).toMatchObject({ content: [{ text: expect.stringContaining("Opened pane") }] });
    for (const launch of ["claude --model claude-opus-5-5 --effort max 'Read D:/cards/EVAL-V4.md and do it.'\n", "$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; agy -i 'go'\n", "& 'C:\\tools\\codex.exe' 'go'"]) {
      expect(await typed(launch)).toBe(PLAYBOOK_HOLD);
    }
    expect(sentLines()).toEqual([]);

    for (const shell of ["git log --grep claude\n", "echo ok\n", "y\n"]) await typed(shell);
    expect(checked()).toBe(3);
    expect(sentLines()).toEqual(["git log --grep claude", "echo ok", "y"]);

    const notes = () => fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/launch-note")).length;
    const before = notes();
    await typed("agy login --no-browser\n");
    expect(notes()).toBe(before);
    expect(sentLines().at(-1)).toBe("agy login --no-browser");
    expect(checked()).toBe(3);

    await callTool("terminal_playbook", fetchImpl, config);
    expect(await typed("claude --model claude-opus-5-5 'Read D:/cards/EVAL-V4.md and do it.'\n")).toContain("Terminal session");
    expect(sentLines()).toHaveLength(5);
  });

  it("holds a launch only in a bare pane, and sends shell lines and worker follow-ups that name an engine", async () => {
    const gate = createPlaybookGate("## Cards", () => undefined, undefined, () => false);
    const panes = [{ sessionId: "main", generation: 1, label: null, main: true }, { sessionId: "w1", generation: 1, label: "worker" }, { sessionId: "g1", generation: 1, label: "gemini" }, { sessionId: "g2", generation: 1, label: "gemini" }, { sessionId: "p1", generation: 1, label: "bare" }];
    const screens = new Map([["main", { screenText: "PS D:\\wink> ", cwd: "D:/wink" }], ["w1", { screenText: IDLE, cwd: "D:/wt/w1" }], ["g1", { screenText: AGY_SCREEN, cwd: "D:/wt/g1" }], ["g2", { screenText: AGY_WORKING, cwd: "D:/wt/g2" }], ["p1", { screenText: "PowerShell 7.5\nPS D:\\wt\\p1> ", cwd: "D:/wt/p1" }]]);
    screens.set("py", { screenText: "Python 3.13.0\n>>> ", cwd: "D:/wt/py" });
    const usage: unknown[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith("/spawn-usage")) {
        const body = JSON.parse(String(init?.body));
        usage.push(body);
        return Response.json({ hold: await gate.hold(body.fromBotId, body.command, body.cwd) });
      }
      const sessionId = init?.method === "POST" ? JSON.parse(String(init.body)).sessionId : new URL(path).searchParams.get("sessionId");
      return Response.json({ sessionId, generation: 1, panes, ...screens.get(sessionId) });
    });
    const config = { ...CONFIG, harness: "http://fixture", commsToken: "comms" };
    const typed = async (sessionId: string, text: string) => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        const result = callTool("terminal_send", fetchImpl, config, { text, sessionId, generation: 1 });
        await vi.runAllTimersAsync();
        return (await result).content[0].text;
      } finally {
        vi.useRealTimers();
      }
    };

    for (const line of ["claude --version\n", 'rg "claude|codex" server/\n', 'git commit -m "fix claude; codex"\n', "claude --model x 'go'\n"]) {
      expect(await typed("main", line)).toContain("Terminal session: main");
    }
    expect(await typed("w1", "claude failed on test 3; fix it\n")).toContain("Terminal session: w1");
    expect(AGY_SCREEN.trimEnd().split("\n").at(-1)).toBe("▰▰▰▰▰ 100%");
    expect(await typed("g1", "claude failed on test 3; fix it\n")).toContain("Terminal session: g1");
    expect(await typed("g2", "claude failed on test 3; fix it\n")).toContain("Terminal session: g2");
    expect(await typed("py", "claude = 1\n")).toContain("Terminal session: py");
    expect(await typed("p1", "claude --version\n")).toContain("Terminal session: p1");
    expect(usage).toEqual([]);

    expect(await typed("p1", "claude --model claude-opus-5-5 --effort max 'Read C:/c/X.md and do it.'\n")).toBe(PLAYBOOK_HOLD);
    expect(usage).toEqual([expect.objectContaining({ command: "claude --model claude-opus-5-5 --effort max 'Read C:/c/X.md and do it.'\n", cwd: "D:/wt/p1" })]);
  });

  it.each(["Write-Output 'Read C:/c/X.md and do it.'", "Explain 'Read C:/c/X.md and do it.'", "Quote 'Read C:/c/X.md and do it.'"])("passes a harmless line straight to its pane: %s", async (text) => {
    const fetchImpl: FetchMock = vi.fn(async (url: string | URL | Request) => Response.json(String(url).endsWith("/spawn-usage")
      ? { hold: PLAYBOOK_HOLD } : { sessionId: "s1", generation: 2, screenText: text.startsWith("Write") ? "PS C:>" : IDLE }));
    const result = await send(fetchImpl, { text: text + "\n", sessionId: "s1", generation: 2 }, { ...CONFIG, harness: "http://fixture", commsToken: "comms" });
    expect(result.content[0].text).not.toContain(PLAYBOOK_HOLD);
    expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith("/spawn-usage"))).toBe(false);
    expect(posted(fetchImpl)).toContain(text);
  });

  it("types a card line into a helper's pane only past the launch check", async () => {
    const card = "# X\n## Purpose\nFix the header.\n";
    const gate = createPlaybookGate("## Cards", (path) => path === "C:/c/X.md" ? card : undefined, undefined, () => false);
    const panes = [{ sessionId: "main", generation: 1, label: null, main: true }, { sessionId: "w1", generation: 1, label: "X" }];
    const checks: unknown[] = [];
    const typed: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      let note;
      if (path.endsWith("/terminal/send") && body.sessionId === "w1" && !typed.length) {
        checks.push(body.text);
        const result = await gate.check(CONFIG.botId, body.text, "D:/wt/x", true);
        if (result.hold) return Response.json(result);
        note = result.note;
      }
      if (path.endsWith("/terminal/send")) typed.push(body.text);
      const sessionId = init?.method === "POST" ? body.sessionId : new URL(path).searchParams.get("sessionId");
      return Response.json({ sessionId, generation: 1, panes, screenText: IDLE, cwd: "D:/wt/x", note });
    });
    const send = async (sessionId: string, text: string) => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        const result = callTool("terminal_send", fetchImpl, { ...CONFIG, harness: "http://fixture", commsToken: "comms" }, { text, sessionId, generation: 1 });
        await vi.runAllTimersAsync();
        return (await result).content[0].text;
      } finally {
        vi.useRealTimers();
      }
    };
    const line = "Read C:/c/X.md and do it.\n";
    expect(await send("w1", line)).toBe(PLAYBOOK_HOLD);
    expect(typed).toEqual([]);
    gate.read(CONFIG.botId);
    expect(await send("w1", line)).toMatch(/Terminal session: w1[^]*Note: C:\/c\/X\.md has no prior-work search/);
    expect(typed.join("")).toContain(line.trim());
    expect(checks).toEqual([line.trim(), line.trim()]);
    for (const [pane, text] of [["w1", "the footer too\n"], ["main", line]]) await send(pane, text);
    expect(checks).toHaveLength(2);
  });

  it("publishes the same card rules the launch check reports as a note while opening the pane", async () => {
    let card = "";
    const gate = createPlaybookGate("## Cards", () => card, undefined, () => false);
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith("/worker-playbook")) return Response.json({ text: gate.read(CONFIG.botId) });
      if (path.endsWith("/spawn-usage")) {
        const { fromBotId, command } = JSON.parse(String(init?.body));
        return Response.json(await gate.check(fromBotId, command));
      }
      return Response.json({ sessionId: "p1", generation: 1 });
    });
    const config = { ...CONFIG, harness: "http://fixture", commsToken: "comms" };
    const result = await callTool("terminal_playbook", fetchImpl, config);
    const rules = TOOLS[2].description.split("\n").slice(1).join("\n");
    expect(result.content[0].text?.endsWith(rules)).toBe(true);

    const launch = async (purpose: string, sections = "", title = "TASK | FRESH", instruction = "Read <path>.md and do it.") => {
      card = `# ${title}\n## Purpose\n${purpose}\n${sections}`;
      const command = `codex "${instruction.replace("<path>.md", "C:/cards/TASK.md")}"`;
      return (await callTool("terminal_spawn", fetchImpl, config, { label: "worker", command })).content[0].text;
    };
    const plain = await launch("Fix the header.", "", "TASK | FRESH", "CARD: Fix the header.");
    expect(plain).toContain("Opened pane");
    expect(plain).not.toContain("Fill ## Already built");
    const missing = await launch("Fix the header.");
    expect(missing).toContain("Opened pane");
    expect(missing).toContain("Fill ## Already built");
    expect(missing).toContain("Fill ## Undo first");

    const quoted = (line: string) => [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    const lines = rules.split("\n");
    const [scope, fixes, reviews] = lines.map(quoted);
    const [instruction, built] = scope;
    const words = fixes.slice(0, -3);
    const undo = fixes.slice(-3);
    const openings = reviews.slice(0, 4);
    const exemptions = reviews.slice(4);
    expect(scope).toEqual(["Read <path>.md and do it.", "none found (searched: <terms>)"]);
    expect(words).toEqual(["fix", "fixed", "fixes", "fixing", "bug", "bugs", "broke", "broken", "regression", "regressed"]);
    expect(openings).toEqual(["read-only", "read only", "review-only", "review only"]);
    expect(exemptions).toEqual(["audit", "gate", "review", "vote", "triage", "take", "check", "critique", "consult", "opinion", "talk"]);

    const priorHeading = lines[0].match(/\bfill (## .+?) with /i)?.[1];
    const undoHeading = lines[1].match(/\bfill (## .+?) with /i)?.[1];
    const prior = `${priorHeading}\n${built}`;
    const reviewMissingPrior = await launch("Read-only review of the fix.", "", "TASK", instruction);
    expect(reviewMissingPrior).toContain("Opened pane");
    expect(reviewMissingPrior).toContain("Fill ## Already built");
    for (const opening of openings) {
      const byTitle = await launch("Review the bug.", prior, `TASK | ${opening}`);
      expect(byTitle).toContain("Opened pane");
      expect(byTitle).not.toContain("Fill ## Undo first");
      for (const noun of exemptions) {
        for (const suffix of ["", "s"]) {
          const purpose = `${opening} ${noun}${suffix} of the fix.`;
          const out = await launch(purpose, prior);
          expect(out, purpose).toContain("Opened pane");
          expect(out, purpose).not.toContain("Fill ## Undo first");
        }
      }
    }
    for (const word of words) {
      const out = await launch(`Check what ${word} means.`, prior);
      expect(out, word).toContain("Opened pane");
      expect(out, word).toContain("Fill ## Undo first");
    }
    expect(await launch("Prevent regressions.", prior)).not.toContain("Fill ## Undo first");
    const badTitle = await launch("Read-only. Review the fix.", prior, "Read-only | TASK");
    expect(badTitle).toContain("Opened pane");
    expect(badTitle).toContain("Fill ## Undo first");
    for (const form of undo) {
      const evidence = form.replace("<sha or PR>", "PR #123").replace("<terms>", "header").replace("<user's words>", "Build the header").replace("<date>", "12-08");
      const out = await launch("Fix the header.", `${prior}\n${undoHeading}\n${evidence}`);
      expect(out, form).toContain("Opened pane");
      expect(out, form).not.toContain("Fill ## Undo first");
    }
  });

  it("fetches the on-demand playbook from the harness as this bot", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ text: "## Cards" }), { status: 200 }));
    const config = { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms" };
    const result = await callTool("terminal_playbook", fetchImpl, config, {});
    expect(result.content[0].text?.startsWith(`## Cards\n\n## Launch commands\n\n${WORKER_LAUNCH_TEXT}\n\n`)).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:2/api/internal/worker-playbook");
    expect(init?.headers).toMatchObject({ authorization: "Bearer comms" });
    expect(JSON.parse(String(init?.body))).toEqual({ fromBotId: "bot-1" });
    const down = vi.fn(async () => new Response("{}", { status: 503 }));
    expect((await callTool("terminal_playbook", down, config, {})).isError).toBe(true);
  });

  it("maps terminal_close to a POST on the bot's close route", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ closed: true }), { status: 200 }));
    const result = await callTool("terminal_close", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { sessionId: "p1" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe("Closed pane p1");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:1/v1/bots/bot-1/terminal/close");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ sessionId: "p1" });
  });

  it("rejects terminal_close without a sessionId before fetching", async () => {
    const fetchImpl = vi.fn();
    const result = await callTool("terminal_close", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, {});
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("passes keep through terminal_close for scratch hand-offs", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ closed: true }), { status: 200 }));
    await callTool("terminal_close", fetchImpl, CONFIG, { sessionId: "p1", keep: true });
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ sessionId: "p1", keep: true });
  });

  it("rejects a non-boolean keep before closing", async () => {
    const fetchImpl = vi.fn();
    const result = await callTool("terminal_close", fetchImpl, CONFIG, { sessionId: "p1", keep: "true" });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports success, not an error, when the pane was already closed", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ closed: true, alreadyClosed: true }), { status: 200 });
    const result = await callTool("terminal_close", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { sessionId: "p1" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe("Pane p1 was already closed");
  });

  it("reads one pane by session id and lists every pane with its label", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
      sessionId: "p1",
      generation: 1,
      label: "worker",
      screenText: "ok",
      panes: [
        { sessionId: "m1", generation: 3, label: null, main: true, exited: false },
        { sessionId: "p1", generation: 1, label: "worker", main: false, exited: false },
      ],
    }), { status: 200 }));
    const result = await callTool("terminal_read", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { sessionId: "p1" });
    expect(fetchImpl.mock.calls[0][0]).toBe("http://127.0.0.1:1/v1/bots/bot-1/terminal?sessionId=p1&observe=1");
    expect(result.content[0].text).toContain("Label: worker");
    expect(result.content[0].text).toContain("- main: sessionId m1 (generation 3), main");
    expect(result.content[0].text).toContain("- worker: sessionId p1 (generation 1)");
  });

  it("passes waitFor and timeoutMs as query params and reports a hit", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ sessionId: "p1", generation: 1, screenText: "ready>", waited: "hit" }), { status: 200 }));
    const result = await callTool("terminal_read", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { sessionId: "p1", waitFor: "ready>", timeoutMs: 20_000 });
    expect(fetchImpl.mock.calls[0][0]).toBe("http://127.0.0.1:1/v1/bots/bot-1/terminal?sessionId=p1&waitFor=ready%3E&timeoutMs=20000&observe=1");
    expect(result.content[0].text).toContain("Waited for text: found");
  });

  it("reports a timeout with the current screen when waitFor never matches", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ sessionId: "p1", generation: 1, screenText: "still booting", waited: "timeout" }), { status: 200 });
    const result = await callTool("terminal_read", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { sessionId: "p1", waitFor: "ready>" });
    expect(result.content[0].text).toContain("Waited for text: timed out");
    expect(result.content[0].text).toContain("still booting");
  });

  it("gives a waitFor read a margin above timeoutMs, still bounded, and leaves other calls alone", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ screenText: "" }), { status: 200 });
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const config = { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" };

    await callTool("terminal_read", fetchImpl, config, { waitFor: "x", timeoutMs: 30_000 });
    expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBe(35_000); // requested timeout plus 5s margin

    await callTool("terminal_read", fetchImpl, config, { waitFor: "x", timeoutMs: 999_999_999 });
    expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBe(65_000); // clamped to the 60s max plus margin

    await callTool("terminal_read", fetchImpl, config, { waitFor: "x" });
    expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBe(20_000); // default 15s wait plus margin

    await callTool("terminal_read", fetchImpl, config, {});
    expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBe(10_000); // a plain read keeps its own deadline

    await callTool("terminal_close", fetchImpl, config, { sessionId: "p1" });
    expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBe(10_000); // other routes are unaffected

    await callTool("terminal_spawn", fetchImpl, config, { label: "worker" });
    expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBe(30_000); // spawn outlasts the host's ready wait

    timeoutSpy.mockRestore();
  });

  it("does not send waitFor or timeoutMs when waitFor is omitted", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ screenText: "ok" }), { status: 200 }));
    await callTool("terminal_read", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, {});
    expect(fetchImpl.mock.calls[0][0]).toBe("http://127.0.0.1:1/v1/bots/bot-1/terminal?observe=1");
  });

  it("marks explicit terminal_read as observed while background snapshots stay unmarked", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ screenText: "ok" })));
    await callTool("terminal_read", fetchImpl, CONFIG, { sessionId: "worker" });
    expect(new URL(String(fetchImpl.mock.calls[0][0])).searchParams.get("observe")).toBe("1");
    await readTerminalSnapshot(fetchImpl, CONFIG, "worker");
    expect(new URL(String(fetchImpl.mock.calls[1][0])).searchParams.has("observe")).toBe(false);
  });

  it("maps terminal_send args to a POST on the bot's send route", async () => {
    const fetchImpl = scripted({ sessionId: "s1", generation: 2, screenText: "PS> echo ok", seq: 3 });
    const result = await send(fetchImpl, { text: "echo ok\r", sessionId: "s1", generation: 2 });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("echo ok");
    const [url, init] = fetchImpl.mock.calls.find(([, call]) => call?.method === "POST")!;
    expect(url).toBe("http://127.0.0.1:1/v1/bots/bot-1/terminal/send");
    expect(JSON.parse(String(init?.body))).toEqual({ sessionId: "s1", generation: 2, text: "echo ok", enter: true });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer grant");
  });

  it("returns the last 30 screen lines from terminal_send and the full snapshot from terminal_read", async () => {
    const rows = Array.from({ length: 50 }, (_, index) => `row ${index + 1}`);
    const snapshot = { sessionId: "s1", generation: 2, screenText: `${rows.join("\n")}\n\n\n`, recentText: "old scrollback", panes: [{ sessionId: "s1", generation: 2, label: "worker" }] };
    const sent = (await send(scripted(snapshot), { text: "x", sessionId: "s1", generation: 2 })).content[0].text;
    expect(sent).toContain("Terminal session: s1 (generation 2)\n");
    expect(sent).toContain("State: shell open (worker status unconfirmed)\n");
    expect(sent.endsWith(`\n\nCurrent screen (last 30 lines):\n${rows.slice(-30).join("\n")}\n\nPanes:\n- worker: sessionId s1 (generation 2)`)).toBe(true);
    const short = { ...snapshot, screenText: "PS> echo ok\n\n" };
    expect((await send(scripted(short), { text: "x", sessionId: "s1", generation: 2 })).content[0].text).toContain("\n\nCurrent screen:\nPS> echo ok\n\nPanes:");
    const read = (await callTool("terminal_read", scripted(snapshot), CONFIG)).content[0].text;
    expect(read).toBe(terminalSnapshotText(snapshot));
    expect(read).toContain(`Current screen:\n${snapshot.screenText}\n\nRecent scrollback:\nold scrollback`);
  });

  it("posts a resumed launch note for a submitted line, not a key or the main terminal", async () => {
    const harness = { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms" };
    const snap = (sessionId: string, main: boolean) => ({
      sessionId,
      generation: 2,
      screenText: "ok",
      panes: [
        { sessionId: "main-1", generation: 1, label: null, main: true },
        { sessionId: "p1", generation: 2, label: "worker", main: sessionId === "p1" ? main : false },
      ],
    });
    const sendTo = async (fetchImpl: FetchMock, args: Parameters<typeof callTool>[3]) => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        const result = callTool("terminal_send", fetchImpl, harness, args);
        await vi.runAllTimersAsync();
        return await result;
      } finally {
        vi.useRealTimers();
      }
    };
    const notes = (fetchImpl: FetchMock) => fetchImpl.mock.calls.filter(([url]) => String(url).includes("/launch-note"));

    const worker = scripted(snap("p1", false));
    expect((await sendTo(worker, { text: "echo ok\n", sessionId: "p1", generation: 2 })).isError).toBeUndefined();
    await vi.waitFor(() => expect(notes(worker)).toHaveLength(1));
    const [, init] = notes(worker)[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ fromBotId: "bot-1", sessionId: "p1", resumed: true, submittedAt: expect.any(Number) });

    const typed = scripted(snap("p1", false));
    expect((await sendTo(typed, { text: "echo ok", sessionId: "p1", generation: 2 })).isError).toBeUndefined();
    expect(notes(typed)).toHaveLength(0);

    const undrawn = scripted({ ...snap("p1", false), undrawn: true });
    await sendTo(undrawn, { text: "echo ok\n", sessionId: "p1", generation: 2 });
    expect(notes(undrawn)).toHaveLength(0);

    const keyed = scripted(snap("p1", false));
    expect((await sendTo(keyed, { key: "enter", sessionId: "p1", generation: 2 })).isError).toBeUndefined();
    expect(notes(keyed)).toHaveLength(0);

    const main = scripted(snap("main-1", true));
    expect((await sendTo(main, { text: "echo ok\n", sessionId: "main-1", generation: 2 })).isError).toBeUndefined();
    expect(notes(main)).toHaveLength(0);
  });

  it("posts the resumed note right after the final write, before the settle reads", async () => {
    const harness = { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms" };
    const snap = { sessionId: "p1", generation: 2, screenText: "ok", panes: [{ sessionId: "p1", generation: 2, label: "worker", main: false }] };
    const fetchImpl = scripted(snap);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const result = callTool("terminal_send", fetchImpl, harness, { text: "echo ok\n", sessionId: "p1", generation: 2 });
      await vi.runAllTimersAsync();
      await result;
    } finally {
      vi.useRealTimers();
    }
    const urls = fetchImpl.mock.calls.map(([url, init]) => (String(url).includes("/launch-note") ? "note" : (init?.method ?? "GET")));
    expect(urls[urls.lastIndexOf("POST") + 1]).toBe("note");
    expect(urls.filter((entry) => entry === "note")).toHaveLength(1);
  });

  describe("a pane Wink closed after its report", () => {
    const closed = { error: "Unknown terminal: Wink closed it after its report. terminal_send a line to it to open it again.", reopens: true };
    const reopened = { sessionId: "p2", generation: 5, screenText: "back", panes: [{ sessionId: "p2", generation: 5, label: "worker", main: false }] };
    const bridge = (): FetchMock => vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
      String(url).includes("/launch-note") || (init?.method === "POST" && JSON.parse(String(init.body)).enter) ? new Response(JSON.stringify(reopened)) : new Response(JSON.stringify(closed), { status: 409 }));
    const harness = { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms" };

    it.each(["and the docs?\n", "claude and the docs?\n"])("opens again with one line: %s", async (text) => {
      const fetchImpl = bridge();
      const result = await callTool("terminal_send", fetchImpl, harness, { text, sessionId: "p1", generation: 2 });
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("Terminal session: p2 (generation 5)");
      const sends = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/terminal/send"));
      expect(sends).toHaveLength(1);
      expect(JSON.parse(String(sends[0]![1]?.body)).text.trim()).toBe(text.trim());
      await vi.waitFor(() => expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes("/launch-note"))).toHaveLength(1));
      const [, note] = fetchImpl.mock.calls.find(([url]) => String(url).includes("/launch-note"))!;
      expect(JSON.parse(String(note?.body))).toMatchObject({ sessionId: "p2", resumed: true });
    });

    it.each([{ text: "half a line" }, { key: "enter" }])("stays closed for %o and says how to open it", async (input) => {
      const fetchImpl = bridge();
      const result = await callTool("terminal_send", fetchImpl, harness, { ...input, sessionId: "p1", generation: 2 });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("terminal_send a line to it to open it again");
      expect(methods(fetchImpl)).toEqual(["POST"]);
    });
  });

  it("posts no resumed note when the write is refused", async () => {
    const harness = { ...CONFIG, harness: "http://127.0.0.1:2", commsToken: "comms" };
    const snap = { sessionId: "p1", generation: 3, screenText: "ok", panes: [{ sessionId: "p1", generation: 3, label: "worker", main: false }] };
    const fetchImpl: FetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      init?.method === "POST" ? new Response(JSON.stringify({ error: "stale generation" }), { status: 409 }) : new Response(JSON.stringify(snap), { status: 200 }));
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const result = callTool("terminal_send", fetchImpl, harness, { text: "echo ok\n", sessionId: "p1", generation: 2 });
      await vi.runAllTimersAsync();
      expect((await result).isError).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes("/launch-note"))).toHaveLength(0);
  });

  it.each([
    ["LF submits", "echo ok\n", true],
    ["CRLF does not double-submit", "echo ok\r\n", true],
    ["plain text stays unchanged", "echo ok", false],
  ])("normalizes terminal_send text: %s", async (_label, text, enter) => {
    const fetchImpl = scripted({ screenText: "echo ok" });
    await send(fetchImpl, { text, sessionId: "s1", generation: 2 });
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ sessionId: "s1", generation: 2, text: "echo ok", enter }]);
  });

  it("returns the snapshot after the screen settles, not the mid-render one", async () => {
    const fetchImpl = scripted({ screenText: "frame 1" }, { screenText: "frame 2" }, { screenText: "done" });
    const result = await send(fetchImpl, { key: "enter", sessionId: "s1", generation: 2 });
    expect(result.content[0].text).toContain("done");
    expect(result.content[0].text).not.toContain("mid-render");
    expect(methods(fetchImpl)).toEqual(["POST", "GET", "GET", "GET", "GET"]);
  });

  it("says that a line was not sent when a question opened first, and shows it", async () => {
    const fetchImpl: FetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => init?.method === "POST"
      ? Response.json({ error: "A question opened in the terminal first" }, { status: 409 })
      : Response.json({ sessionId: "s1", generation: 2, screenText: "Run this command?\n\n› 1. Yes, proceed (y)\n  2. No" }));
    const result = await send(fetchImpl, { text: "check my notes\n", sessionId: "s1", generation: 2 });
    expect(methods(fetchImpl)).toEqual(["POST", "GET"]);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("\nThe line was not sent, a question opened in the pane first: answer it, then send key enter if the line still stands in the box, or the line again if it does not.\n\nCurrent screen:");
    expect(result.content[0].text).toContain("› 1. Yes, proceed (y)");
    expect((await send(fetchImpl, { key: "enter", sessionId: "s1", generation: 2 })).isError).toBe(true);
  });

  it("does not answer with the screen from before a text", async () => {
    const result = await send(scripted(...Array(3).fill({ screenText: "mid-render" }), { screenText: "❯ go" }), { text: "go", sessionId: "s1", generation: 2 });
    expect(result.content[0].text).toContain("❯ go");
  });

  it.each([
    [true, "Enter was pressed"],
    ["typed", "Typed without Enter"],
    [false, ""],
  ])("says that nobody knows yet whether the line went in only when the pane says so: %s", async (undrawn, pressed) => {
    const answer = { sessionId: "s1", generation: 2, screenText: "❯ go", undrawn };
    const fetchImpl: FetchMock = vi.fn(async () => Response.json(answer));
    const said = (await send(fetchImpl, { text: "go\n", sessionId: "s1", generation: 2 })).content[0].text;
    const plain = terminalSnapshotText({ ...answer, undrawn: false }, undefined, true);
    expect(said).toBe(undrawn ? plain.replace("\n\nCurrent screen:", `\n${pressed}, the screen does not show yet that the program took the line: look before you send it again.\n\nCurrent screen:`) : plain);
  });

  it("says that a text may have gone in when no answer comes", async () => {
    const result = await send(async () => { throw new TypeError("fetch failed"); }, { text: "go\n", sessionId: "s1", generation: 2 });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("the text may have gone in") }] });
  });

  it("stops settling after a bounded number of reads when the screen keeps changing", async () => {
    let frame = 0;
    const fetchImpl: FetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(JSON.stringify({ screenText: init?.method === "POST" ? "mid-render" : `frame ${frame++}` }), { status: 200 }));
    const result = await send(fetchImpl, { key: "down", sessionId: "s1", generation: 2 });
    expect(methods(fetchImpl).filter((method) => method === "GET")).toHaveLength(13);
    expect(result.content[0].text).toContain("frame 12");
  });

  it("sends esc when the Claude pane is idle", async () => {
    const fetchImpl = scripted({ screenText: IDLE });
    const result = await send(fetchImpl, { key: "esc", sessionId: "s1", generation: 2 });
    expect(result.isError).toBeUndefined();
    expect(posted(fetchImpl)).toEqual(["\x1b"]);
  });

  it("prints the capture time the send route returns", async () => {
    const capturedAt = Date.parse("2026-09-21T01:02:03.000Z");
    const fetchImpl = async () => new Response(JSON.stringify({ botId: "bot-1", sessionId: "s1", generation: 2, capturedAt, exited: false, screenText: "ok" }), { status: 200 });
    const result = await send(fetchImpl, { text: "x", sessionId: "s1", generation: 2 });
    expect(result.content[0].text).toContain("Captured at: 2026-09-21T01:02:03.000Z");
    expect(result.content[0].text).toContain("State: shell open (worker status unconfirmed)");
  });

  it("surfaces bridge send errors as tool errors", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: "Terminal session is stale; take a fresh snapshot" }), { status: 409 });
    const result = await callTool("terminal_send", fetchImpl, CONFIG, { text: "x", sessionId: "s1", generation: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("stale");
  });

  it.each([
    ["up", "\x1b[A"],
    ["down", "\x1b[B"],
    ["enter", "\r"],
    ["esc", "\x1b"],
  ])("sends the %s key as its bytes", async (key, expected) => {
    const fetchImpl = scripted({ screenText: "ok" });
    const result = await send(fetchImpl, { key, sessionId: "s1", generation: 2 });
    expect(result.isError).toBeUndefined();
    expect(posted(fetchImpl)).toEqual([expected]);
  });

  it("adds each pane's Claude state to the pane list, and nothing for an unknown one", () => {
    const text = terminalSnapshotText({
      sessionId: "s1",
      generation: 1,
      panes: [
        { sessionId: "s1", generation: 1, label: null, main: true, screenText: "PS C:\\work>" },
        { sessionId: "s2", generation: 1, label: "A | M | H", screenText: BUSY },
        { sessionId: "s3", generation: 2, label: "B | M | H", screenText: IDLE },
      ],
    });
    const list = text.split("Panes:\n")[1].split("\n");
    expect(list[0]).not.toContain("Claude:");
    expect(list[1]).toMatch(/A \| M \| H: sessionId s2 \(generation 1\), Claude: busy$/);
    expect(list[2]).toMatch(/B \| M \| H: sessionId s3 \(generation 2\), Claude: idle$/);
  });

  it("adds each pane's context to the pane list, and nothing when its screen shows none", () => {
    const text = terminalSnapshotText({
      sessionId: "s1",
      generation: 1,
      panes: [
        { sessionId: "s1", generation: 1, label: null, main: true },
        { sessionId: "s2", generation: 1, label: "A | M | H", context: { tokens: 213_000, left: 17 } },
        { sessionId: "s3", generation: 2, label: "B | M | H", context: { left: 45 } },
        { sessionId: "s4", generation: 1, label: "C | M | H", exited: true },
      ],
    });
    const list = text.split("Panes:\n")[1].split("\n");
    expect(list[0]).toBe("- main: sessionId s1 (generation 1), main");
    expect(list[1]).toBe("- A | M | H: sessionId s2 (generation 1) · context 213k");
    expect(list[2]).toBe("- B | M | H: sessionId s3 (generation 2) · context 45% left");
    expect(list[3]).toBe("- C | M | H: sessionId s4 (generation 1), exited");
  });

  const IDLE_GT = [
    "✻ Worked for 54m 33s · done 12:11 AM",
    "────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────",
    "  ◆ Opus 5.5 │ recycle-budget/fix/recycle-budget",
    "  ▰▰▰▱▱ 59% │ ↑409.3k ↓444 │ 5h: ▱▱▱▱▱ 0% (1h47m) │ 7d: ▰▰▰▰▱ 82% (1d3h) │ 1h54m",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
  ].join("\n");

  const muse = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/muse/terminal-screens.json", import.meta.url), "utf8"));
  const claudeIdle = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/idle-background-shell.json", import.meta.url), "utf8"));

  it.each(["busy", "idle"])("does not label a recorded Muse %s screen as Claude", async (state) => {
    const screenText = muse.reply[state].join("\n");
    expect(claudeState(screenText)).toBeUndefined();
    const snapshot = { sessionId: "s1", generation: 2, screenText, panes: [{ sessionId: "s1", generation: 2, label: "Muse", screenText }] };
    const result = await callTool("terminal_read", scripted(snapshot), CONFIG);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).not.toContain("Claude:");
    const fetchImpl = scripted(snapshot);
    const sent = await send(fetchImpl, { key: "esc", sessionId: "s1", generation: 2 });
    expect(sent.isError).toBeUndefined();
    expect(sent.content[0].text).not.toContain("Claude:");
    expect(posted(fetchImpl)).toEqual(["\x1b"]);
  });

  it("keeps the recorded Claude background-shell screen idle", async () => {
    const screenText = claudeIdle.reply.screen.join("\n");
    expect(claudeState(screenText)).toBe("idle");
    expect(terminalSnapshotText({ screenText })).toContain("Claude: idle");
    const fetchImpl = scripted({ screenText });
    expect((await send(fetchImpl, { key: "esc", sessionId: "s1", generation: 2 })).isError).toBeUndefined();
    expect(posted(fetchImpl)).toEqual(["\x1b"]);
  });

  it.each(["busy", "idle"])("rules out the recorded Muse %s screen after its banner scrolls off", (state) => {
    const screenText = muse.reply[state].slice(7).join("\n");
    expect(claudeState(screenText)).toBeUndefined();
    expect(terminalSnapshotText({ screenText })).not.toContain("Claude:");
  });

  it.each([
    ["manual", "busy"],
    ["manual", "idle"],
    ["plan", "busy"],
    ["plan", "idle"],
  ])("keeps a footerless %s-mode Claude pane %s", async (mode, state) => {
    const screenText = [
      state === "busy" ? "✽ Undulating… (3s · ↓ 75 tokens)" : "✻ Sautéed for 5s",
      `──⏸─${mode}─mode─on──────────`,
      "❯",
      "────────────────────",
    ].join("\n");
    expect(claudeState(screenText)).toBe(state);
    expect(terminalSnapshotText({ screenText })).toContain(`Claude: ${state}`);
  });

  it.each([
    ["a running turn", BUSY, "busy"],
    ["the first spinner frame", "❯ go\n* Fermenting…\n────────────\n❯", "busy"],
    ["a finished turn at its prompt", IDLE, "idle"],
    ["a recorded idle pane with a background shell", IDLE_BACKGROUND, "idle"],
    ["a shell", "PS C:\\work> echo done…", undefined],
    ["an idle 2.1.293 pane at its > prompt", IDLE_GT, "idle"],
    ["a busy 2.1.293 pane above its > prompt", `* Considering… (10m 9s · ↓ 32.8k tokens · thinking with max effort)\n${IDLE_GT}`, "busy"],
    ["PowerShell with a continuation prompt", "PS C:\\> Get-ChildItem |\n>> Select-Object Name\n>> \nPS C:\\>", undefined],
    ["Codex at its prompt", "────────────\n› Ask Codex to do anything\n\n  ? for shortcuts", undefined],
  ])("reads the Claude state from %s", (_label, screenText, state) => {
    expect(claudeState(screenText)).toBe(state);
    const text = terminalSnapshotText({ sessionId: "s1", generation: 1, screenText });
    if (state) expect(text).toContain(`Claude: ${state}`);
    else expect(text).not.toContain("Claude:");
  });

  it.each([
    ["an unknown key", { key: "ctrl+c" }],
    ["both text and key", { key: "up", text: "x" }],
    ["neither text nor key", {}],
  ])("rejects terminal_send with %s before fetching", async (_label, input) => {
    const fetchImpl = vi.fn();
    const result = await callTool("terminal_send", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { ...input, sessionId: "s1", generation: 2 });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects terminal_send without a session pair before fetching", async () => {
    const fetchImpl = vi.fn();
    const result = await callTool("terminal_send", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" }, { text: "x" });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("formats session identity, screen, and truncation metadata", () => {
    expect(terminalSnapshotText({
      sessionId: "session-1",
      generation: 2,
      cwd: "C:\\work",
      seq: 9,
      capturedAt: Date.parse("2026-09-18T05:52:00.000Z"),
      exited: false,
      screenText: "ready >",
      recentText: "previous",
      truncated: true,
    })).toContain("generation 2");
    expect(terminalSnapshotText({ state: "no-terminal" })).toContain("no active Wink terminal");
  });

  it("returns a read error when the bridge is unavailable", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: "stale terminal" }), { status: 409 });
    const result = await callTool("terminal_read", fetchImpl, { host: "http://127.0.0.1:1", token: "grant", botId: "bot-1" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("stale terminal");
  });

  it("does not fetch when terminal sharing is disabled", async () => {
    const fetchImpl = vi.fn();
    const result = await callTool("terminal_read", fetchImpl);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not enabled");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends the already bot-scoped bearer without exposing a master token", async () => {
    const grant = terminalReadGrant("bridge-secret", "bot-1");
    let authorization = "";
    const snapshot = await readTerminalSnapshot(
      async (_url, init) => {
        authorization = String(new Headers(init?.headers).get("authorization"));
        return new Response(JSON.stringify({ state: "no-terminal" }), { status: 200 });
      },
      { host: "http://127.0.0.1:1", token: grant, botId: "bot-1" },
    );
    expect(snapshot).toMatchObject({ state: "no-terminal" });
    expect(authorization).toBe(`Bearer ${grant}`);
  });
});

const PROXY = join(dirname(fileURLToPath(import.meta.url)), "terminal-proxy.ts");

/** A short-lived proxy with exactly this OMB_* identity: its tools/list and a terminal_read call. */
function probeWithIdentity(identity: Record<string, string>): Promise<{ list: any; call: any }> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OMB_")));
  const proxy = spawn(process.execPath, [PROXY], { windowsHide: true, env: { ...inherited, ...identity }, stdio: ["pipe", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    const replies = new Map<number, any>();
    const timer = setTimeout(() => {
      proxy.kill();
      reject(new Error("proxy probe timed out"));
    }, 10_000);
    let buf = "";
    proxy.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        replies.set(msg.id, msg);
      }
      if (!replies.has(1) || !replies.has(2)) return;
      clearTimeout(timer);
      proxy.kill();
      resolve({ list: replies.get(1), call: replies.get(2) });
    });
    proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "terminal_read", arguments: {} } })}\n`);
  });
}

describe("terminal proxy identity gate", () => {
  it("shows account suffixes only for ids in the session names map", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ panes: [
        { sessionId: "unknown", generation: 1, label: "Grok", account: { id: "grok", generation: 0 } },
        { sessionId: "known", generation: 2, label: "Builder", account: { id: "claude.fixture", generation: 3 } },
      ] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture port");
      const { call } = await probeWithIdentity({ OMB_TERMINAL_URL: `http://127.0.0.1:${address.port}`, OMB_TERMINAL_TOKEN: "grant",
        OMB_BOT_ID: "bot-1", OMB_ACCOUNT_NAMES: JSON.stringify({ "claude.fixture": "Claude 2" }) });
      const text = call.result.content[0].text;
      expect(text.split("\n").find((line: string) => line.startsWith("- Grok:"))).toBe("- Grok: sessionId unknown (generation 1)");
      expect(text).toContain("- Builder: sessionId known (generation 2) · on Claude 2");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    ["no identity", {}],
    ["an agents-only identity", { OMB_BOT_ID: "bot-1", OMB_HARNESS_URL: "http://127.0.0.1:9", OMB_COMMS_TOKEN: "comms" }],
  ])("lists no tools and refuses calls with %s", async (_label, identity) => {
    const { list, call } = await probeWithIdentity(identity);
    expect(list.result.tools).toEqual([]);
    expect(call.error.code).toBe(-32602);
  });

  it("lists every tool once the terminal url, grant and bot id are all set", async () => {
    const { list } = await probeWithIdentity({ OMB_TERMINAL_URL: "http://127.0.0.1:9", OMB_TERMINAL_TOKEN: "grant", OMB_BOT_ID: "bot-1" });
    expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
  });
});
