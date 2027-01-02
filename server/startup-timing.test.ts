import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createStartupTiming } from "./startup-timing.ts";
import { foldPeerQueuedSends } from "./peer-user-reply.ts";
import { applyPendingModel } from "./pending-model.ts";
import { createRoomLanes, laneKey } from "./room-lane.ts";
import { isSendCancelled, queueMark, queueSteeredMessage, _queuedCount, _resetSteerQueue } from "./steer-queue.ts";
import { Store } from "./store.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { currentTurnTrace, traceClaimedTurn } from "./turn-timing.ts";
import { DATA_DIR } from "./config.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import * as procs from "./procs.ts";
import { VoiceRequests } from "./voice-outcome.ts";

afterEach(() => vi.useRealTimers());

describe("startup timing", () => {
  it("finishes boot registry loading before four saved Claude accounts answer auth", async () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const load = source.slice(source.indexOf('await startupTiming.track("registry"'), source.indexOf("const bundledSkills"));
    const registry = new ProviderRegistry([ClaudeDriver]);
    const configs = Object.fromEntries(Array.from({ length: 4 }, (_, index) => {
      const id = `startup-test-${index}`;
      return [id, { driver: ClaudeDriver.driverKind, account: { id, of: "claude", home: join(DATA_DIR, id), generation: 1 } }];
    }));
    const answers: Array<() => void> = [];
    const auth = vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, options, callback) => {
      answers.push(() => callback(null, JSON.stringify({ loggedIn: true, email: "startup@example.test", authMethod: "claude.ai", configDirectory: options.account?.home })));
    });
    const version = vi.spyOn(procs, "cliVersion").mockImplementation((_cli, _options, callback) => callback("1.0.0"));
    const serving = vi.fn();
    const loaded = (runInNewContext(`(async () => { ${load} })()`, {
      startupTiming: createStartupTiming({ write: () => {} }), registry, instanceConfigs: () => configs, cfg: {}, accounts: { snapshot: [] }, osMachineId: Promise.resolve("fixture"),
    }) as Promise<void>).then(serving);
    try {
      await new Promise(setImmediate);
      expect(serving).toHaveBeenCalledOnce();
      expect(auth).not.toHaveBeenCalled();
      expect(Object.keys(configs).every((id) => !registry.accountAvailable(id))).toBe(true);
      const snapshots = Promise.all(registry.instances().map((instance) => instance.snapshot({ refresh: true })));
      expect(auth).not.toHaveBeenCalled();
      await new Promise(setImmediate);
      expect(auth).toHaveBeenCalledTimes(4);
      answers.splice(0).forEach((answer) => answer());
      expect((await snapshots).map((snapshot) => snapshot.authenticated)).toEqual([true, true, true, true]);
    } finally {
      answers.splice(0).forEach((answer) => answer());
      await loaded;
      await registry.disposeAll();
      auth.mockRestore();
      version.mockRestore();
    }
  });

  it("holds background work until paint and logs once after it settles", async () => {
    let now = 0;
    let finish!: () => void;
    const write = vi.fn();
    const work = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const startup = createStartupTiming({ now: () => now, write });
    startup.afterPaint("accounts", work);
    startup.serving();
    await Promise.resolve();
    expect(work).not.toHaveBeenCalled();
    now = 500;
    startup.paint({ firstResponse: 20, chatPaint: 400 });
    await Promise.resolve();
    expect(work).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    now = 800;
    finish();
    await startup.waitFor("accounts");
    startup.paint({ chatPaint: 900 });
    expect(write).toHaveBeenCalledOnce();
    const record = JSON.parse(write.mock.calls[0][0].slice("startup ".length));
    expect(record).toMatchObject({ accounts: 300, firstResponse: 20, chatPaint: 400, checksReady: 800, errors: 0 });
    expect(Object.values(record).every((value) => typeof value === "number")).toBe(true);
  });

  it("settles once every after-paint job is done, and never after a close", async () => {
    let finish!: () => void;
    const startup = createStartupTiming({ write: () => {} });
    startup.afterPaint("accounts", () => new Promise<void>((resolve) => { finish = resolve; }));
    const idle = vi.fn();
    void startup.settled().then(idle);
    startup.serving();
    startup.paint();
    await new Promise(setImmediate);
    expect(idle).not.toHaveBeenCalled();
    finish();
    await startup.waitFor("accounts");
    await new Promise(setImmediate);
    expect(idle).toHaveBeenCalledOnce();

    const closed = createStartupTiming({ write: () => {} });
    const never = vi.fn();
    void closed.settled().then(never);
    closed.close();
    await new Promise(setImmediate);
    expect(never).not.toHaveBeenCalled();
  });

  it("settles while a lookup on the internet is still out, and logs once that is in too", async () => {
    let finish!: () => void;
    let answer!: () => void;
    const write = vi.fn();
    const startup = createStartupTiming({ write });
    startup.afterPaint("accounts", () => new Promise<void>((resolve) => { finish = resolve; }));
    startup.afterPaint("unlanded", () => new Promise<void>((resolve) => { answer = resolve; }), "lookup");
    const idle = vi.fn();
    void startup.settled().then(idle);
    startup.serving();
    startup.paint();
    await new Promise(setImmediate);
    expect(idle).not.toHaveBeenCalled();
    finish();
    await new Promise(setImmediate);
    expect(idle).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    answer();
    await new Promise(setImmediate);
    expect(write).toHaveBeenCalledOnce();
  });

  it("releases hidden or empty chats after the fallback", async () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const work = vi.fn(async () => {});
    const startup = createStartupTiming({ write });
    startup.afterPaint("accounts", work);
    startup.serving();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(work).toHaveBeenCalledOnce();
    expect(JSON.parse(write.mock.calls[0][0].slice(8))).toMatchObject({ paintTimeout: 1 });
  });

  it.each(["ends", "fails"])("holds the fallback until the chat list being read %s, whatever list comes after it", async (how) => {
    vi.useFakeTimers();
    const work = vi.fn(async () => {});
    const startup = createStartupTiming({ write: vi.fn() });
    startup.afterPaint("accounts", work);
    startup.serving();
    let end!: () => void;
    const list = startup.listing(new Promise<string>((resolve, reject) => { end = () => how === "ends" ? resolve("rows") : reject(new Error("no rows")); }));
    await vi.advanceTimersByTimeAsync(6_000);
    void startup.listing(new Promise(() => {}));
    expect(work).not.toHaveBeenCalled();
    end();
    await (how === "ends" ? expect(list).resolves.toBe("rows") : expect(list).rejects.toThrow("no rows"));
    await vi.advanceTimersByTimeAsync(0);
    expect(work).toHaveBeenCalledOnce();
  });

  it.each(["one that never ends", "one after the other"])("does the put-off work in the end when chat lists keep being read: %s", async (lists) => {
    vi.useFakeTimers();
    const work = vi.fn(async () => {});
    const startup = createStartupTiming({ write: vi.fn() });
    startup.afterPaint("accounts", work);
    startup.serving();
    let end = () => {};
    for (let second = 0; second < 10; second++) {
      if (!second || lists === "one after the other") {
        const last = end;
        void startup.listing(new Promise<void>((resolve) => { end = resolve; }));
        last();
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(work).toHaveBeenCalledOnce();
  });

  it("keeps failed recovery observable and releases its waiters", async () => {
    const write = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const startup = createStartupTiming({ write });
    startup.afterPaint("accounts", async () => { throw new Error("failed"); });
    startup.serving();
    startup.paint();
    const action = vi.fn();
    const probes = vi.fn(async () => {});
    startup.afterPaint("probes", async () => { await startup.waitFor("accounts"); await probes(); });
    for (let attempt = 0; attempt < 3; attempt++) {
      await startup.beforeRequest("POST", "/api/bots/b1/send")!.then(action);
      await expect(startup.waitFor("accounts")).resolves.toBeUndefined();
    }
    await startup.waitFor("probes");
    expect(action).toHaveBeenCalledTimes(3);
    expect(probes).toHaveBeenCalledOnce();
    expect(JSON.parse(write.mock.calls[0][0].slice(8))).toMatchObject({ errors: 1 });
    log.mockRestore();
  });

  it("holds writes and the pickers, not the chat list, for work the server started without", async () => {
    let listed!: () => void;
    const startup = createStartupTiming({ write: () => {} });
    startup.background("models", new Promise<void>((resolve) => { listed = resolve; }));
    expect(startup.beforeRequest("GET", "/api/bots")).toBeUndefined();
    const done = vi.fn();
    const held = [startup.waitFor("models"), ...[["POST", "/api/bots"], ["GET", "/api/instances"], ["GET", "/api/accounts"]].map(([method, path]) => startup.beforeRequest(method!, path!)!)]
      .map((wait) => wait.then(done));
    await new Promise(setImmediate);
    expect(done).not.toHaveBeenCalled();
    listed();
    await Promise.all(held);
    expect(done).toHaveBeenCalledTimes(4);
  });

  it("reads another PC's changes only once the model lists are in", async () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const start = source.indexOf("async function importProfileChanges()");
    let listed!: () => void;
    const startupTiming = createStartupTiming({ write: () => {} });
    startupTiming.background("models", new Promise<void>((resolve) => { listed = resolve; }));
    const folder = vi.fn(() => null);
    const pass: Promise<void> = runInNewContext(ts.transpile(`${source.slice(start, source.indexOf("\n}\n", start) + 2)}\nimportProfileChanges();`, { target: ts.ScriptTarget.ES2022 }), {
      startupTiming, profileSyncSettings: { get folder() { return folder(); } },
    });
    await new Promise(setImmediate);
    expect(folder).not.toHaveBeenCalled();
    listed();
    await pass;
    expect(folder).toHaveBeenCalledOnce();
  });

  it("holds immediate actions while snapshots and the paint signal stay available", async () => {
    let release!: () => void;
    const recovery = new Promise<void>((resolve) => { release = resolve; });
    const startup = createStartupTiming({ write: () => {} });
    startup.afterPaint("accounts", () => recovery);
    expect(startup.beforeRequest("GET", "/api/bots")).toBeUndefined();
    expect(startup.beforeRequest("POST", "/api/diag/cold-open")).toBeUndefined();
    expect(startup.beforeRequest("PUT", "/api/internal/google-account")).toBeUndefined();
    expect(startup.beforeRequest("PUT", "/api/internal/terminal-bridge")).toBeUndefined();
    expect(startup.beforeRequest("POST", "/api/attachments")).toBeUndefined();
    expect(startup.beforeRequest("PATCH", "/api/bots/b1")).toBeUndefined();
    for (const path of ["bots/b1/messages", "bots/b1/prewarm", "bots/b1/read", "bots/b1/tasks/t1/resume", "groups/g1/messages", "groups/g1/prewarm", "groups/g1/read", "bots/b1/interrupt", "groups/g1/interrupt", "joined/rooms/r1/stop", "joined/rooms/r1/read", "team/active", "diag/chat-switch"]) {
      expect(startup.beforeRequest("POST", `/api/${path}`), path).toBeUndefined();
    }
    expect(startup.beforeRequest("DELETE", "/api/bots/b1/queue/send-1")).toBeUndefined();
    expect([startup.starting("accounts", "models"), startup.starting("models")]).toEqual([true, false]);
    expect(startup.beforeRequest("PATCH", "/api/bots/b1/tasks/t1")).toBeDefined();
    expect(startup.beforeRequest("POST", "/api/accounts/acct_1/default")).toBeDefined();
    const action = vi.fn();
    const pending = startup.beforeRequest("POST", "/api/bots/b1/send")!.then(action);
    startup.paint();
    await Promise.resolve();
    expect(action).not.toHaveBeenCalled();
    release();
    await pending;
    expect(startup.starting("accounts", "models")).toBe(false);
    expect(action).toHaveBeenCalledOnce();
  });

  it("does not start deferred probes when the window closes before paint", async () => {
    const work = vi.fn(async () => {});
    const write = vi.fn();
    const startup = createStartupTiming({ write });
    startup.afterPaint("probes", work);
    startup.serving();
    startup.close();
    await startup.waitFor("probes");
    expect(work).not.toHaveBeenCalled();
    expect(JSON.parse(write.mock.calls[0][0].slice(8))).toMatchObject({ closed: 1 });
  });

  it("logs shutdown before serving without recording skipped task durations", async () => {
    const write = vi.fn();
    const work = vi.fn(async () => {});
    const startup = createStartupTiming({ write });
    startup.afterPaint("accounts", work);
    startup.close();
    await startup.waitFor("accounts");
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.parse(write.mock.calls[0][0].slice(8))).toMatchObject({ closed: 1 });
    expect(JSON.parse(write.mock.calls[0][0].slice(8))).not.toHaveProperty("accounts");
    expect(work).not.toHaveBeenCalled();
  });

  it("logs pending work once when shutdown interrupts a slow probe", async () => {
    const write = vi.fn();
    let release!: () => void;
    const startup = createStartupTiming({ write });
    startup.afterPaint("probes", () => new Promise<void>((resolve) => { release = resolve; }));
    startup.serving();
    startup.paint();
    await Promise.resolve();
    startup.close();
    expect(write).toHaveBeenCalledOnce();
    const record = JSON.parse(write.mock.calls[0][0].slice(8));
    expect(record).toMatchObject({ closed: 1, pending: 1, closedAt: expect.any(Number) });
    expect(record).not.toHaveProperty("checksReady");
    release();
    await startup.waitFor("probes");
    expect(write).toHaveBeenCalledOnce();
  });

  it("keeps the HTTP boot path independent of account probe completion", async () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const statement = source.split("\n").find((line) => line.startsWith("if (accounts.snapshot.length") && line.includes("accountRuntime.restore"));
    expect(statement).toBeTruthy();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const restore = vi.fn(() => blocked);
    const startupTiming = createStartupTiming({ write: () => {} });
    let ready = false;
    const boot = runInNewContext(`(async () => { ${statement} })()`, {
      accounts: { snapshot: [{}], drains: {} }, accountRuntime: { restore }, startupTiming,
      terminalBridgeAccess: null, restoreStartupAccounts: async (_access: unknown, restore: () => Promise<void>) => restore(),
    }) as Promise<void>;
    void boot.then(() => { ready = true; });
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(ready).toBe(true);
      expect(restore).not.toHaveBeenCalled();
      startupTiming.paint();
      await Promise.resolve();
      expect(restore).toHaveBeenCalledOnce();
    } finally {
      release();
      await boot;
      await startupTiming.waitFor("accounts");
    }
  });

  it("turns on worker routing at startup for a saved OpenAI key alone", async () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const statement = source.split("\n").find((line) => line.startsWith("if (accounts.snapshot.length") && line.includes("accountRuntime.restore"));
    const access = { url: "http://127.0.0.1:9", token: "host" };
    const restoreStartupAccounts = vi.fn(async () => {});
    const startupTiming = createStartupTiming({ write: () => {} });
    runInNewContext(statement!, { accounts: { snapshot: [], drains: {} }, accountRuntime: { restore: async () => {} }, startupTiming,
      terminalBridgeAccess: access, restoreStartupAccounts, codexCreditFor: () => ({ key: "fixture" }) });
    startupTiming.paint();
    await startupTiming.waitFor("accounts");
    expect(restoreStartupAccounts).toHaveBeenCalledWith(access, expect.any(Function));
  });

  it("waits for paint instead of racing it with the boot probe timer", async () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const start = source.search(/(?:startupTiming.afterPaint\("probes"|void serverServing.then\(\(\) => setTimeout)/);
    const statement = source.slice(start, source.indexOf("hostShutdown =", start));
    const schedule = vi.fn(() => ({ unref() {} }));
    const startupTiming = createStartupTiming({ write: () => {} });
    const describeInstances = vi.fn(async () => []);
    const warmEngines = vi.fn(async () => {});
    runInNewContext(statement, {
      startupTiming, serverServing: Promise.resolve(), setTimeout: schedule, describeInstances,
      signInWarm: { arm: vi.fn() }, warmEngines, warmGates: {}, warmWanted: () => [],
      registry: { describeCached: async () => [] }, rememberAutomaticAvailability() {},
      broadcast() {}, botAccounts: { pickerInstances: (value: unknown) => value, accountInstances: (value: unknown) => value },
      withRateLimits: (value: unknown) => value, defaultSelection: async () => ({}), bootSelection: {}, console,
    });
    await Promise.resolve();
    expect(schedule).not.toHaveBeenCalled();
    expect(describeInstances).not.toHaveBeenCalled();
    startupTiming.paint();
    await startupTiming.waitFor("probes");
    expect(describeInstances).toHaveBeenCalledOnce();
    expect(warmEngines).toHaveBeenCalledOnce();
  });

  it("does not await the native worker bridge before installing HTTP handlers", async () => {
    const text = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const source = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true);
    const statement = source.statements.filter((node) => (ts.isIfStatement(node) || ts.isExpressionStatement(node)) && /(?:enableWorkerAccounts|restoreStartupAccounts)\(/.test(node.getText(source))).map((node) => node.getText(source)).join("\n");
    expect(statement).toBeTruthy();
    let release!: () => void;
    const enableWorkerAccounts = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const restore = vi.fn(async () => {});
    const startupTiming = createStartupTiming({ write: () => {} });
    let ready = false;
    const boot = runInNewContext(`(async () => { ${statement}; ready(); })()`, {
      accounts: { snapshot: [{}], drains: {} }, terminalBridgeAccess: null, startupTiming,
      enableWorkerAccounts, console,
      accountRuntime: { restore }, restoreStartupAccounts: async () => { await enableWorkerAccounts(); await restore(); },
      ready: () => { ready = true; },
    }) as Promise<void>;
    try {
      await Promise.resolve();
      expect(ready).toBe(true);
      expect(enableWorkerAccounts).not.toHaveBeenCalled();
      startupTiming.paint();
      await Promise.resolve();
      expect(enableWorkerAccounts).toHaveBeenCalledOnce();
      expect(restore).not.toHaveBeenCalled();
    } finally {
      release?.();
      await boot;
      await startupTiming.waitFor("accounts");
    }
    expect(restore).toHaveBeenCalledOnce();
  });

  it("keeps worker launch behind account recovery", async () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const start = source.indexOf('if (method === "POST" && path === "/api/internal/worker-launch")');
    const route = source.slice(start, source.indexOf("// The show_image tool", start));
    let release!: () => void;
    const startupTiming = createStartupTiming({ write: () => {} });
    startupTiming.afterPaint("accounts", () => new Promise<void>((resolve) => { release = resolve; }));
    const workerLaunchResponse = vi.fn(async () => ({ status: 200, body: {} }));
    const pending = runInNewContext(`(async () => { ${route} })()`, {
      method: "POST", path: "/api/internal/worker-launch", startupTiming, workerLaunchResponse,
      terminalBridgeAccess: null, req: { headers: {} }, readBody: async () => ({}), workerLaunch: {}, paneOwners: { claim() {} }, res: {}, json() {},
    }) as Promise<void>;
    expect(workerLaunchResponse).not.toHaveBeenCalled();
    startupTiming.paint();
    await Promise.resolve();
    expect(workerLaunchResponse).not.toHaveBeenCalled();
    release();
    await pending;
    expect(workerLaunchResponse).toHaveBeenCalledOnce();
  });

  it.each([["cached", "none"], ["cached", "restoring"], ["refresh", "restored"], ["refresh", "failed"]])("answers a %s instance read while accounts are %s, a refresh only once they settle", async (probe, accounts) => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const start = source.indexOf('if (method === "GET" && path === "/api/instances")');
    const statement = source.slice(start, source.indexOf("// ── app config", start));
    let release!: () => void;
    let restore!: () => void;
    const startupTiming = createStartupTiming({ write: () => {} });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    if (accounts !== "none") startupTiming.afterPaint("accounts", async () => {
      await new Promise<void>((resolve) => { restore = resolve; });
      if (accounts === "failed") throw new Error("restore failed");
    });
    startupTiming.afterPaint("probes", () => new Promise<void>((resolve) => { release = resolve; }));
    const describeInstances = vi.fn(async (_probe: string) => []);
    const pending = runInNewContext(`(async () => { ${statement} })()`, {
      method: "GET", path: "/api/instances", startupTiming, url: new URL(`http://localhost/api/instances${probe === "refresh" ? "?refresh=1" : ""}`),
      describeInstances, instanceChecks: { describe: () => describeInstances("cached") }, resetPathCache() {}, withRateLimits: (value: unknown) => value,
      rememberAutomaticAvailability() {}, json() {}, res: {},
      botAccounts: { pickerInstances: (value: unknown) => value, accountInstances: (value: unknown) => value },
    }) as Promise<void>;
    try {
      await new Promise(setImmediate);
      if (probe === "cached") expect(describeInstances).toHaveBeenCalledExactlyOnceWith("cached");
      else {
        expect(describeInstances).not.toHaveBeenCalled();
        startupTiming.paint();
        await Promise.resolve();
        expect(describeInstances).not.toHaveBeenCalled();
        restore();
        await new Promise(setImmediate);
        expect(describeInstances).toHaveBeenCalledExactlyOnceWith("refresh");
      }
      await pending;
    } finally {
      startupTiming.paint();
      await Promise.resolve();
      restore?.();
      release?.();
      await pending;
      log.mockRestore();
    }
    expect(describeInstances).toHaveBeenCalledOnce();
  });

  it.each([{}, { paneNoteWake: true }])("holds an internal turn claim until account restore completes: %j", async (opts) => {
    const text = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const source = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true);
    const turn = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "startTurn")!;
    const start = text.indexOf("async function startClaimedTurn(");
    const body = ts.transpile(text.slice(text.indexOf("{\n", start) + 2, text.indexOf("  if (!lane && !opts?.limitWaitId", start)), { target: ts.ScriptTarget.ES2022 });
    const task = { threadId: "t1" };
    const startupTiming = createStartupTiming({ write: () => {} });
    let release!: () => void;
    startupTiming.afterPaint("accounts", () => new Promise<void>((resolve) => { release = resolve; }));
    const dispatch = vi.fn();
    const claims = new Set<string>();
    const startTurn = runInNewContext(`${ts.transpile(turn.getText(source), { target: ts.ScriptTarget.ES2022 })}
      async function startClaimedTurn(botId, text, opts, lane = false) { ${body} dispatch(botId, text, opts); return {}; } startTurn`, {
      startupTiming, engineReady: () => startupTiming.waitFor("accounts"), turnStartedByUser, applyPendingModel, currentTurnTrace, traceClaimedTurn, currentTurnEpoch: () => 0, queueMark, dispatch, isSendCancelled,
      notesOff: new Set(), preparingSends: new Map(), workStarts: new Map(), hostShutdownStarted: false,
      store: { bot: () => ({ threadId: task.threadId }), taskByThread: () => task, activeLeaf: () => null }, turnStartClaims: claims,
      tryClaimTurnStart: (id: string) => { if (claims.has(id)) return false; claims.add(id); return true; },
      takeStartingHold: () => () => {},
      busyRejection: (message: string) => new Error(message), queueMicrotask() {}, laneKey, roomLanes: createRoomLanes(),
      voiceRequests: new VoiceRequests(() => {}), isBusyRejection: () => false,
    }) as (botId: string, text: string, opts: object) => Promise<void>;
    const pending = startTurn("b1", "queued", opts);
    expect(dispatch).not.toHaveBeenCalled();
    await expect(startTurn("b1", "duplicate", opts)).rejects.toThrow("already working");
    startupTiming.paint();
    await Promise.resolve();
    expect(dispatch).not.toHaveBeenCalled();
    release();
    await pending;
    expect(dispatch).toHaveBeenCalledExactlyOnceWith("b1", "queued", opts);
    expect(claims.size).toBe(0);
  });

  it.each(["stop", "send"])("preserves the turn boundary during account recovery: %s", async (action) => {
    const text = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const source = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true);
    const turn = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "startClaimedTurn") as ts.FunctionDeclaration;
    const statements = turn.body!.statements;
    const accepted = statements.findIndex((node) => node.getText(source).startsWith("if (!lane && !opts?.limitWaitId"));
    const prefix = statements.slice(0, accepted).map((node) => node.getText(source)).join("\n");
    const folding = statements.findIndex((node) => node.getText(source).startsWith("const folded ="));
    const folded = statements.slice(folding - 1, folding + 1).map((node) => node.getText(source)).join("\n");
    const stopped = statements.find((node) => ts.isIfStatement(node) && node.expression.getText(source) === "!ownsSend()" && ts.isBlock(node.thenStatement))!.getText(source);
    const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    const bot = store.createBot({}, { seedMessages: false });
    const threadId = bot.threadId;
    let epoch = 0;
    let release!: () => void;
    const startupTiming = createStartupTiming({ write: () => {} });
    startupTiming.afterPaint("accounts", () => new Promise<void>((resolve) => { release = resolve; }));
    const dispatch = vi.fn();
    _resetSteerQueue();
    const pending = runInNewContext(`(async () => { ${ts.transpile(`${prefix}\n${folded}\n${stopped}\ndispatch(folded);`, { target: ts.ScriptTarget.ES2022 })} })()`, {
      botId: bot.id, bot, threadId, text: "", opts: {}, lane: false, webhook: false, reportTurn: false, store, startupTiming, engineReady: () => startupTiming.waitFor("accounts"), turnStartedByUser, queueMark, foldPeerQueuedSends, foldedOwners: [], isSendCancelled, currentTurnTrace,
      instance: { adapter: { capabilities: { queueing: false } } },
      currentTurnEpoch: () => epoch, workStarts: new Map(), hostShutdownStarted: false, logSummaryWait() {}, startedTurn() {}, userMessage: {}, dispatch, memoryLookup: { release() {} }, laneKey, roomLanes: createRoomLanes(),
    }) as Promise<void>;
    try {
      startupTiming.paint();
      await Promise.resolve();
      expect(dispatch).not.toHaveBeenCalled();
      if (action === "stop") epoch += 1;
      else queueSteeredMessage(bot.id, threadId, "during recovery");
      release();
      await pending;
      if (action === "stop") expect(dispatch).not.toHaveBeenCalled();
      else {
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(["during recovery"]);
        expect(store.messagesFor(threadId).map((message) => message.text)).toEqual(["during recovery"]);
        expect(_queuedCount(threadId)).toBe(0);
      }
    } finally {
      release?.();
      await pending;
      _resetSteerQueue();
    }
  });
});
