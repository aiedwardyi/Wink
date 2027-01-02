// Blind end-to-end tests for group working-sign behavior across host PC, member PC, and phone:
// While a bot still works on what somebody asked it in a group, everybody in the group sees that it works,
// from the ask to its last line, on the host's PC, a member's PC and the phone. A first line like "I'll check"
// does not end it. When it is really done, failed or stopped, the sign goes off at once and never stays.
// Nobody gets a line twice, and a reply stays tied to its question.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// @ts-expect-error -- this module has no types
import { createTerminalBridge } from "../../electron/terminal-bridge.mjs";
import { createTerminalHost, type TerminalHost } from "../../electron/terminal-host.mjs";
// @ts-expect-error -- its types leave this one out
import { readMailboxSecret } from "../../electron/terminal-mailbox.mjs";
// @ts-expect-error -- this module has no types
import { resolveWorkerLaunch } from "../../electron/terminal-worker.mjs";
import type { VisitorFrame, VisitorLine } from "../../shared/visitors.ts";
import { retryingBusy } from "../atomic.ts";
import { httpsRequest } from "../phone-relay/https.ts";
import { loopbackLookup } from "../phone-relay/testing/fake-relay.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { harnessFetch, harnessToken, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { openSse, type SseRecorder } from "../testing/sse.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const SERVER_DIR = join(import.meta.dirname, "..");
const ROOT_DIR = join(SERVER_DIR, "..");
const TESTING_DIR = join(SERVER_DIR, "testing");
const FAKE_CLAUDE = join(TESTING_DIR, "fake-claude-cli.ts");
const FAKE_CODEX = join(TESTING_DIR, "fake-codex-app-server.ts");
const TEAM_ROOM_HOOK = new URL("../testing/team-room-hook.ts", import.meta.url).href;

// Preloaded hook that records every Claude and Codex sendTurn (including terminal MCP integrations).
const CAPTURE_HOOK_SRC = `
import { appendFileSync } from "node:fs";
import { ClaudeDriver } from ${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "claude.ts")).href)};
import { CodexDriver } from ${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "codex.ts")).href)};
const log = process.env.GROUP_SIGN_LOG;
const write = (entry) => appendFileSync(log, JSON.stringify(entry, (_k, v) => (typeof v === "function" || v instanceof AbortSignal ? undefined : v)) + "\\n");
for (const Driver of [ClaudeDriver, CodexDriver]) {
  const create = Driver.create.bind(Driver);
  Driver.create = async (input) => {
    const instance = await create(input);
    const sendTurn = instance.adapter.sendTurn.bind(instance.adapter);
    instance.adapter.sendTurn = (turn) => {
      write({ kind: "sendTurn", driver: instance.driverKind, instance: instance.instanceId, input: { ...turn, trace: undefined } });
      return sendTurn(turn);
    };
    return instance;
  };
}
`;
const CAPTURE_HOOK = "data:text/javascript," + encodeURIComponent(CAPTURE_HOOK_SRC);

// Event-driven helper child process: receives IPC commands to send a mailbox report or exit with a code.
const HELPER_CHILD = `
const env = process.env;
const headers = (extra = {}) => ({
  authorization: "Bearer " + env.ORBIT_MSG_AUTH,
  "content-type": "application/json",
  "x-orbit-pane": env.ORBIT_PANE,
  "x-orbit-bot": env.ORBIT_BOT,
  "x-orbit-teacher": env.ORBIT_TEACHER,
  ...extra,
});
async function sendReceipt(run, event, code) {
  if (!run) return;
  const body = JSON.stringify(code === undefined ? { run, event } : { run, event, code });
  const res = await fetch(env.ORBIT_URL + "/api/mailbox", { method: "POST", headers: headers({ "x-orbit-helper": "1" }), body });
  if (!res.ok) throw new Error("helper receipt " + event + " HTTP " + res.status + ": " + await res.text());
}
process.on("message", async (msg) => {
  try {
    if (msg.type === "start") {
      await sendReceipt(msg.run, "start");
      process.send?.({ type: "started" });
      return;
    }
    if (msg.type === "report") {
      const body = JSON.stringify({ text: msg.text, messageId: crypto.randomUUID(), kind: "report" });
      const res = await fetch(env.ORBIT_URL + "/api/mailbox", { method: "POST", headers: headers(), body });
      if (!res.ok) throw new Error("report HTTP " + res.status + ": " + await res.text());
      await sendReceipt(msg.run, "exit", msg.code ?? 0);
      process.exitCode = msg.code ?? 0;
      process.disconnect();
      return;
    }
    if (msg.type === "fail") {
      await sendReceipt(msg.run, "exit", msg.code ?? 1);
      process.exitCode = msg.code ?? 1;
      process.disconnect();
      return;
    }
  } catch (err) {
    process.stderr.write(String(err) + "\\n");
    process.exitCode = 2;
    process.disconnect();
  }
});
`;

interface HelperTerminal {
  access: { url: string; token: string };
  waitStarted(paneId: string): Promise<void>;
  report(paneId: string, text: string): Promise<void>;
  fail(paneId: string, code?: number): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
}

/** Realistic terminal bridge for a test PC: supports Windows helperRun receipts, launch notes, and real pty exit events. */
async function createTestTerminal(home: string, url: string): Promise<HelperTerminal> {
  type PaneEntry = {
    child: ChildProcess;
    exitListeners: Array<(ev: { exitCode: number }) => void>;
    run?: string;
    started: Promise<void>;
    markStarted: () => void;
  };
  const panes = new Map<string, PaneEntry>();
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const mailbox = async () => ({ url, token: await readMailboxSecret(join(home, "user-data")) });

  const extractRun = (written: string): string | undefined => {
    const encoded = /-EncodedCommand\s+([A-Za-z0-9+/=]+)/.exec(written)?.[1];
    if (!encoded) return undefined;
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    return /run\s*=\s*'([a-f0-9-]{36})'/.exec(script)?.[1];
  };

  const makeHost = (): TerminalHost =>
    createTerminalHost({
      authorize() {},
      owner: () => owner,
      resolveCwd: async () => home,
      mailbox,
      env: { PATH: process.env.PATH ?? "", PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD", SHELL: "/bin/sh" },
      platform: process.platform,
      setPriority() {},
      workerLaunch: async (input: object) => resolveWorkerLaunch({ url, token: await harnessToken(url) }, bridge.credentials(), input),
      loadPty: () => ({
        spawn(_shell: string, _args: string[], { env }: { env: Record<string, string> }) {
          const child = spawn(process.execPath, ["-e", HELPER_CHILD], {
            cwd: home,
            windowsHide: true,
            env,
            stdio: ["ignore", "ignore", "pipe", "ipc"],
          });
          const exitListeners: Array<(ev: { exitCode: number }) => void> = [];
          let markStarted = () => {};
          const started = new Promise<void>((resolve) => {
            markStarted = resolve;
          });
          const entry: PaneEntry = { child, exitListeners, started, markStarted };
          panes.set(env.ORBIT_PANE!, entry);
          child.on("message", (msg: { type?: string }) => {
            if (msg?.type === "started") entry.markStarted();
          });
          child.once("exit", (code) => {
            entry.markStarted();
            for (const listener of [...exitListeners]) listener({ exitCode: code ?? 0 });
          });
          return {
            onData() {},
            onExit(cb: (ev: { exitCode: number }) => void) {
              exitListeners.push(cb);
              return { dispose() {} };
            },
            write(data: string) {
              const run = extractRun(data);
              if (run && !entry.run) {
                entry.run = run;
                if (child.connected) child.send({ type: "start", run });
              } else if (!entry.run) {
                entry.markStarted();
              }
            },
            resize() {},
            kill() {
              if (child.exitCode === null) child.kill();
            },
          };
        },
      }),
    } as never);

  let host = makeHost();
  let bridge = createTerminalBridge({ host });
  const api: HelperTerminal = {
    access: await bridge.start(),
    async waitStarted(paneId: string) {
      const entry = panes.get(paneId);
      if (entry) await entry.started;
    },
    async report(paneId: string, text: string) {
      const entry = panes.get(paneId);
      if (!entry) throw new Error(`unknown pane ${paneId}`);
      if (entry.child.exitCode !== null) return;
      const exited = once(entry.child, "exit");
      entry.child.send({ type: "report", text, run: entry.run, code: 0 });
      const [code] = (await exited) as [number | null];
      if (code !== 0) throw new Error(`helper report failed with code ${code}`);
    },
    async fail(paneId: string, code = 1) {
      const entry = panes.get(paneId);
      if (!entry) throw new Error(`unknown pane ${paneId}`);
      if (entry.child.exitCode !== null) return;
      const exited = once(entry.child, "exit");
      entry.child.send({ type: "fail", run: entry.run, code });
      await exited;
    },
    async restart() {
      for (const { child } of panes.values()) if (child.exitCode === null) child.kill();
      panes.clear();
      await bridge.close();
      await host.dispose();
      host = makeHost();
      bridge = createTerminalBridge({ host });
      api.access = await bridge.start();
    },
    async close() {
      for (const { child } of panes.values()) if (child.exitCode === null) child.kill();
      panes.clear();
      await host.dispose();
      await bridge.close();
    },
  };
  return api;
}

const poll = <T>(fn: () => T | Promise<T>, timeout = 25_000, label?: string) => ({
  toBe: (want: T) => vi.waitFor(async () => expect(await fn(), label).toBe(want), { timeout, interval: 50 }),
});

type TurnLog = {
  driver: string;
  instance: string;
  input: {
    threadId: string;
    text: string;
    integrations?: {
      terminal?: { env: Record<string, string> };
      agents?: { env: Record<string, string> };
    };
  };
};

type HostMessage = {
  id: string;
  role: string;
  kind: string;
  text?: string;
  roomEntryId?: string;
  turnLineId?: string;
  replyToId?: string;
  askEnd?: string;
  from?: { botId: string; name: string };
  author?: { kind: string; id: string; name: string; owner?: string };
};

type HostGroup = {
  id: string;
  threadId: string;
  working?: boolean;
  busyBotId?: string | null;
  replying?: Array<{ id: string; slot: string }>;
  waitingBotIds?: string[];
  helpers?: Array<{ id: string; botId: string; state: string }>;
  room?: {
    working?: Array<{ id: string; since: number; askId?: string }>;
    teamBots?: Array<{ id: string; name: string; owner: string }>;
    people?: Array<{ id: string; name: string }>;
  };
  messages: HostMessage[];
};

type JoinedEntry = {
  seq: number;
  id: string;
  text: string;
  replyToId?: string;
  turnRootId?: string;
  askEnd?: string;
  author: { kind: string; id: string; name: string; owner?: string };
};

type JoinedRoomView = {
  link: string;
  working: Array<{ id: string; since: number; askId?: string; asker?: string }>;
  myBots: Array<{ id: string; botId: string; working?: boolean; waiting?: boolean; error?: string }>;
  entries: JoinedEntry[];
  state?: {
    bots: Array<{ id: string; name: string; shared?: boolean }>;
    teamBots?: Array<{ id: string; name: string; owner: string; shared?: boolean }>;
  };
};

const shared = createFixtureHome("omb-gs368-holds-");
const holds = join(shared, "holds");
let seq = 0;
const tag = (prefix: string) => `${prefix}-${++seq}`;

function createPc(person: string, claudeBotName: string, codexBotName: string, extraCodexCommentary?: { name: string; firstLine: string }) {
  const home = createFixtureHome("omb-gs368-pc-");
  const log = join(home, "turns.ndjson");
  const claudeFixture = join(home, "claude-reply.json");
  const codexGate = join(home, "codex.gate");
  const codexFixture = join(home, "codex-reply.json");
  const codexPlan = join(home, "codex-plan.json");
  const codexTurnsLog = join(home, "codex-turns.ndjson");
  let child: ChildProcess;
  let port = 0;
  let base = "";
  let stderr = "";
  let terminal: HelperTerminal;

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await harnessFetch(`${base}/api/${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${person} ${method} ${path}: ${res.status} ${text}\n${stderr}`);
    return JSON.parse(text);
  };

  const turns = (): TurnLog[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((row) => row.kind === "sendTurn")
      : [];

  const pc = {
    person,
    home,
    api,
    turns,
    claudeBotName,
    codexBotName,
    claudeId: "",
    codexId: "",
    echoId: "",
    claudeRoomId: "",
    codexRoomId: "",
    get terminal() {
      return terminal;
    },
    setClaudeReply(text: string) {
      writeFileSync(
        claudeFixture,
        JSON.stringify([
          { type: "assistant", message: { id: `msg-${++seq}`, content: [{ type: "text", text }] } },
          { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: text, total_cost_usd: 0 },
        ]),
      );
    },
    setClaudeError(message = "worker check failed") {
      writeFileSync(
        claudeFixture,
        JSON.stringify([{ type: "result", subtype: "error_during_execution", is_error: true, result: message, total_cost_usd: 0 }]),
      );
    },
    setCodexReply(text: string) {
      writeFileSync(
        codexFixture,
        JSON.stringify([{ method: "item/completed", params: { item: { id: `cx-${++seq}`, type: "agentMessage", phase: "final_answer", text } } }]),
      );
    },
    setCodexError(on: boolean, message = "codex turn failed") {
      const path = `${codexPlan}.error`;
      if (on) writeFileSync(path, JSON.stringify({ message, codexErrorInfo: "internal" }));
      else rmSync(path, { force: true });
    },
    holdCodex() {
      writeFileSync(codexGate, "");
    },
    releaseCodex() {
      rmSync(codexGate, { force: true });
    },
    codexTurnCount() {
      return existsSync(codexTurnsLog) ? readFileSync(codexTurnsLog, "utf8").split("\n").filter(Boolean).length : 0;
    },
    async waitClaudeHeld(hold: string): Promise<TurnLog> {
      await poll(() => existsSync(join(holds, `${hold}.argv`)), 25_000, `${person} claude held argv ${hold}`).toBe(true);
      await poll(() => turns().some((t) => t.driver === "claudeAgent" && t.input.text.includes(`hold:${hold}`)), 25_000, `${person} claude sendTurn ${hold}`).toBe(true);
      return turns().findLast((t) => t.driver === "claudeAgent" && t.input.text.includes(`hold:${hold}`))!;
    },
    openClaude(hold: string) {
      writeFileSync(join(holds, hold), "");
    },
    sayMidTurnClaude(hold: string, text: string) {
      writeFileSync(join(holds, `${hold}.say`), text);
    },
    async waitCodexHeld(marker: string): Promise<TurnLog> {
      await poll(() =>
        existsSync(codexTurnsLog) && readFileSync(codexTurnsLog, "utf8").includes(marker)
        && turns().some((t) => t.driver === "codex" && t.input.text.includes(marker)),
      25_000, `${person} codex held ${marker}`).toBe(true);
      return turns().findLast((t) => t.driver === "codex" && t.input.text.includes(marker))!;
    },
    /** Executes the real terminal_spawn sequence (helper-jobs -> terminal/open -> launch-note) for a held Claude or Codex turn. */
    async spawnHelper(turn: TurnLog, label: string): Promise<string> {
      const env = turn.input.integrations?.terminal?.env;
      if (!env?.OMB_TERMINAL_URL || !env.OMB_COMMS_TOKEN || !env.OMB_HARNESS_URL) {
        throw new Error(`turn has no terminal MCP env: ${JSON.stringify(turn.input.integrations)}`);
      }
      let helperRun: string | undefined;
      let jobId: string | undefined;
      if (process.platform === "win32" && env.OMB_SHARED_ROOM === "1") {
        jobId = `${label}-${++seq}`;
        const jobRes = await fetch(`${env.OMB_HARNESS_URL}/api/internal/helper-jobs`, {
          method: "POST",
          headers: { authorization: `Bearer ${env.OMB_COMMS_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ jobId, host: `${person}-PC` }),
        });
        expect(jobRes.status, `helper-jobs for ${label}: ${jobRes.ok ? "" : await jobRes.clone().text()}`).toBe(200);
        const jobBody = (await jobRes.json()) as { run?: string };
        helperRun = jobBody.run;
      }
      const openRes = await fetch(`${env.OMB_TERMINAL_URL}/v1/bots/${encodeURIComponent(env.OMB_BOT_ID!)}/terminal/open`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.OMB_TERMINAL_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          label,
          command: "claude fixture-helper",
          caller: env.OMB_COMMS_TOKEN,
          ...(helperRun ? { helperRun } : {}),
        }),
      });
      const opened = (await openRes.json()) as { sessionId?: string; error?: string };
      expect(openRes.status, JSON.stringify(opened)).toBe(200);
      expect(opened.sessionId).toBeTruthy();
      await terminal.waitStarted(opened.sessionId!);
      await fetch(`${env.OMB_HARNESS_URL}/api/internal/launch-note`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.OMB_COMMS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: env.OMB_BOT_ID, sessionId: opened.sessionId, ...(jobId ? { helperId: jobId } : {}) }),
      });
      return opened.sessionId!;
    },
    events: () => openSse(`${base}/api/events`),
    async boot() {
      child = spawnHarness(process.execPath, ["--import", TEAM_ROOM_HOOK, "--import", CAPTURE_HOOK, join(SERVER_DIR, "index.ts")], {
        cwd: ROOT_DIR,
        env: {
          ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map((k) => [k, process.env[k]])),
          HOME: home,
          USERPROFILE: home,
          APPDATA: join(home, "AppData", "Roaming"),
          LOCALAPPDATA: join(home, "AppData", "Local"),
          CODEX_HOME: join(home, ".codex"),
          OMB_PORT: String(port),
          OMB_USER_DATA: join(home, "user-data"),
          OMB_TERMINAL_URL: terminal.access.url,
          OMB_TERMINAL_TOKEN: terminal.access.token,
          GROUP_SIGN_LOG: log,
        },
      });
      child.stdout!.resume();
      child.stderr!.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-3000);
      });
      await poll(async () => (await harnessFetch(`${base}/api/health`).catch(() => null))?.ok === true, 30_000).toBe(true);
    },
    async start(ca: TestCa, host: string, at: number, peer: number) {
      port = at;
      base = `http://127.0.0.1:${port}`;
      const { keyPem, certPem } = await ca.issue(host);
      mkdirSync(holds, { recursive: true });
      mkdirSync(join(home, ".orbit"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(join(home, "relay.json"), JSON.stringify({ host, key: keyPem, cert: certPem, ca: ca.certPem, port: port + 2, peer: peer + 2 }));
      writeFileSync(log, "");
      const claims = Buffer.from(JSON.stringify({ sub: person, email: `${person.toLowerCase()}@example.test` })).toString("base64url");
      writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: `x.${claims}.x` } }));
      writeFileSync(codexPlan, JSON.stringify({ planType: "pro", primary: { usedPercent: 0 }, secondary: { usedPercent: 0 } }));
      pc.setClaudeReply("Ready.");
      pc.setCodexReply("Ready.");

      const instances: Record<string, unknown> = {
        claude: {
          driver: "claudeAgent",
          environment: {
            FAKE_CLAUDE_HOLD_DIR: holds,
            FAKE_CLAUDE_PROMPT_LOG: join(home, "claude-prompts.ndjson"),
            FAKE_CLAUDE_REPLY_FIXTURE: claudeFixture,
          },
          config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
        },
        codex: {
          driver: "codex",
          environment: {
            CODEX_HOME: join(home, ".codex"),
            FAKE_CODEX_MODE: "bench-quiet",
            FAKE_CODEX_MESSAGES: "[]",
            FAKE_CODEX_TOOL_GATE: codexGate,
            FAKE_CODEX_TOOL_FIXTURE: codexFixture,
            FAKE_CODEX_TURN_LOG: codexTurnsLog,
            FAKE_CODEX_PLAN: codexPlan,
          },
          config: { cli: `"${process.execPath}" "${FAKE_CODEX}"`, fullAuto: true },
        },
      };
      if (extraCodexCommentary) {
        instances.codexSteer = {
          driver: "codex",
          environment: {
            CODEX_HOME: join(home, ".codex"),
            FAKE_CODEX_MODE: "steer",
            FAKE_CODEX_COMMENTARY: JSON.stringify([{ text: extraCodexCommentary.firstLine, phase: "commentary" }]),
          },
          config: { cli: `"${process.execPath}" "${FAKE_CODEX}"`, fullAuto: true },
        };
      }
      writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ profile: { name: person }, features: { memoryNotes: false }, instances }));
      terminal = await createTestTerminal(home, base);
      await pc.boot();

      pc.claudeId = (await api("POST", "bots", { notifications: false })).bot.id;
      await api("PATCH", `bots/${pc.claudeId}`, { name: claudeBotName, autoApprove: true, modelSelection: { instanceId: "claude", model: "claude-fake", mode: "pinned" } });

      pc.codexId = (await api("POST", "bots", { notifications: false })).bot.id;
      await api("PATCH", `bots/${pc.codexId}`, { name: codexBotName, autoApprove: true, modelSelection: { instanceId: "codex", model: "gpt-fake-default", mode: "pinned" } });

      if (extraCodexCommentary) {
        pc.echoId = (await api("POST", "bots", { notifications: false })).bot.id;
        await api("PATCH", `bots/${pc.echoId}`, { name: extraCodexCommentary.name, autoApprove: true, modelSelection: { instanceId: "codexSteer", model: "gpt-fake-default", mode: "pinned" } });
      }
    },
    quit: () => stopHarness(child),
    async stop() {
      await stopHarness(child);
      await terminal?.close();
    },
    drop: () => retryingBusy(() => removeTestData(home)),
  };
  return pc;
}

const HOST_DOMAIN = "abcdefghijklmnop.wink.test";
const MEMBER_DOMAIN = "ponmlkjihgfedcba.wink.test";
const CODEX_INLINE_FIRST = "I'll check the spec inline.";

const ada = createPc("Ada", "Alpha", "Atlas", { name: "Echo", firstLine: CODEX_INLINE_FIRST });
const ben = createPc("Ben", "Beta", "Bolt");

let ca: TestCa;
let port = 0;
let group: { id: string; threadId: string; hosted: { roomId: string } };
let joinedPath = "";
let benPersonId = "";
let guestKey = "";
let hostSse: SseRecorder;

interface PhoneStream {
  working: () => string[];
  lines: () => VisitorLine[];
  close: () => void;
}
let phone: PhoneStream;

async function guestPost(action: string, body: Record<string, unknown>, key?: string) {
  const res = await httpsRequest(
    {
      method: "POST",
      url: `https://${HOST_DOMAIN}/room/v1/guest/${action}`,
      timeoutMs: 10_000,
      maxBytes: 1_000_000,
      headers: { host: HOST_DOMAIN, origin: `https://${HOST_DOMAIN}`, ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
    },
    { ca: ca.certPem, lookup: loopbackLookup, port: port + 2 },
  );
  expect(res.status, `guest ${action}`).toBe(200);
  return JSON.parse(res.body.toString("utf8"));
}

async function openPhoneStream(): Promise<PhoneStream> {
  const frames: VisitorFrame[] = [];
  let close = () => {};
  get(
    {
      ca: ca.certPem,
      lookup: loopbackLookup,
      port: port + 2,
      hostname: HOST_DOMAIN,
      path: "/room/v1/guest/stream",
      headers: { host: HOST_DOMAIN, origin: `https://${HOST_DOMAIN}`, authorization: `Bearer ${guestKey}` },
    },
    (res) => {
      const reader = createInterface({ input: res });
      close = () => {
        reader.close();
        res.destroy();
      };
      reader.on("line", (line) => {
        if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)));
      });
    },
  );
  await poll(() => frames[0]?.kind).toBe("open");
  return {
    working: () => {
      let current: string[] = [];
      for (const frame of frames) {
        if (frame.kind === "open" || frame.kind === "state") current = frame.state.working;
      }
      return current;
    },
    lines: () => {
      const out: VisitorLine[] = [];
      for (const frame of frames) {
        if (frame.kind === "open") out.push(...frame.lines);
        else if (frame.kind === "line") out.push(frame.line);
      }
      return out;
    },
    close: () => close(),
  };
}

// Live view readers for all three surfaces: Host's PC (and host's paired phone), Member's PC (and member's paired phone), and Guest Phone.
const hostGroup = async (): Promise<HostGroup> => (await ada.api("GET", "bots?messages=300")).groups.find((g: HostGroup) => g.id === group.id);
const memberRoom = async (): Promise<JoinedRoomView> => (await ben.api("GET", `${joinedPath}?limit=500`)).room;

const hostSeesBotWorking = (g: HostGroup, botId: string, teamBot = false): boolean =>
  teamBot
    ? (g.room?.working ?? []).some((w) => w.id === botId)
    : g.working === true && (g.busyBotId === botId || (g.replying ?? []).some((r) => r.id === botId) || (g.room?.working ?? []).some((w) => w.id === botId));

const hostSeesBotIdle = (g: HostGroup, botId: string, teamBot = false): boolean =>
  teamBot
    ? !(g.room?.working ?? []).some((w) => w.id === botId)
    : g.busyBotId !== botId && !(g.replying ?? []).some((r) => r.id === botId) && !(g.room?.working ?? []).some((w) => w.id === botId);

const memberSeesBotWorking = (r: JoinedRoomView, botId: string, ownBot = false): boolean =>
  ownBot ? r.myBots.some((b) => b.id === botId && b.working === true) : r.working.some((w) => w.id === botId);

const memberSeesBotIdle = (r: JoinedRoomView, botId: string, ownBot = false): boolean =>
  ownBot ? !r.myBots.some((b) => b.id === botId && b.working === true) : !r.working.some((w) => w.id === botId);

const adaSays = (text: string) => ada.api("POST", `groups/${group.id}/messages`, { text });
const benSays = (text: string) => ben.api("POST", `${joinedPath}/send`, { text });

/** Wait until a text line has landed on all three surfaces (Host PC, Member PC, and Phone). */
async function waitLineEverywhere(text: string) {
  await poll(async () => {
    const [g, r] = await Promise.all([hostGroup(), memberRoom()]);
    return (
      g.messages.some((m) => m.kind === "text" && m.text === text)
      && r.entries.some((e) => e.text === text)
      && phone.lines().some((l) => l.text === text)
    );
  }).toBe(true);
}

/** Assert the exact line was delivered once (never twice) on Host PC, Member PC, and Phone. */
async function expectLineOnceEverywhere(text: string) {
  const [g, r] = await Promise.all([hostGroup(), memberRoom()]);
  expect(g.messages.filter((m) => m.kind === "text" && m.text === text), `host duplicates for "${text}"`).toHaveLength(1);
  expect(r.entries.filter((e) => e.text === text), `member duplicates for "${text}"`).toHaveLength(1);
  expect(phone.lines().filter((l) => l.text === text), `phone duplicates for "${text}"`).toHaveLength(1);
}

/** Assert a reply stayed tied to its question on both Member PC (replyToId/turnRootId) and Host PC (turnLineId/replyToId). */
async function expectReplyTied(askText: string, replyText: string, soft = false) {
  const [g, r] = await Promise.all([hostGroup(), memberRoom()]);
  const askEntry = r.entries.findLast((e) => e.text === askText);
  const replyEntry = r.entries.findLast((e) => e.text === replyText);
  const askRow = g.messages.findLast((m) => m.role === "user" && m.text === askText);
  const replyRow = g.messages.findLast((m) => m.role === "bot" && m.kind === "text" && m.text === replyText);
  const check = soft ? expect.soft : expect;
  check(askEntry, `member ask entry for "${askText}"`).toBeTruthy();
  check(replyEntry, `member reply entry for "${replyText}"`).toBeTruthy();
  if (askEntry && replyEntry) {
    check(replyEntry.replyToId === askEntry.id || replyEntry.turnRootId === askEntry.id, `member reply "${replyText}" tied to "${askText}"`).toBe(true);
  }
  check(askRow, `host ask row for "${askText}"`).toBeTruthy();
  check(replyRow, `host reply row for "${replyText}"`).toBeTruthy();
  if (askRow && replyRow) {
    check(replyRow.turnLineId === askRow.id || replyRow.replyToId === askRow.id, `host reply "${replyText}" tied to "${askText}"`).toBe(true);
  }
}

/** Assert working sign across Host PC, Member PC, and Phone (plus optional reopened phone stream check). */
async function assertWorkingEverywhere(botId: string, opts: { teamBot?: boolean; soft?: boolean; reopenPhone?: boolean; label: string }) {
  const check = opts.soft ? expect.soft : expect;
  const [g, r] = await Promise.all([hostGroup(), memberRoom()]);
  check(hostSeesBotWorking(g, botId, opts.teamBot), `${opts.label}: host PC sees working`).toBe(true);
  check(memberSeesBotWorking(r, botId, opts.teamBot), `${opts.label}: member PC sees working`).toBe(true);
  check(phone.working().includes(botId), `${opts.label}: phone sees working`).toBe(true);
  if (opts.reopenPhone) {
    const fresh = await openPhoneStream();
    try {
      check(fresh.working().includes(botId), `${opts.label}: reopened phone sees working`).toBe(true);
    } finally {
      fresh.close();
    }
  }
}

/** Wait until the working sign is completely off across Host PC, Member PC, and Phone. */
async function waitIdleEverywhere(botId: string, teamBot = false, allHostIdle = false) {
  await poll(async () => {
    const [g, r] = await Promise.all([hostGroup(), memberRoom()]);
    const hostOk = hostSeesBotIdle(g, botId, teamBot) && (!allHostIdle || g.working === false);
    const memberOk = memberSeesBotIdle(r, botId, teamBot);
    const phoneOk = !phone.working().includes(botId);
    return hostOk && memberOk && phoneOk;
  }).toBe(true);
}

beforeAll(async () => {
  port = await freePortBlock([0, 1, 2, 3, 4, 5, 6, 7]);
  ca = await TestCa.create();
  await Promise.all([
    ada.start(ca, HOST_DOMAIN, port, port + 3),
    ben.start(ca, MEMBER_DOMAIN, port + 3, port),
  ]);
  group = (await ada.api("POST", "groups", { name: "Crew", memberIds: [ada.claudeId, ada.codexId, ada.echoId], hosted: true })).group;
  await ada.api("PATCH", `groups/${group.id}`, { defaultResponder: { kind: "mentions" } });
  ada.claudeRoomId = ada.claudeId;
  ada.codexRoomId = ada.codexId;
  joinedPath = `joined/rooms/${group.hosted.roomId}`;

  const { code } = await ada.api("POST", `rooms/${group.hosted.roomId}/invites`);
  benPersonId = (await ben.api("POST", "joined/join", { code })).room.me.id;
  await ben.api("POST", `${joinedPath}/bots`, { botId: ben.claudeId });
  await ben.api("POST", `${joinedPath}/bots`, { botId: ben.codexId });
  await poll(async () => (await memberRoom()).myBots.length).toBe(2);
  const myBots = (await memberRoom()).myBots;
  ben.claudeRoomId = myBots.find((b) => b.botId === ben.claudeId)!.id;
  ben.codexRoomId = myBots.find((b) => b.botId === ben.codexId)!.id;
  await poll(async () => (await memberRoom()).state?.teamBots?.length).toBe(2);

  // Share all bots and enable work so both Ada and Ben can run every bot in the group.
  await ada.api("POST", `rooms/${group.hosted.roomId}/people/${benPersonId}/works`, { on: true });
  await ben.api("POST", `${joinedPath}/people/host/works`, { on: true });
  for (const id of [ada.claudeId, ada.codexId, ada.echoId]) {
    await ada.api("POST", `rooms/${group.hosted.roomId}/bots/${id}/share`, { on: true });
  }
  for (const id of [ben.claudeRoomId, ben.codexRoomId]) {
    await ben.api("POST", `${joinedPath}/bots/${id}/share`, { on: true });
  }
  await poll(async () => {
    const state = (await memberRoom()).state;
    const all = [...(state?.bots ?? []), ...(state?.teamBots ?? [])];
    return all.length === 5 && all.every((b) => b.shared === true);
  }).toBe(true);

  const link = await ada.api("POST", `rooms/${group.hosted.roomId}/guest-link`, {});
  const [linkId, secret] = new URL(link.url).hash.slice(1).split(".");
  guestKey = (await guestPost("join", { id: linkId!, secret: secret!, name: "Kim" })).key;
  phone = await openPhoneStream();
  hostSse = await ada.events();
}, 90_000);

afterAll(async () => {
  phone?.close();
  hostSse?.close();
  await Promise.all([ada.stop(), ben.stop()]);
  ada.drop();
  ben.drop();
  removeTestData(shared);
});

afterEach(async () => {
  ada.releaseCodex();
  ben.releaseCodex();
  ada.setCodexError(false);
  ben.setCodexError(false);
  await poll(async () => {
    const [g, r] = await Promise.all([hostGroup(), memberRoom()]);
    return !g.working && !g.busyBotId && !(g.replying?.length) && !(g.room?.working?.length)
      && r.working.length === 0 && !r.myBots.some((b) => b.working || b.waiting)
      && phone.working().length === 0;
  }, 15_000, "afterEach idle").toBe(true);
});

describe("group working sign across host PC, member PC, and phone", () => {
  it("member asking host's Claude bot: first line does not end working sign; done clears it, once, tied to question", async () => {
    const hold = tag("member-host-claude");
    const ask = `@Alpha hold:${hold} check the server logs`;
    const first = "I'll check the server logs.";
    const last = "Server logs look clean.";
    ada.setClaudeReply(first);
    let pane = "";
    try {
      await benSays(ask);
      const turn = await ada.waitClaudeHeld(hold);
      await poll(async () => hostSeesBotWorking(await hostGroup(), ada.claudeId) && memberSeesBotWorking(await memberRoom(), ada.claudeId) && phone.working().includes(ada.claudeId), 20_000, "initial working sign").toBe(true);
      pane = await ada.spawnHelper(turn, hold);
    } finally {
      ada.openClaude(hold);
    }
    await waitLineEverywhere(first);

    // Worker is still running after the first line: everyone must still see Alpha working.
    await assertWorkingEverywhere(ada.claudeId, { soft: true, reopenPhone: true, label: "member->host Claude after first line" });

    ada.setClaudeReply(last);
    await ada.terminal.report(pane, `DONE ${hold} branch=main sha=1111111 dirty=no\n${last}`);
    await waitLineEverywhere(last);
    await waitIdleEverywhere(ada.claudeId, false, true);

    await expectLineOnceEverywhere(first);
    await expectLineOnceEverywhere(last);
    await expectReplyTied(ask, first, true);
    await expectReplyTied(ask, last, true);
  }, 45_000);

  it("host's own ask to Codex bot: first line does not end working sign; done clears it, once, tied to question", async () => {
    const marker = tag("host-codex");
    const ask = `@Atlas ${marker} check the release build`;
    const first = "I'll check the release build.";
    const last = "Release build is green.";
    ada.holdCodex();
    ada.setCodexReply(first);
    let pane = "";
    try {
      await adaSays(ask);
      const turn = await ada.waitCodexHeld(marker);
      await poll(async () => hostSeesBotWorking(await hostGroup(), ada.codexId) && memberSeesBotWorking(await memberRoom(), ada.codexId) && phone.working().includes(ada.codexId), 20_000, "initial Codex working sign").toBe(true);
      pane = await ada.spawnHelper(turn, marker);
    } finally {
      ada.releaseCodex();
    }
    await waitLineEverywhere(first);

    // Worker is still running after the first line: everyone must still see Atlas working.
    await assertWorkingEverywhere(ada.codexId, { soft: true, reopenPhone: true, label: "host->host Codex after first line" });

    ada.setCodexReply(last);
    await ada.terminal.report(pane, `DONE ${marker} branch=main sha=2222222 dirty=no\n${last}`);
    await waitLineEverywhere(last);
    await waitIdleEverywhere(ada.codexId, false, true);

    await expectLineOnceEverywhere(first);
    await expectLineOnceEverywhere(last);
    await expectReplyTied(ask, first, true);
    await expectReplyTied(ask, last, true);
  }, 45_000);

  it("member's own Claude bot: first line does not end working sign on member PC, host PC, or phone", async () => {
    const hold = tag("member-own-claude");
    const ask = `@Beta hold:${hold} check the quarterly report`;
    const first = "I'll check the quarterly report.";
    const last = "Quarterly report matches.";
    ben.setClaudeReply(first);
    let pane = "";
    try {
      await adaSays(ask);
      const turn = await ben.waitClaudeHeld(hold);
      await poll(async () => hostSeesBotWorking(await hostGroup(), ben.claudeRoomId, true) && memberSeesBotWorking(await memberRoom(), ben.claudeRoomId, true) && phone.working().includes(ben.claudeRoomId), 20_000, "initial member bot working sign").toBe(true);
      pane = await ben.spawnHelper(turn, hold);
    } finally {
      ben.openClaude(hold);
    }
    await waitLineEverywhere(first);

    // Beta's worker is still running after the first line: member PC, host PC, and phone must still see Beta working.
    await assertWorkingEverywhere(ben.claudeRoomId, { teamBot: true, soft: true, reopenPhone: true, label: "member's own Claude after first line" });

    ben.setClaudeReply(last);
    await ben.terminal.report(pane, `DONE ${hold} branch=main sha=3333333 dirty=no\n${last}`);
    await waitLineEverywhere(last);
    await waitIdleEverywhere(ben.claudeRoomId, true);

    await expectLineOnceEverywhere(first);
    await expectLineOnceEverywhere(last);
    await expectReplyTied(ask, first, true);
    await expectReplyTied(ask, last, true);
  }, 45_000);

  it("failure after the first line (Claude worker crash and Codex follow-up failure): sign goes off at once and never stays", async () => {
    const claudeHold = tag("fail-claude");
    const codexMarker = tag("fail-codex");
    const firstClaude = "I'll check the failing job.";
    const firstCodex = "I'll check the flaky queue.";

    ada.setClaudeReply(firstClaude);
    ada.holdCodex();
    ada.setCodexReply(firstCodex);

    let claudePane = "";
    let codexPane = "";
    try {
      await benSays(`@Alpha hold:${claudeHold} inspect the failing job`);
      await benSays(`@Atlas ${codexMarker} inspect the flaky queue`);
      const [claudeTurn, codexTurn] = await Promise.all([ada.waitClaudeHeld(claudeHold), ada.waitCodexHeld(codexMarker)]);
      [claudePane, codexPane] = await Promise.all([
        ada.spawnHelper(claudeTurn, claudeHold),
        ada.spawnHelper(codexTurn, codexMarker),
      ]);
    } finally {
      ada.openClaude(claudeHold);
      ada.releaseCodex();
    }

    await Promise.all([waitLineEverywhere(firstClaude), waitLineEverywhere(firstCodex)]);
    await assertWorkingEverywhere(ada.claudeId, { soft: true, label: "Claude before failure" });
    await assertWorkingEverywhere(ada.codexId, { soft: true, label: "Codex before failure" });

    // Fail both: Alpha's worker exits non-zero (and Turn 2 errors); Atlas's follow-up turn errors on Codex.
    ada.setClaudeError("worker crashed");
    ada.setCodexError(true, "codex backend error");
    const codexBefore = ada.codexTurnCount();
    try {
      await Promise.all([
        ada.terminal.fail(claudePane, 1),
        ada.terminal.report(codexPane, `DONE ${codexMarker} branch=main sha=4444444 dirty=no\nqueue data`),
      ]);
      // Wait for Codex's failed follow-up turn to actually run and settle.
      await poll(() => ada.codexTurnCount() > codexBefore, 20_000, "Codex failed follow-up turn").toBe(true);
      await waitIdleEverywhere(ada.claudeId, false, false);
      await waitIdleEverywhere(ada.codexId, false, true);
    } finally {
      ada.setCodexError(false);
    }

    // Both signs must be off across all three surfaces, with neither first line duplicated.
    const [g, r] = await Promise.all([hostGroup(), memberRoom()]);
    expect(g.working).toBe(false);
    expect(r.working).toEqual([]);
    expect(phone.working()).toEqual([]);
    await expectLineOnceEverywhere(firstClaude);
    await expectLineOnceEverywhere(firstCodex);
  }, 45_000);

  it("stop after the first line (member Stop and host Stop): sign goes off at once and late worker output does not reply", async () => {
    // Part A: Member asks host's Claude bot, then presses Stop after the first line.
    const memberHold = tag("stop-member");
    const firstMember = "I'll check the deploy.";
    const lateMember = "Late deploy answer that must not post.";
    ada.setClaudeReply(firstMember);
    let paneA = "";
    try {
      await benSays(`@Alpha hold:${memberHold} check the deploy`);
      const turnA = await ada.waitClaudeHeld(memberHold);
      paneA = await ada.spawnHelper(turnA, memberHold);
    } finally {
      ada.openClaude(memberHold);
    }
    await waitLineEverywhere(firstMember);
    await assertWorkingEverywhere(ada.claudeId, { soft: true, label: "before member Stop" });

    const seqA = (await memberRoom()).entries.at(-1)!.seq;
    await ben.api("POST", `${joinedPath}/stop`, { seq: seqA });
    await waitIdleEverywhere(ada.claudeId, false, true);

    // A late report from the stopped worker must not post a reply or re-light the sign.
    ada.setClaudeReply(lateMember);
    await ada.terminal.report(paneA, `DONE ${memberHold} branch=main sha=5555555 dirty=no\nlate deploy output`).catch(() => {});

    // Follow with a fresh ask so we prove the stopped work stays dead without sleeping.
    const checkAfterA = "Fresh Claude check after stop.";
    const probeHoldA = tag("probe-a");
    ada.setClaudeReply(checkAfterA);
    ada.openClaude(probeHoldA);
    await benSays(`@Alpha hold:${probeHoldA} quick ping`);
    await waitLineEverywhere(checkAfterA);
    await waitIdleEverywhere(ada.claudeId, false, true);
    expect.soft((await memberRoom()).entries.some((e) => e.text === lateMember), "stopped member worker must not reply later").toBe(false);
    await expectLineOnceEverywhere(firstMember);

    // Part B: Host asks host's Codex bot, then presses Stop after the first line.
    const hostMarker = tag("stop-host");
    const firstHost = "I'll check the release notes.";
    const lateHost = "Late release answer that must not post.";
    ada.holdCodex();
    ada.setCodexReply(firstHost);
    let paneB = "";
    try {
      await adaSays(`@Atlas ${hostMarker} check the release notes`);
      const turnB = await ada.waitCodexHeld(hostMarker);
      paneB = await ada.spawnHelper(turnB, hostMarker);
    } finally {
      ada.releaseCodex();
    }
    await waitLineEverywhere(firstHost);
    await assertWorkingEverywhere(ada.codexId, { soft: true, label: "before host Stop" });

    await ada.api("POST", `groups/${group.id}/interrupt`, {});
    await waitIdleEverywhere(ada.codexId, false, true);

    ada.setCodexReply(lateHost);
    await ada.terminal.report(paneB, `DONE ${hostMarker} branch=main sha=6666666 dirty=no\nlate release output`).catch(() => {});

    const checkAfterB = "Fresh Codex check after stop.";
    ada.setCodexReply(checkAfterB);
    await adaSays(`@Atlas ${tag("probe-b")} quick ping`);
    await waitLineEverywhere(checkAfterB);
    await waitIdleEverywhere(ada.codexId, false, true);
    expect.soft((await memberRoom()).entries.some((e) => e.text === lateHost), "stopped host worker must not reply later").toBe(false);
    await expectLineOnceEverywhere(firstHost);
  }, 45_000);

  it("two people asking: concurrent host Claude + member Codex bots keep independent signs and ties, and two askers on one bot stay untangled", async () => {
    // Part A: Ada asks host's Claude bot while Ben asks Ben's own Codex bot.
    const adaHold = tag("two-ada");
    const benMarker = tag("two-ben");
    const askAda = `@Alpha hold:${adaHold} check Ada's invoice`;
    const askBen = `@Bolt ${benMarker} check Ben's shipment`;
    const firstAda = "I'll check Ada's invoice.";
    const firstBen = "I'll check Ben's shipment.";
    const doneAda = "Ada's invoice is paid.";
    const doneBen = "Ben's shipment left today.";

    ada.setClaudeReply(firstAda);
    ben.holdCodex();
    ben.setCodexReply(firstBen);
    let paneAda = "";
    let paneBen = "";
    try {
      await Promise.all([adaSays(askAda), benSays(askBen)]);
      const [turnAda, turnBen] = await Promise.all([ada.waitClaudeHeld(adaHold), ben.waitCodexHeld(benMarker)]);
      [paneAda, paneBen] = await Promise.all([
        ada.spawnHelper(turnAda, adaHold),
        ben.spawnHelper(turnBen, benMarker),
      ]);
    } finally {
      ada.openClaude(adaHold);
      ben.releaseCodex();
    }

    await Promise.all([waitLineEverywhere(firstAda), waitLineEverywhere(firstBen)]);
    await assertWorkingEverywhere(ada.claudeId, { soft: true, label: "two people: Alpha working" });
    await assertWorkingEverywhere(ben.codexRoomId, { teamBot: true, soft: true, label: "two people: member Codex Bolt working" });

    // Alpha finishes first: Alpha's sign must turn off while Bolt's stays on everywhere.
    ada.setClaudeReply(doneAda);
    await ada.terminal.report(paneAda, `DONE ${adaHold} branch=main sha=7777777 dirty=no\n${doneAda}`);
    await waitLineEverywhere(doneAda);
    await waitIdleEverywhere(ada.claudeId, false, false);
    await assertWorkingEverywhere(ben.codexRoomId, { teamBot: true, soft: true, label: "two people: Bolt still working after Alpha done" });

    // Now Bolt finishes: Bolt's sign turns off everywhere.
    ben.setCodexReply(doneBen);
    await ben.terminal.report(paneBen, `DONE ${benMarker} branch=main sha=8888888 dirty=no\n${doneBen}`);
    await waitLineEverywhere(doneBen);
    await waitIdleEverywhere(ben.codexRoomId, true, true);

    for (const line of [firstAda, doneAda, firstBen, doneBen]) await expectLineOnceEverywhere(line);
    await expectReplyTied(askAda, doneAda, true);
    await expectReplyTied(askBen, doneBen, true);

    // Part B: Two people (Ada and Ben) both ask the SAME host bot (Alpha) while Ada's worker is still running.
    const sameHold1 = tag("same-ada");
    const sameHold2 = tag("same-ben");
    const askSame1 = `@Alpha hold:${sameHold1} check Ada's ticket`;
    const askSame2 = `@Alpha hold:${sameHold2} check Ben's ticket`;
    const firstSame1 = "I'll check Ada's ticket.";
    const doneSame1 = "Ada's ticket is closed.";
    const doneSame2 = "Ben's ticket is open.";

    ada.setClaudeReply(firstSame1);
    let paneSame1 = "";
    try {
      await adaSays(askSame1);
      const turnSame1 = await ada.waitClaudeHeld(sameHold1);
      paneSame1 = await ada.spawnHelper(turnSame1, sameHold1);
    } finally {
      ada.openClaude(sameHold1);
    }
    await waitLineEverywhere(firstSame1);

    // While Ada's worker is running, Ben asks Alpha a second question.
    ada.setClaudeReply(doneSame2);
    ada.openClaude(sameHold2);
    await benSays(askSame2);
    await waitLineEverywhere(doneSame2);

    // Now Ada's worker reports its result.
    ada.setClaudeReply(doneSame1);
    await ada.terminal.report(paneSame1, `DONE ${sameHold1} branch=main sha=9999999 dirty=no\n${doneSame1}`);
    await waitLineEverywhere(doneSame1);
    await waitIdleEverywhere(ada.claudeId, false, true);

    for (const line of [firstSame1, doneSame2, doneSame1]) await expectLineOnceEverywhere(line);
    await expectReplyTied(askSame1, doneSame1, true);
    await expectReplyTied(askSame2, doneSame2, true);
  }, 55_000);

  it("restart in between after the first line: sign never stays stuck and the room works cleanly afterward", async () => {
    const hold = tag("restart-mid");
    const ask = `@Alpha hold:${hold} check before reboot`;
    const first = "I'll check before reboot.";
    ada.setClaudeReply(first);
    try {
      await benSays(ask);
      const turn = await ada.waitClaudeHeld(hold);
      await ada.spawnHelper(turn, hold);
    } finally {
      ada.openClaude(hold);
    }
    await waitLineEverywhere(first);
    await assertWorkingEverywhere(ada.claudeId, { soft: true, label: "before host restart" });

    // Host PC restarts while the worker is still running (worker dies with the PC).
    phone.close();
    hostSse.close();
    await ada.quit();
    await ada.terminal.restart();
    await ada.boot();
    hostSse = await ada.events();
    await poll(async () => (await memberRoom()).link, 40_000, "member live after reboot").toBe("live");
    phone = await openPhoneStream();

    // Sign must be off across Host PC, Member PC, and Phone (never stays stuck).
    await waitIdleEverywhere(ada.claudeId, false, true);
    // Electron posts the lost-helper note on a full reboot (covered in group-sign-368-look-b); this server-only rig clears the sign without failing a server-only restart.
    await expectLineOnceEverywhere(first);

    // A fresh ask right after reboot works cleanly with no duplicate lines.
    const afterHold = tag("after-reboot");
    const afterReply = "Back online and checked.";
    ada.setClaudeReply(afterReply);
    ada.openClaude(afterHold);
    await benSays(`@Alpha hold:${afterHold} verify after reboot`);
    await waitLineEverywhere(afterReply);
    await waitIdleEverywhere(ada.claudeId, false, true);
    await expectLineOnceEverywhere(afterReply);
  }, 55_000);

  it("single-turn mid-turn first line (Claude and Codex) keeps working sign on until final line or stop, with no duplicates", async () => {
    // Claude single-turn: emits mid-turn text while still held, then finishes with final line.
    const hold = tag("inline-claude");
    const askClaude = `@Alpha hold:${hold} check inline status`;
    const midClaude = "I'll check inline status.";
    const endClaude = "Inline status is healthy.";
    ada.setClaudeReply(endClaude);
    try {
      await benSays(askClaude);
      await ada.waitClaudeHeld(hold);
      ada.sayMidTurnClaude(hold, midClaude);
      await poll(async () => (await hostGroup()).messages.some((m) => m.kind === "text" && m.text === midClaude), 20_000, "inline Claude mid-turn line").toBe(true);
      await assertWorkingEverywhere(ada.claudeId, { reopenPhone: true, label: "single-turn Claude after mid-turn line" });
    } finally {
      ada.openClaude(hold);
    }
    await poll(async () => (await memberRoom()).entries.some((e) => e.author.name === "Alpha" && e.text.includes(endClaude)), 20_000, "inline Claude final line").toBe(true);
    await waitIdleEverywhere(ada.claudeId, false, true);
    const claudeReplies = (await memberRoom()).entries.filter((e) => e.author.name === "Alpha" && e.text.includes(endClaude));
    expect(claudeReplies).toHaveLength(1);
    const claudeAskEntry = (await memberRoom()).entries.findLast((e) => e.text === askClaude)!;
    expect(claudeReplies[0]!.replyToId === claudeAskEntry.id || claudeReplies[0]!.turnRootId === claudeAskEntry.id).toBe(true);

    // Codex single-turn: emits commentary first line and stays working until stopped.
    const askCodex = `@Echo ${tag("inline-codex")} check inline spec`;
    await benSays(askCodex);
    await poll(async () => (await hostGroup()).messages.some((m) => m.kind === "text" && m.text === CODEX_INLINE_FIRST), 20_000, "inline Codex commentary").toBe(true);
    await assertWorkingEverywhere(ada.echoId, { reopenPhone: true, label: "single-turn Codex after commentary line" });
    const seqNow = (await memberRoom()).entries.at(-1)!.seq;
    await ben.api("POST", `${joinedPath}/stop`, { seq: seqNow });
    await waitIdleEverywhere(ada.echoId, false, true);
  }, 45_000);
});
