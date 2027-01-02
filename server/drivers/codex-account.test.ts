import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { testHome } from "../testing/test-home.ts";

const { calls, children, wait, retire, kill, probe } = vi.hoisted(() => ({
  calls: [] as { method: string }[], children: [] as EventEmitter[],
  probe: { failure: "", account: { type: "chatgpt", email: "stub@example.com" } as { type: string; email?: string } | null },
  wait: vi.fn(async () => {}), retire: vi.fn(), kill: vi.fn((child: EventEmitter) => child.emit("close", 0)),
}));
vi.mock("../procs.ts", async (original) => ({
  ...await original<typeof import("../procs.ts")>(),
  cliRevision: () => null,
  execCli: (_cli: string, args: string[], _options: unknown, callback: (error: null, stdout: string) => void) => callback(null, args[0] === "--version" ? "codex-cli test" : "Logged in using ChatGPT"),
  killCliTree: kill,
  spawnCli: () => {
    const stdout = new PassThrough();
    let client = "";
    const child = Object.assign(new EventEmitter(), {
      stdout, stderr: new PassThrough(), exitCode: null, signalCode: null,
      stdin: new Writable({ write(chunk, _encoding, done) {
        const request = JSON.parse(String(chunk));
        calls.push(request);
        if (request.method === "initialize") client = request.params.clientInfo.name;
        if (request.method === "account/read" && client === "wink_accounts" && probe.failure) {
          queueMicrotask(() => {
            if (probe.failure === "close") child.emit("close", 1);
            else if (probe.failure === "rpc") stdout.write(`${JSON.stringify({ id: request.id, error: { code: -1, message: "probe failed" } })}\n`);
          });
          done();
          return;
        }
        const result = request.method === "model/list" ? { data: [{ id: "gpt-6.1-sol", isDefault: true }], nextCursor: null }
          : request.method === "account/read" ? { account: probe.account }
            : request.method === "account/rateLimits/read" ? { rateLimits: {} }
              : request.method === "thread/start" ? { thread: { id: "native" } }
                : request.method === "turn/start" ? { turn: { id: "turn" } } : {};
        if (request.id !== undefined) queueMicrotask(() => stdout.write(`${JSON.stringify({ id: request.id, result })}\n`));
        if (client === "wink_text" && request.method === "turn/start") queueMicrotask(() => stdout.write(`${JSON.stringify({ method: "item/completed", params: { item: { type: "agentMessage", id: "reply", text: "ok" } } })}\n`));
        if (request.method === "turn/start") queueMicrotask(() => stdout.write(`${JSON.stringify({ method: "turn/completed", params: { threadId: "native", turn: { id: "turn", status: "completed" } } })}\n`));
        done();
      } }),
    });
    children.push(child);
    return child;
  },
}));
vi.mock("./codex-catalog.ts", async (original) => ({
  ...await original<typeof import("./codex-catalog.ts")>(),
  awaitDyingAppServers: wait, retireAppServer: retire,
}));

import { readUsageRpc } from "../usage-refresh.ts";
import { SIGN_IN_ANSWER_MS } from "./auth-status.ts";
import { CodexDriver } from "./codex.ts";
import { codexAccount, codexLoginKey, codexTurnAuth, parseCodexAccount } from "./codex-account.ts";
import { recordEvents } from "../testing/events.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const child of children.splice(0)) child.emit("close", 0);
  calls.splice(0);
  vi.clearAllMocks();
  probe.failure = "";
  probe.account = { type: "chatgpt", email: "stub@example.com" };
});

it("binds a wait to the original user and workspace without relying on the display name", () => {
  const home = join(testHome(), "wait-auth");
  mkdirSync(home, { recursive: true });
  const auth = (sub: string, account_id: string, iat: number) => {
    const claims = Buffer.from(JSON.stringify({ sub, iat, name: "Shared label" })).toString("base64url");
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { id_token: "x." + claims + ".x", account_id } }));
    return codexTurnAuth({ CODEX_HOME: home });
  };
  const original = auth("one", "team", 1);
  const replacement = auth("two", "team", 2);
  const key = codexLoginKey(original);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(codexLoginKey(replacement)).not.toBe(key);
  expect(codexLoginKey(auth("one", "personal", 2))).not.toBe(key);
  expect(codexLoginKey(auth("one", "team", 2))).toBe(key);
  expect(codexLoginKey({ tokens: { id_token: "invalid" } })).toBeUndefined();
  expect(codexLoginKey(undefined)).toBeUndefined();
});

it("checks a continuation after the handshake before giving the CLI any history", async () => {
  const instance = await CodexDriver.create({ instanceId: "codex", displayName: "Codex", enabled: true, config: { cli: "stub-codex", fullAuto: false }, environment: {} });
  try {
    const events = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "paused", text: "saved instruction", resumeCursor: "previous",
      canContinue: () => !calls.some(call => call.method === "initialize") });
    expect(await events.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(calls.some(call => /^(thread|turn)\//.test(call.method))).toBe(false);
  } finally { await instance.dispose(); }
});

it("keeps base catalog, snapshots and turns free of account RPCs and extra spawns", async () => {
  const home = join(testHome(), ".codex");
  mkdirSync(home, { recursive: true });
  const token = `header.${Buffer.from(JSON.stringify({ email: "base@example.com" })).toString("base64url")}.signature`;
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { id_token: token } }));
  const instance = await CodexDriver.create({ instanceId: "codex", displayName: "Codex", enabled: true, config: { cli: "stub-codex", fullAuto: false }, environment: { CODEX_HOME: home } });
  try {
    expect(calls.some((call) => call.method === "account/read")).toBe(false);
    expect(children).toHaveLength(1);
    expect(await instance.snapshot({ refresh: true })).toMatchObject({ authenticated: true, account: "base@example.com" });
    expect(children).toHaveLength(1);
    wait.mockClear();
    await instance.adapter.sendTurn({ threadId: "base", text: "hello" });
    expect(wait).toHaveBeenCalledTimes(1);
    expect(children).toHaveLength(2);
    expect(calls.some((call) => call.method === "account/read")).toBe(false);
  } finally { await instance.dispose(); }
});

it.each([false, true])("coordinates usage-refresh retirement only for accounts (%s)", async (managed) => {
  const account = managed ? { id: "acct_test", of: "codex", home: join(testHome(), "managed"), generation: 1 } : undefined;
  await readUsageRpc("stub-codex", {}, account);
  expect(wait).toHaveBeenCalledTimes(managed ? 1 : 0);
  expect(retire).toHaveBeenCalledTimes(managed ? 1 : 0);
  expect(kill).toHaveBeenCalledTimes(managed ? 0 : 1);
  expect(calls.some((call) => call.method === "account/read")).toBe(managed);
});

it("keeps account admission in the managed catalog and snapshot", async () => {
  const account = { id: "acct_test", of: "codex", home: join(testHome(), "managed"), generation: 1 };
  const instance = await CodexDriver.create({ instanceId: account.id, displayName: "Codex", enabled: true, config: { cli: "stub-codex", fullAuto: false }, environment: {}, account });
  try {
    expect(calls.some((call) => call.method === "account/read")).toBe(true);
    expect(await instance.snapshot({ refresh: true })).toMatchObject({ authenticated: true, account: "stub@example.com" });
  } finally { await instance.dispose(); }
});

it("does not spawn an account reader for a refreshed base snapshot", async () => {
  const instance = await CodexDriver.create({ instanceId: "codex", displayName: "Codex", enabled: true, config: { cli: "stub-codex", fullAuto: false }, environment: {} });
  try {
    const count = children.length;
    expect(await instance.snapshot({ refresh: true })).toMatchObject({ authenticated: true });
    expect(children).toHaveLength(count);
  } finally { await instance.dispose(); }
});

it.each(["rpc", "close", "timeout"])("preserves unknown authentication after a managed %s failure", async (failure) => {
  const account = { id: "acct_test", of: "codex", home: join(testHome(), "managed"), generation: 1 };
  const instance = await CodexDriver.create({ instanceId: account.id, displayName: "Codex", enabled: true, config: { cli: "stub-codex", fullAuto: false }, environment: {}, account });
  try {
    probe.failure = failure;
    expect(await instance.snapshot({ refresh: true })).toMatchObject({ state: "available", authenticated: undefined });
  } finally { await instance.dispose(); }
});

it.each(["renew", "swap", "remove", "keychain"])("retires a slow managed check and allows only the confirmed login (%s)", async (change) => {
  const account = { id: "acct_test", of: "codex", home: join(testHome(), change), generation: 1, identity: parseCodexAccount({ account: probe.account }).identity };
  mkdirSync(account.home, { recursive: true });
  const file = join(account.home, "auth.json");
  const login = (email: string, iat: number) => writeFileSync(file, JSON.stringify({ auth_mode: "chatgpt", tokens: {
    id_token: "x." + Buffer.from(JSON.stringify({ email, iat })).toString("base64url") + ".x",
  } }));
  if (change !== "keychain") login("stub@example.com", 1);
  writeFileSync(join(account.home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6.1-sol" }] }));
  const turns = () => calls.filter(call => call.method === "turn/start").length;
  const instance = await CodexDriver.create({ instanceId: account.id, displayName: "Codex", enabled: true, config: { cli: "stub-codex", fullAuto: false }, environment: {}, account });
  try {
    expect((await instance.snapshot()).authenticated).toBe(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    probe.failure = "timeout";
    const readers = children.length;
    const check = instance.snapshot({ refresh: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(children).toHaveLength(readers + 1);
    await vi.advanceTimersByTimeAsync(SIGN_IN_ANSWER_MS);
    vi.useRealTimers();
    await check;
    expect(kill).toHaveBeenCalledWith(children.at(-1));
    if (change === "remove") rmSync(file);
    else if (change !== "keychain") login(change === "swap" ? "someone@example.com" : "stub@example.com", 2);
    const events = recordEvents(instance.adapter);
    if (change !== "renew") {
      if (change === "swap") probe.account = { type: "chatgpt", email: "someone@example.com" };
      await expect(instance.generateText!("blocked")).rejects.toThrow("Sign in");
      const send = instance.adapter.sendTurn({ threadId: "out", text: "blocked" });
      if (change === "swap") {
        await send;
        expect(await events.until(event => event.type === "turn.completed")).toMatchObject({ ok: false });
      } else await expect(send).rejects.toThrow("Sign in");
      expect(turns()).toBe(0);
      return;
    }
    await expect(instance.generateText!("hello")).resolves.toBe("ok");
    await instance.adapter.sendTurn({ threadId: "slow", text: "hello" });
    await events.until(event => event.type === "turn.completed");
    expect(turns()).toBe(2);
    for (const failure of ["close", "rpc"]) {
      probe.failure = failure;
      await instance.snapshot({ refresh: true });
      await expect(instance.generateText!("still here")).resolves.toBe("ok");
    }
    probe.failure = "";
    probe.account = null;
    await instance.snapshot({ refresh: true });
    await expect(instance.generateText!("blocked")).rejects.toThrow("Sign in");
    await expect(instance.adapter.sendTurn({ threadId: "out", text: "blocked" })).rejects.toThrow("Sign in");
    expect(turns()).toBe(4);
  } finally { await instance.dispose(); }
});

it.each([
  { login: { type: "chatgpt", email: "other@example.com" }, message: "This account is signed out. Sign in again, then send your message." },
  { login: null, message: "This account is signed out. Sign in again, then send your message." },
  { login: { type: "chatgpt" }, message: "This account's sign-in isn't confirmed yet." },
])("explains a refused new chat before sharing any text ($login)", async ({ login, message }) => {
  const account = { id: "acct_test", of: "codex", home: join(testHome(), "managed"), generation: 1, identity: parseCodexAccount({ account: probe.account }).identity };
  const instance = await CodexDriver.create({ instanceId: account.id, displayName: "Codex", enabled: true, config: { cli: "stub-codex", fullAuto: false }, environment: {}, account });
  try {
    expect((await instance.snapshot()).authenticated).toBe(true);
    probe.account = login;
    const events = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "fresh", text: "private" });
    expect(await events.until(event => event.type === "turn.completed")).toMatchObject({ ok: false });
    expect(calls.some(call => /^(thread|turn)\//.test(call.method))).toBe(false);
    expect(events.events.filter(event => event.type === "runtime.error")).toEqual([expect.objectContaining({ threadId: "fresh", message })]);
  } finally { await instance.dispose(); }
});

it.each([null, { type: "apikey" }])("still rejects a known non-ChatGPT account (%j)", async (value) => {
  const account = { id: "acct_test", of: "codex", home: join(testHome(), "managed"), generation: 1 };
  const instance = await CodexDriver.create({ instanceId: account.id, displayName: "Codex", enabled: true, config: { cli: "stub-codex", fullAuto: false }, environment: {}, account });
  try {
    probe.account = value;
    expect(await instance.snapshot({ refresh: true })).toMatchObject({ authenticated: false });
  } finally { await instance.dispose(); }
});

it.each([
  [{ tokens: { id_token: `x.${Buffer.from('{"email":"base@example.com"}').toString("base64url")}.x` } }, "base@example.com"],
  [{ tokens: { id_token: `x.${Buffer.from('{"name":"Personal"}').toString("base64url")}.x` } }, "Personal"],
  [{ auth_mode: "apikey", tokens: { id_token: "x.e30.x" } }, undefined],
  [{ tokens: { id_token: "malformed" } }, undefined],
])("preserves the base auth-file label (%j)", (auth, label) => {
  const home = join(testHome(), ".codex");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "auth.json"), JSON.stringify(auth));
  expect(codexAccount({ CODEX_HOME: home })).toBe(label);
});
