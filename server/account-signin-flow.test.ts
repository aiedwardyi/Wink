import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createAccountRuntime } from "./account-runtime.ts";
import { AccountService } from "./accounts.ts";
import { DATA_DIR, instanceConfigs } from "./config.ts";
import * as auth from "./drivers/antigravity-auth.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import { EventBus } from "./harness/bus.ts";
import { ProviderReload } from "./harness/provider-reload.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { Store } from "./store.ts";
import { createUsageBoard } from "./usage-board.ts";
import { createUsageHistory } from "./usage-history.ts";

const prompt: string = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/antigravity/login.json", import.meta.url), "utf8")).reply.stdout;
const BASE = "antigravity";
type Pane = { accountId: string; state: "busy" | "idle" | "limit" | "starting" };
const cleanups: Array<() => Promise<void> | void> = [];
let serial = 0;

beforeEach(() => {
  vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false });
  vi.spyOn(auth, "forgetAntigravitySignIn").mockResolvedValue(false);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Real accounts, registry, sign-in jobs and Gemini driver over a stand-in agy. The code pasted names the account it signs in.
 * The engine's own account keeps its sign-in in one shared file, as agy does in the Windows keyring. */
async function fixture() {
  const dir = join(DATA_DIR, `signin-flow-${++serial}`);
  mkdirSync(dir, { recursive: true });
  const shared = join(dir, "shared-sign-in"), status = join(dir, "status-mode"), script = join(dir, "agy.cjs");
  writeFileSync(shared, "first@example.test");
  writeFileSync(script, `
    const fs = require("node:fs"), path = require("node:path");
    const [command, option] = process.argv.slice(2);
    const shared = ${JSON.stringify(shared)}, status = ${JSON.stringify(status)};
    const token = path.join(process.env.HOME || "", ".gemini", "antigravity-cli", "antigravity-oauth-token");
    if (command === "--version") console.log("1.6.0");
    else if (command === "logout") {
      if (fs.existsSync(status + "-logout-fails")) process.exit(1);
      fs.rmSync(shared, { force: true });
    } else if (command === "login" && option === "--status") {
      const mode = fs.existsSync(status) ? fs.readFileSync(status, "utf8") : "";
      if (mode === "unreadable") process.exit(1);
      console.log("Signed in as " + fs.readFileSync(token + ".who", "utf8") + " (consumer).");
    } else if (command === "login") {
      process.stdout.write(${JSON.stringify(prompt)});
      process.stdin.once("data", (code) => {
        const who = String(code).trim() + "@example.test";
        if (option !== "--no-browser") fs.writeFileSync(shared, who);
        else {
          fs.mkdirSync(path.dirname(token), { recursive: true });
          fs.writeFileSync(token + ".who", who);
          fs.writeFileSync(token, "fixture");
        }
        process.exit(0);
      });
    } else process.exit(1);
  `);
  const cli = `"${process.execPath}" "${script}"`;
  const bases = { [BASE]: { driver: "antigravityAgent", config: { cli } } };
  const open = async (accounts: AccountService) => {
    const configs = () => instanceConfigs({ instances: bases }, accounts.snapshot);
    const registry = new ProviderRegistry([AntigravityDriver]);
    await registry.load(configs());
    const main = registry.get(BASE)!;
    main.snapshot = async () => existsSync(shared)
      ? { state: "available", authenticated: true, account: readFileSync(shared, "utf8") } : { state: "available", authenticated: false };
    main.loginConfig = () => ({ cli, env: { ...process.env, HOME: dir } });
    main.signingIn = undefined;
    main.signedOutByCli = undefined;
    main.signOutWithoutCli = undefined;
    const providers = new ProviderReload(registry, new EventBus(() => {}), configs());
    let gate: Promise<void> | undefined;
    // SAFETY: account changes call only these three members of the usage reader.
    const controller = createAccountRuntime({
      accounts, registry, providers, store: new Store(() => ({ instanceId: BASE, model: "gemini-4-neon-medium" })),
      reload: () => providers.reload(configs()), rateLimits: new Map(), saveRateLimits: () => {}, availability: new Map(),
      usage: { pending: (id: string) => id === BASE ? gate : undefined, busy: () => false, invalidate: () => {} } as never,
      invalidateWaits: () => {}, botActive: () => false,
      terminal: () => ({ url: "http://127.0.0.1:1", token: "fixture" }), configBusy: () => false,
    });
    cleanups.push(async () => { controller.dispose(); await registry.disposeAll(); });
    await registry.describe();
    /** What Connections draws a row from. */
    const row = async (id: string) => {
      const instance = controller.bots!.accountInstances(await registry.describeKnown()).find((each) => each.instanceId === id);
      return instance && { state: instance.accountState, signedIn: instance.snapshot.authenticated, check: instance.snapshot.state,
        address: instance.snapshot.account, drain: instance.drain?.phase, login: instance.loginState };
    };
    const board = createUsageBoard({
      accounts: {
        list: () => accounts.list().map((each) => ({ ...each, blocked: registry.accountStopped(each.id), status: registry.accountSnapshot(each.id) })),
        defaultFor: (base) => accounts.defaultFor(base), get drains() { return accounts.drains; },
      },
      names: { get: () => null }, rateLimits: new Map(), history: createUsageHistory(dir), runs: async () => ({ known: true, runs: [] }), bots: () => [],
    });
    /** The rows Usage and Connections list. */
    const listed = async () => (await board.read()).engines.flatMap((engine) => engine.accounts.map((each) => each.id));
    return { accounts, registry, controller, row, listed, shortCheck: (wait?: Promise<void>) => { gate = wait; } };
  };
  let panes: Pane[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).includes("/account-runs")) return Response.json({ runs: panes.map((pane, index) => ({ botId: "bot", paneId: `pane-${index}`, label: null, engine: "gemini", accountGeneration: 0, ...pane })) });
    const id = new URL(String(url)).searchParams.get("accountId");
    const working = String(url).includes("working=1");
    const mine = panes.filter((pane) => pane.accountId === id && (!working || pane.state === "busy" || pane.state === "starting"));
    return Response.json({ count: mine.length, unknown: 0, generations: {} });
  }));
  const service = () => new AccountService(dir, () => bases);
  const f = await open(service());
  const paste = (id: string, code: string) => {
    expect(f.registry.logins.submit(id, f.registry.logins.capture(id).inputGeneration!, code)).toBe(true);
  };
  return {
    ...f, paste,
    async add(code: string) {
      const added = await f.controller.add(BASE, true, "pc");
      paste(added.id, code);
      await f.controller.settled(added.id);
      // The server's push after a sign-in reads every row.
      await f.registry.describeCached();
      return added.id;
    },
    restart: () => open(service()),
    panes: (next: Pane[]) => { panes = next; },
    unreadable: (on: boolean) => on ? writeFileSync(status, "unreadable") : rmSync(status, { force: true }),
    logoutFails: () => writeFileSync(`${status}-logout-fails`, ""),
    signOut: (id: string) => f.controller.remove(id, undefined, { owner: "pc", generation: f.registry.logins.generation(id) }),
  };
}
const deferred = () => { let done!: () => void; const wait = new Promise<void>((resolve) => { done = resolve; }); return { wait, done }; };
const SIGNED_IN = { state: "ready", signedIn: true, check: "available", address: "first@example.test", drain: undefined };

it("says Signing out while a sign-out waits, never Signed out", async () => {
  const f = await fixture();
  const check = deferred();
  f.shortCheck(check.wait);
  const press = f.signOut(BASE);
  await vi.waitFor(async () => expect(await f.row(BASE)).toMatchObject({ state: "ready", signedIn: true, drain: "logout" }));
  f.shortCheck();
  check.done();
  await press;
  expect(await f.row(BASE)).toMatchObject({ signedIn: false, drain: undefined });
});

it("leaves the row signed in after a refused sign-out, also with Sign In pressed while it waited", async () => {
  const f = await fixture();
  f.panes([{ accountId: BASE, state: "busy" }]);
  const check = deferred();
  f.shortCheck(check.wait);
  const out = f.signOut(BASE);
  const refused = expect(out).rejects.toMatchObject({ code: "helper-open" });
  await vi.waitFor(() => expect(f.registry.accountBlocked(BASE)).toBe(true));
  const again = Promise.allSettled([f.controller.signIn(BASE, true, "pc")]);
  f.shortCheck();
  check.done();
  await refused;
  await again;
  await f.controller.cancel(BASE).catch(() => {});
  await f.controller.settled(BASE);
  expect(await f.row(BASE)).toMatchObject(SIGNED_IN);
  expect(f.registry.accountAvailable(BASE)).toBe(true);
});

it("ends a hold only through its own release, over the account's own state", async () => {
  const f = await fixture();
  const first = f.registry.holdAccount(BASE), second = f.registry.holdAccount(BASE);
  expect([f.registry.accountBlocked(BASE), f.registry.accountStopped(BASE)]).toEqual([true, false]);
  f.registry.blockAccount(BASE, false);
  first();
  first();
  expect(f.registry.accountBlocked(BASE)).toBe(true);
  f.registry.blockAccount(BASE, true);
  second();
  expect(f.registry.accountStopped(BASE)).toBe(true);
  f.registry.blockAccount(BASE, false);
  expect(f.registry.accountBlocked(BASE)).toBe(false);
});

it("shows the login still there after a failed sign-out and a cancelled sign-in", async () => {
  const f = await fixture();
  const extra = await f.add("second");
  await f.accounts.setDefault(BASE, extra);
  f.logoutFails();
  await expect(f.signOut(BASE)).rejects.toMatchObject({ code: "sign-out-failed" });
  expect(await f.row(BASE)).toMatchObject(SIGNED_IN);
  await f.controller.signIn(extra, true, "pc");
  await f.controller.cancel(extra, { owner: "pc", generation: f.registry.logins.generation(extra) });
  await f.controller.settled(extra);
  await vi.waitFor(() => expect(f.registry.accountAvailable(extra, true)).toBe(true), { timeout: 5_000 });
  expect(await f.row(extra)).toMatchObject({ state: "ready", signedIn: true, address: "second@example.test" });
});

it("keeps an account whose code was accepted while its check cannot be read, also over a restart", async () => {
  const f = await fixture();
  f.unreadable(true);
  const id = await f.add("second");
  expect(f.accounts.get(id)?.state).toBe("ready");
  expect(await f.row(id)).toMatchObject({ state: "ready", check: "checking" });
  expect(f.controller.signInResult(id, "pc")).toMatchObject({ state: "pending" });
  const next = await f.restart();
  await next.controller.restore();
  expect(await next.row(id)).toMatchObject({ state: "ready", check: "checking" });
  f.unreadable(false);
  await f.registry.retryAccount(id);
  expect(f.registry.accountAvailable(id)).toBe(true);
  await f.registry.describe();
  expect(await f.row(id)).toMatchObject({ state: "ready", signedIn: true, address: "second@example.test" });
  expect(f.controller.signInResult(id, "pc")).toEqual({ state: "complete" });
});

it("drops an unread account only once its check finds a login another row holds", async () => {
  const f = await fixture();
  const kept = await f.add("second");
  f.unreadable(true);
  const id = await f.add("second");
  expect(f.accounts.get(id)?.state).toBe("ready");
  f.unreadable(false);
  await f.registry.retryAccount(id);
  expect(f.accounts.get(id)).toBeUndefined();
  expect(f.controller.signInResult(id, "pc")).toEqual({ state: "duplicate", existingId: kept });
  expect(f.registry.accountAvailable(kept)).toBe(true);
});

it("keeps an accepted account when Add Account is pressed again while it is being checked", async () => {
  const f = await fixture();
  const checking = deferred();
  const read = f.registry.readSignInSnapshot.bind(f.registry);
  vi.spyOn(f.registry, "readSignInSnapshot").mockImplementationOnce(async (...args) => { await checking.wait; return read(...args); });
  const first = await f.controller.add(BASE, true, "pc");
  const settled = f.controller.settled(first.id);
  f.paste(first.id, "second");
  await vi.waitFor(() => expect(f.registry.logins.verifying(first.id)).toBe(true), { timeout: 10_000 });
  const again = await f.controller.add(BASE, true, "pc");
  expect(f.registry.logins.state(first.id)).toBe("pending");
  checking.done();
  await settled;
  expect(await f.row(first.id)).toMatchObject({ state: "ready" });
  expect(f.registry.logins.state(again.id)).toBe("pending");
  f.paste(again.id, "third");
  await f.controller.settled(again.id);
  expect(f.accounts.snapshot.map((account) => account.state)).toEqual(["ready", "ready"]);
});

it.each([["busy", true], ["starting", true], ["idle", false], ["limit", false]] as const)("an added account's %s helper stops its Sign Out: %s", async (state, stops) => {
  const f = await fixture();
  const id = await f.add("second");
  f.panes([{ accountId: id, state }]);
  if (stops) {
    await expect(f.signOut(id)).rejects.toMatchObject({ code: "helper-open" });
    expect(await f.row(id)).toMatchObject({ state: "ready", signedIn: true });
  } else {
    await f.signOut(id);
    expect(f.accounts.get(id)).toBeUndefined();
  }
});

it("keeps Sign Out of the engine's own Gemini account off while any helper has its shared sign-in open", async () => {
  const f = await fixture();
  f.panes([{ accountId: BASE, state: "idle" }]);
  await expect(f.signOut(BASE)).rejects.toMatchObject({ code: "helper-open" });
  expect(await f.row(BASE)).toMatchObject(SIGNED_IN);
  f.panes([]);
  await f.signOut(BASE);
  expect(await f.row(BASE)).toMatchObject({ signedIn: false });
});

it("takes a signed-out own account off the list once another account is listed, in either order", async () => {
  const later = await fixture();
  await later.signOut(BASE);
  expect(await later.listed()).toEqual([BASE]);
  const added = await later.add("second");
  expect(await later.listed()).toEqual([added]);

  const earlier = await fixture();
  const kept = await earlier.add("second");
  await earlier.accounts.setDefault(BASE, kept);
  expect(await earlier.listed()).toEqual([BASE, kept]);
  await earlier.signOut(BASE);
  expect(await earlier.listed()).toEqual([kept]);
});

it("plays signing out of one account and into two others from start to end", async () => {
  const f = await fixture();
  // A helper sits at its limit while Sign Out waits for a short check, and Sign In is pressed in that gap.
  f.panes([{ accountId: BASE, state: "limit" }]);
  const check = deferred();
  f.shortCheck(check.wait);
  const refused = expect(f.signOut(BASE)).rejects.toMatchObject({ code: "helper-open" });
  await vi.waitFor(async () => expect(await f.row(BASE)).toMatchObject({ state: "ready", signedIn: true, drain: "logout" }));
  const gap = f.controller.signIn(BASE, true, "pc").catch(() => {});
  f.shortCheck();
  check.done();
  await refused;
  await gap;
  expect(await f.row(BASE)).toMatchObject(SIGNED_IN);

  // Add Account: the own account's row stays as it is.
  const second = await f.add("second");
  expect(await f.row(second)).toMatchObject({ state: "ready", signedIn: true, address: "second@example.test" });
  expect(await f.row(BASE)).toMatchObject(SIGNED_IN);

  // Add Account again: its code is accepted, no check can read it, and Add Account is pressed once more.
  f.unreadable(true);
  const third = await f.add("third");
  const spare = await f.controller.add(BASE, true, "pc");
  expect(await f.row(third)).toMatchObject({ state: "ready", check: "checking" });
  await f.controller.cancel(spare.id, { owner: "pc", generation: f.registry.logins.generation(spare.id) });
  await f.controller.settled(spare.id);
  f.unreadable(false);
  await f.registry.retryAccount(third);
  await f.registry.describe();
  expect(await f.row(third)).toMatchObject({ state: "ready", signedIn: true, address: "third@example.test" });

  // The helper is closed, another account is Main, and the first one goes.
  f.panes([]);
  await f.accounts.setDefault(BASE, second);
  await f.signOut(BASE);
  expect(await f.listed()).toEqual([second, third]);
});

it("logs in one line why an added account was dropped", async () => {
  const f = await fixture();
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  const dropped = () => log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("dropped"));
  const cancelled = await f.controller.add(BASE, true, "pc");
  await f.controller.cancel(cancelled.id, { owner: "pc", generation: f.registry.logins.generation(cancelled.id) });
  await f.controller.settled(cancelled.id);
  await f.add("second");
  const duplicate = await f.add("second");
  expect(dropped()).toEqual([`accounts: added account ${cancelled.id} dropped: cancelled`, `accounts: added account ${duplicate} dropped: duplicate`]);
  expect(log.mock.calls.flat().join(" ")).not.toMatch(/@example|https?:|second/);
});
