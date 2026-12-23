import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountService } from "./accounts.ts";
import { BotAccounts } from "./bot-accounts.ts";
import { DATA_DIR, instanceConfigs } from "./config.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import * as auth from "./drivers/antigravity-auth.ts";
import { helperHome } from "./drivers/antigravity-home.ts";
import { GEMINI_KEY_ENV } from "./gemini-key-mode.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { KeepGoing, type KeepGoingDeps } from "./keep-going.ts";
import { createMemorySleep, SLEEP_IDLE_MS } from "./memory-sleep.ts";
import type { Store } from "./store.ts";
import { inlineSummarizer } from "./summary-build.ts";
import { summaryInstance } from "./summary-instance.ts";
import { recordEvents } from "./testing/events.ts";
import { createFixtureHome, removeTestData, testHome } from "./testing/test-home.ts";
import { createUsageRefresh } from "./usage-refresh.ts";
import { writeMemoryFile } from "./workspace.ts";

// The real pool starts no waiting process on a PC short of memory.
vi.mock("./drivers/warm-pool.ts", async (original) => {
  const actual = await original<typeof import("./drivers/warm-pool.ts")>();
  const warmPool = actual.createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 });
  // every test's registry runs the app's final closeAll on dispose
  const closeAll = warmPool.closeAll.bind(warmPool);
  warmPool.closeAll = (reason, opts = {}) => closeAll(reason, { ...opts, final: false });
  return { ...actual, warmPool };
});

const cli = fileURLToPath(new URL("./testing/fake-agy-cli.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./testing/fixtures/agy-usage-live.jsonl", import.meta.url));
const MAIN_LOGS = join(testHome(), ".gemini", "antigravity-cli", "log");
const SIGNED_OUT = "Gemini is not signed in.";
/** What Wink keeps while background work is held for one home. */
const holdFile = (root = home) => join(helperHome({ HOME: root }, DATA_DIR), "gemini-sign-in-hold");

let dir: string;
let home: string;
let environment: Record<string, string>;
let registry: ProviderRegistry;

const says = (mode: "ok" | "unified" | "dead" | "touched" | "offline") => writeFileSync(environment.FAKE_AGY_AUTH_FILE, mode);
const calls = (): Array<{ home: string; page: boolean }> => existsSync(environment.FAKE_AGY_CALLS)
  ? readFileSync(environment.FAKE_AGY_CALLS, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
const pages = () => calls().filter(call => call.page).length;
const signedInFiles = (root: string, marker = true, text = "fixture") => {
  const token = join(root, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
  mkdirSync(dirname(token), { recursive: true });
  writeFileSync(token, text);
  if (marker) writeFileSync(token + "-session", "");
  return token;
};
const logName = (at: number) => {
  const local = new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString();
  return `cli-${local.slice(0, 10).replaceAll("-", "")}_${local.slice(11, 19).replaceAll(":", "")}.log`;
};
const signInLog = (root: string, at: number, line = "applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=") => {
  const logs = join(root, ".gemini", "antigravity-cli", "log");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, logName(at)), line + "\n");
};
const load = async (extra: Record<string, unknown> = {}) => {
  registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load({ gemini: { driver: "antigravityAgent", config: { cli }, account: { id: "gemini", of: "antigravity", generation: 1, home }, environment, ...extra } });
  return registry.get("gemini")!;
};
const main = (extra: Record<string, unknown> = {}) => load({ account: undefined, ...extra });
const usage = () => createUsageRefresh({ throttleMs: 0, accountRun: (id, run) => registry.get(id)?.unattended?.(run) ?? run() })(
  "antigravityAgent", { instanceId: "gemini", cli, environment, account: registry.get("gemini")!.account });
let chats = 0;
const chat = async (attended?: false) => {
  const { adapter } = registry.get("gemini")!;
  const events = recordEvents(adapter);
  const threadId = `page-${++chats}`;
  try {
    await adapter.sendTurn({ threadId, text: "hello", attended });
    const done = await events.until(event => event.type === "turn.completed" && event.threadId === threadId);
    return { done, error: events.events.find(event => event.type === "runtime.error") };
  } finally { events.stop(); }
};

beforeEach(() => {
  dir = createFixtureHome("sign-in-page-");
  home = join(dir, "home");
  mkdirSync(home);
  environment = { FAKE_AGY_CALLS: join(dir, "calls.jsonl"), FAKE_AGY_AUTH_FILE: join(dir, "auth"), FAKE_AGY_USAGE_FIXTURE: fixture };
  says("ok");
});
afterEach(async () => {
  await registry.disposeAll();
  removeTestData(MAIN_LOGS);
  vi.restoreAllMocks();
  removeTestData(join(DATA_DIR, "agy-home"));
  rmSync(join(DATA_DIR, "gemini-sign-in-refused"), { force: true });
});

it("tidies memory on an added account whose sign-in has its own session marker, without Google's page", async () => {
  says("unified");
  const bases = { antigravity: { driver: "antigravityAgent", config: { cli }, environment } };
  const accounts = new AccountService(dir, () => bases);
  const extra = await accounts.identify((await accounts.add("antigravity")).id, "second");
  signedInFiles(extra.home);
  await accounts.setDefault("antigravity", extra.id);
  registry = new ProviderRegistry([AntigravityDriver]);
  await registry.load(instanceConfigs({ instances: bases }, accounts.snapshot));
  await registry.describe();
  const bots = new BotAccounts(accounts, registry, {} as Store, { captured: () => null });
  const bot = "bot-sign-in-page";
  writeMemoryFile(bot, "# Memory\n\n- Uses pnpm\n- Lives in Seoul\n");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const sleep = createMemorySleep({ dataDir: dir, bots: () => [bot], live: () => true, enabled: () => true, busy: () => false, changed: () => {},
    judges: () => ({ claude: async () => "{}", gemini: bots.dreamJudges().gemini }) });
  try {
    vi.advanceTimersByTime(SLEEP_IDLE_MS);
    vi.useRealTimers();
    await sleep.idle();
  } finally {
    vi.useRealTimers();
    sleep.dispose();
  }
  expect(calls()).toEqual([{ home: expect.stringContaining("agy-home"), page: false }]);
});

describe("never signed in", () => {
  it.each(["an added account", "the main account"])("opens one page for %s, then holds every kind of background work, and never a chat", async (kind) => {
    says("dead");
    vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false });
    const live = await (kind === "the main account" ? main() : load());
    await expect(live.generateText!("hi")).rejects.toThrow("authentication required");
    await live.prepare!(undefined, { threadId: "prepared", fresh: { cwd: dir } });
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    expect(await usage()).toMatchObject({ error: "Sign in again in Antigravity" });
    expect(calls()).toHaveLength(1);
    expect((await chat()).done).toMatchObject({ ok: false });
    expect(calls()).toHaveLength(2);
    says("ok");
    expect((await chat()).done).toMatchObject({ ok: true });
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
  });
});

describe("never stops someone who may be signed in", () => {
  it.each([
    ["Wink finds nothing saved", async () => ({ found: [], unknown: false })],
    ["the check cannot tell", async () => ({ found: [], unknown: true })],
    ["the check fails", async () => { throw Error("keyring"); }],
  ] as const)("runs when %s", async (_, read) => {
    vi.spyOn(auth, "readAntigravityKeyring").mockImplementation(read as never);
    const live = await main();
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
    expect((await usage()).report?.windows.length).toBeGreaterThan(0);
    expect((await chat()).done).toMatchObject({ ok: true });
  });

  it.each(["AGY_ADC_AUTH", "AGY_LLM_GATEWAY_URL"])("runs with %s, which saves no sign-in", async (name) => {
    vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false });
    const live = await main({ environment: { ...environment, [name]: "1" } });
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
    expect((await chat()).done).toMatchObject({ ok: true });
  });

  it("runs on a saved Gemini key, also after a background call waited on the Google sign-in", async () => {
    vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false });
    says("dead");
    await expect((await main()).generateText!("hi")).rejects.toThrow();
    expect(existsSync(holdFile(testHome()))).toBe(true);
    await registry.disposeAll();
    says("ok");
    const live = await main({ config: { cli, auth: "key" }, environment: { ...environment, [GEMINI_KEY_ENV]: "fixture" } });
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
    expect((await chat()).done).toMatchObject({ ok: true });
  });

  it("runs a chat on a saved sign-in that agy refused earlier", async () => {
    signedInFiles(home);
    writeFileSync(join(home, "gemini-sign-in-refused"), new Date().toISOString() + "\nconfirmed\n");
    await load();
    expect((await chat()).done).toMatchObject({ ok: true });
  });
});

describe("a saved sign-in that died", () => {
  beforeEach(() => { signedInFiles(home); });

  it("opens Google's page once, holds text calls and usage across a restart, and never holds a chat", async () => {
    says("dead");
    await expect((await load()).generateText!("hi")).rejects.toThrow();
    expect(pages()).toBe(1);
    await registry.disposeAll();
    const live = await load();
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    expect(await usage()).toMatchObject({ error: "Sign in again in Antigravity" });
    expect(calls()).toHaveLength(1);
    await chat();
    expect(calls()).toHaveLength(2);
    says("ok");
    expect((await chat()).done).toMatchObject({ ok: true });
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
  });

  it("holds after a usage check waited, until the account signs in again", async () => {
    says("dead");
    const live = await load();
    await usage();
    expect(pages()).toBe(1);
    await usage();
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    expect(calls()).toHaveLength(1);
    says("ok");
    (await live.signingIn!())(true);
    expect((await usage()).report?.windows.length).toBeGreaterThan(0);
  });

  it("holds after a waiting process waited", async () => {
    says("dead");
    const live = await load();
    const open = (threadId: string) => live.prepare!(undefined, { threadId, fresh: { cwd: dir } });
    await open("waiting-1");
    await vi.waitFor(() => expect(existsSync(holdFile())).toBe(true), { timeout: 10_000 });
    await open("waiting-2");
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    expect(calls()).toHaveLength(1);
  });

  it("does not count a network failure or an ordinary timeout", async () => {
    says("offline");
    const live = await load();
    await expect(live.generateText!("hi")).rejects.toThrow();
    await usage();
    expect(calls()).toHaveLength(2);
    says("ok");
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
    await registry.disposeAll();
    const slow = await load({ environment: { ...environment, FAKE_AGY_DELAY_MS: "20000" } });
    await expect(slow.generateText!("hi", { timeoutMs: 1_500 })).rejects.toThrow("timed out");
    expect(existsSync(holdFile())).toBe(false);
  });

  it("holds only its own home when two entries each have one", async () => {
    const homes = ["first", "second"].map(name => {
      const root = join(dir, name);
      signedInFiles(root);
      return root;
    });
    const entry = (root: string) => main({ environment: { ...environment, HOME: root, USERPROFILE: root } });
    says("dead");
    await expect((await entry(homes[0]!)).generateText!("hi")).rejects.toThrow();
    await registry.disposeAll();
    says("ok");
    const second = await entry(homes[1]!);
    expect((await usage()).report?.windows.length).toBeGreaterThan(0);
    await expect(second.generateText!("hi")).resolves.toBe("done from fake agy");
    await registry.disposeAll();
    await expect((await entry(homes[0]!)).generateText!("hi")).rejects.toThrow(SIGNED_OUT);
  });

  it("does not count an earlier page again when the clock was set back to another time zone", async () => {
    says("dead");
    const live = await load();
    await expect(live.generateText!("hi")).rejects.toThrow();
    // the name agy gave that log when the local clock was a day ahead
    const logs = join(helperHome({ HOME: home }, DATA_DIR), ".gemini", "antigravity-cli", "log");
    for (const name of readdirSync(logs)) renameSync(join(logs, name), join(logs, logName(Date.now() + 86_400_000)));
    says("ok");
    (await live.signingIn!())(true);
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
    expect((await usage()).report?.windows.length).toBeGreaterThan(0);
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
  });

  it("still holds when an earlier sign-in reads as later after such a change", async () => {
    signInLog(home, Date.now() + 86_400_000);
    says("dead");
    const live = await load();
    await expect(live.generateText!("hi")).rejects.toThrow();
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    expect(calls()).toHaveLength(1);
  });

  it.each(["AGY_LLM_GATEWAY_URL", "AGY_ADC_AUTH"])("does not hold a company sign-in with %s, whose runs say nothing about Google's", async (name) => {
    const google = { ...environment, HOME: home, USERPROFILE: home };
    vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false });
    says("dead");
    await expect((await main({ environment: google })).generateText!("hi")).rejects.toThrow();
    await registry.disposeAll();
    says("ok");
    const company = await main({ environment: { ...google, [name]: "1" } });
    await expect(inlineSummarizer(summaryInstance(company, "gemini-4-neon-high"))!("Summarize this")).resolves.toBe("done from fake agy");
    expect((await chat()).done).toMatchObject({ ok: true });
    await registry.disposeAll();
    await expect((await main({ environment: google })).generateText!("hi")).rejects.toThrow(SIGNED_OUT);
  });
});

describe("a sign-in agy keeps where Wink does not look, over a restart", () => {
  const restart = async () => {
    await registry.disposeAll();
    return main();
  };
  beforeEach(() => { vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false }); });

  it("starts a bot's approved step before anyone chats", async () => {
    await main();
    expect((await chat()).done).toMatchObject({ ok: true });
    await restart();
    const packet = { threadId: "chat", botId: "bot", blockers: [], plan: [{ step: "Measure the desk", status: "pending" }] } as unknown as ReturnType<KeepGoingDeps["packet"]>;
    const keep = new KeepGoing({ file: join(dir, "keep.json"), deviceId: () => "pc", botThreadId: () => "chat", busy: () => false, queuedSends: () => false,
      wakesPaused: () => false, packet: () => packet, livePanes: async () => 0, paused() {}, changed() {}, log() {},
      usage: async () => (await usage()).report ?? null, dispatch: async () => { await chat(); } } as unknown as KeepGoingDeps);
    keep.enable("bot", "chat", packet!);
    expect(await keep.check("bot")).toEqual({ dispatched: "Measure the desk" });
  });

  it("writes the summary a long chat's first send needs", async () => {
    await main();
    expect((await chat()).done).toMatchObject({ ok: true });
    const live = await restart();
    await expect(inlineSummarizer(summaryInstance(live, "gemini-4-neon-high"))!("Summarize this")).resolves.toBe("done from fake agy");
  });

  it("runs on the first start after the update, whatever agy's logs and an older Wink say", async () => {
    signInLog(testHome(), Date.now() - 60_000, "Logging out current user");
    writeFileSync(join(DATA_DIR, "gemini-sign-in-refused"), new Date().toISOString() + "\nconfirmed\n");
    await expect((await main()).generateText!("hi")).resolves.toBe("done from fake agy");
    expect((await usage()).report?.windows.length).toBeGreaterThan(0);
  });

  it.each(["agy", "Wink"])("opens no page at all after %s signed out in Wink, until a chat goes through", async (by) => {
    says("dead");
    const live = await main();
    if (by === "agy") live.signedOutByCli!();
    else expect(await live.signOutWithoutCli!("update_offline")).toBe(true);
    await expect((await restart()).generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    expect(calls()).toEqual([]);
    says("ok");
    expect((await chat()).done).toMatchObject({ ok: true });
    await expect(registry.get("gemini")!.generateText!("hi")).resolves.toBe("done from fake agy");
  });

  it("holds once a background run waited, also after a chat went through", async () => {
    await main();
    expect((await chat()).done).toMatchObject({ ok: true });
    says("dead");
    await expect((await restart()).generateText!("hi")).rejects.toThrow();
    expect(pages()).toBe(1);
    await expect((await restart()).generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    expect(calls()).toHaveLength(2);
  });
});

describe("what ends a hold", () => {
  beforeEach(() => { signedInFiles(home); });
  const held = async () => {
    says("dead");
    const live = await load();
    await expect(live.generateText!("hi")).rejects.toThrow("authentication required");
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    says("ok");
    return live;
  };

  it.each<[string, () => void]>([
    ["agy logs a sign-in, by a clock set back a day", () => signInLog(home, Date.now() - 86_400_000)],
    ["the saved token is another one", () => { signedInFiles(home, true, "renewed"); }],
    ["its session marker is gone", () => rmSync(signedInFiles(home) + "-session")],
    ["the token file is gone", () => rmSync(signedInFiles(home))],
    ["Wink's file cannot be read", () => writeFileSync(holdFile(), "{")],
  ])("runs again once %s", async (_, change) => {
    const live = await held();
    change();
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
    expect(existsSync(holdFile())).toBe(false);
  });

  it("keeps holding while agy writes many logs without a sign-in, or an old one is cleaned up", async () => {
    signInLog(home, Date.now() - 2 * 86_400_000);
    signInLog(home, Date.now() - 86_400_000);
    const live = await held();
    for (let i = 1; i <= 25; i++) signInLog(home, Date.now() + i * 1000, "started");
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    const logs = join(home, ".gemini", "antigravity-cli", "log");
    const [first, second] = readdirSync(logs).sort();
    rmSync(join(logs, first!));
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    rmSync(join(logs, second!));
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
  });

  it.each(["keeps holding while the saved token is only written again", "runs again once its empty session marker is put back"])("%s", async (what) => {
    const marker = !what.startsWith("runs");
    if (!marker) rmSync(signedInFiles(home) + "-session");
    const live = await held();
    rmSync(signedInFiles(home, marker));
    signedInFiles(home);
    const next = live.generateText!("hi");
    if (marker) await expect(next).rejects.toThrow(SIGNED_OUT);
    else await expect(next).resolves.toBe("done from fake agy");
  });

  it("runs again once a saved sign-in shows under another name, not when that check fails", async () => {
    const names = vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: ["gemini:antigravity"], unknown: false });
    says("dead");
    const live = await main();
    await expect(live.generateText!("hi")).rejects.toThrow("authentication required");
    says("ok");
    names.mockResolvedValue({ found: [], unknown: true });
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    names.mockResolvedValue({ found: ["gemini:antigravity", "gemini:antigravity-unified"], unknown: false });
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
  });

  it("does not begin by another helper's page in a log that turned up during a run that failed", async () => {
    says("ok");
    const live = await load({ environment: { ...environment, FAKE_AGY_DELAY_MS: "20000" } });
    const waiting = expect(live.generateText!("hi", { timeoutMs: 3_000 })).rejects.toThrow("timed out");
    await vi.waitFor(() => expect(calls()).toHaveLength(1), { timeout: 10_000 });
    signInLog(helperHome({ HOME: home }, DATA_DIR), Date.now() - 86_400_000, "Workspace: omb-agy-summary-Older1\nPrint mode: triggering interactive OAuth");
    await waiting;
    expect(existsSync(holdFile())).toBe(false);
  });

  it("holds after a usage check whose agy rewrote the token file as it failed", async () => {
    says("touched");
    const live = await load();
    await usage();
    await expect(live.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    await usage();
    expect(pages()).toBe(1);
  });

  it.each<[string, () => Promise<unknown> | void]>([
    ["a chat went through", async () => { says("ok"); expect((await chat()).done).toMatchObject({ ok: true }); }],
    ["Sign In in Wink was finished", async () => (await registry.get("gemini")!.signingIn!())(true)],
    ["agy logged a sign-in", () => signInLog(home, Date.now())],
  ])("does not begin when %s while the run waited", async (_, meanwhile) => {
    const live = await load();
    // a run that opened the page and is still waiting
    const waiting = live.unattended!(async () => {
      says("dead");
      signInLog(home, Date.now() + 5_000, "Print mode: triggering interactive OAuth");
      await meanwhile();
      throw Error("timed out");
    });
    await expect(waiting).rejects.toThrow("timed out");
    says("ok");
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
  });

  it("does not begin when the saved token changed while a text call waited", async () => {
    says("dead");
    const live = await load({ environment: { ...environment, FAKE_AGY_PAGE_MS: "1500" } });
    const waiting = expect(live.generateText!("hi")).rejects.toThrow("authentication required");
    await vi.waitFor(() => expect(pages()).toBe(1), { timeout: 10_000 });
    signedInFiles(home, true, "renewed");
    await waiting;
    says("ok");
    await expect(live.generateText!("hi")).resolves.toBe("done from fake agy");
  });

  it("is one hold for two entries on one home, and a chat on either ends it", async () => {
    const entry = { driver: "antigravityAgent", config: { cli }, environment: { ...environment, HOME: home, USERPROFILE: home } };
    registry = new ProviderRegistry([AntigravityDriver]);
    await registry.load({ gemini: entry, other: entry });
    const other = registry.get("other")!;
    says("dead");
    await expect(other.generateText!("hi")).rejects.toThrow("authentication required");
    await expect(registry.get("gemini")!.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    says("ok");
    expect((await chat()).done).toMatchObject({ ok: true });
    await expect(other.generateText!("hi")).resolves.toBe("done from fake agy");
  });

  it("does not hold an entry whose own home still has its token file when the main account signs out", async () => {
    vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false });
    registry = new ProviderRegistry([AntigravityDriver]);
    await registry.load({ gemini: { driver: "antigravityAgent", config: { cli }, environment },
      other: { driver: "antigravityAgent", config: { cli }, environment: { ...environment, HOME: home, USERPROFILE: home } } });
    expect(await registry.get("gemini")!.signOutWithoutCli!("update_offline")).toBe(true);
    await expect(registry.get("gemini")!.generateText!("hi")).rejects.toThrow(SIGNED_OUT);
    await expect(registry.get("other")!.generateText!("hi")).resolves.toBe("done from fake agy");
  });
});

describe("a turn nobody pressed", () => {
  beforeEach(() => { signedInFiles(home); });

  it("ends with agy's own sign-in line while held, and a pressed one still runs", async () => {
    says("dead");
    await load();
    expect((await chat(false)).done).toMatchObject({ ok: false });
    await vi.waitFor(() => expect(existsSync(holdFile())).toBe(true), { timeout: 10_000 });
    says("ok");
    expect(await chat(false)).toMatchObject({ done: { ok: false }, error: { message: "authentication failed or timed out", signIn: true } });
    expect(calls()).toHaveLength(1);
    expect((await chat()).done).toMatchObject({ ok: true });
    expect((await chat(false)).done).toMatchObject({ ok: true });
  });

  it("is not held after a pressed chat opened the page", async () => {
    says("dead");
    await load();
    await chat();
    says("ok");
    expect((await chat(false)).done).toMatchObject({ ok: true });
  });
});
