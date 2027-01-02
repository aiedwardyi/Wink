import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { accountReady, type UsageAccount } from "@/lib/accounts";
import { AccountLifecycle } from "../../server/account-lifecycle.ts";
import { ACCOUNT_DRIVERS, AccountService } from "../../server/accounts.ts";
import { BotAccounts } from "../../server/bot-accounts.ts";
import { DATA_DIR, instanceConfigs } from "../../server/config.ts";
import type { ProviderSnapshot } from "../../server/contracts.ts";
import { ProviderRegistry } from "../../server/harness/registry.ts";
import { Store } from "../../server/store.ts";
import { makeFakeDriver } from "../../server/testing/fake-driver.ts";

vi.mock("../../server/env-path.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/env-path.ts")>()),
  augmentedPath: () => "", cliLauncher: () => null,
}));

const alice = "alice@example.test";
const bob = "bob@example.test";
const spare = "spare@example.test";
const closing: Array<() => Promise<void>> = [];
let next = 0;

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  vi.restoreAllMocks();
});

/** One PC: `cli` is the login in the engine's own home, `alive` whether a turn on it works, `reads` whether a check can tell. */
async function pc(kind: string, home = { dir: join(DATA_DIR, `logins-${++next}`), cli: { login: alice as string | undefined, alive: true, reads: true, logoutWorks: true } }) {
  const { dir, cli } = home;
  const bases = { engine: { driver: kind } };
  const accounts = new AccountService(dir, () => bases);
  const adds = ACCOUNT_DRIVERS.includes(kind);
  if (adds && !accounts.snapshot.length) await accounts.identify((await accounts.add("engine")).id, "spare");
  const unread = { is: false };
  const fake = makeFakeDriver({ kind }).driver;
  const registry = new ProviderRegistry([{
    ...fake, defaultConfig: () => ({ cli: "fake" }), install: { login: { args: ["login"] }, logout: ["logout"] },
    create: async (input) => {
      const instance = await fake.create(input);
      const answer = () => cli.reads ? { authenticated: Boolean(cli.login), account: cli.login } : {};
      return { ...instance, account: input.account,
        snapshot: async (): Promise<ProviderSnapshot> => !input.account ? { state: "available", ...answer() }
          : { state: "available", ...((input.account.identity || !unread.is) && { authenticated: true, account: spare, accountIdentity: "spare" }) },
        ...(kind === "claudeAgent" && !input.account && { afterSignInCheck: async <T,>(work: (now: ReturnType<typeof answer>) => Promise<T>) => work(answer()) }),
      };
    },
  }]);
  await registry.load(instanceConfigs({ instances: bases }, accounts.snapshot), { deferAccountAuth: true });
  const bots = new BotAccounts(accounts, registry, new Store(() => ({ instanceId: "engine", model: `${kind}-1` })), { captured: () => null });
  const lifecycle = new AccountLifecycle(accounts, registry, { referenced: async () => false, reload: async () => {}, invalidate: () => {} }, bots);
  const ended: Array<string | undefined> = [];
  let logout: "complete" | "failed" | undefined;
  vi.spyOn(registry.logins, "start").mockImplementation(async () => {
    logout = cli.logoutWorks ? "complete" : "failed";
    if (cli.logoutWorks) { ended.push(cli.login); cli.login = undefined; }
    return {};
  });
  vi.spyOn(registry.logins, "wait").mockResolvedValue(undefined);
  vi.spyOn(registry.logins, "state").mockImplementation(() => logout);
  const close = async () => { lifecycle.dispose(); await registry.disposeAll(); };
  closing.push(close);
  return {
    home, cli, unread, accounts, registry, lifecycle, ended, close,
    refresh: () => registry.describe({ refresh: true }),
    /** The login a message sent now runs on, as the engine reports it. */
    used: async () => {
      if (!registry.accountAvailable("engine", true)) return null;
      if (cli.alive) return cli.login;
      await lifecycle.signedOut("engine");
      return null;
    },
    /** The login Connections calls connected. */
    shown: async () => {
      const row = bots.accountInstances(await registry.describeCached()).find((each) => each.instanceId === "engine") as UsageAccount;
      return accountReady(row) ? row.snapshot.account : null;
    },
    signOut: async (press: { destinationId?: string; login?: string }) => {
      const answer = await lifecycle.remove("engine", press.destinationId, undefined, press.login).then(() => undefined, (error) => error.code);
      await vi.waitFor(() => expect(lifecycle.busy).toBe(false));
      return answer;
    },
  };
}

// Claude's Main hand-over is answered while its sign-out still waits, so only its row says it failed.
const answered = (kind: string, destinationId?: string) => kind === "claudeAgent" && destinationId ? undefined : "sign-out-failed";
const engines = [["Claude", "claudeAgent"], ["Codex", "codex"], ["Grok", "grokAgent"], ["Gemini", "antigravityAgent"], ["Muse", "museAgent"]] as const;

describe.each(engines)("the %s login a message uses is the one Connections shows", (_name, kind) => {
  // Muse has no saved account state, so its expired row reads Connected while its CLI still calls the login signed in.
  (kind === "museAgent" ? it.fails : it)("after it expires", async () => {
    const f = await pc(kind);
    await f.lifecycle.restore();
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([alice, alice]);
    f.cli.alive = false;
    expect([await f.used(), await f.shown()]).toEqual([null, null]);
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([null, null]);
  });

  it("after another login replaces it outside Wink, live or expired", async () => {
    const f = await pc(kind);
    await f.lifecycle.restore();
    await f.refresh();
    f.cli.login = bob;
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([bob, bob]);
    f.cli.alive = false;
    await f.used();
    Object.assign(f.cli, { login: alice, alive: true });
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([alice, alice]);
  });

  it("after a failed Sign Out is tried again on another login", async () => {
    const f = await pc(kind);
    await f.lifecycle.restore();
    await f.refresh();
    const destinationId = f.accounts.snapshot[0]?.id;
    f.cli.logoutWorks = false;
    expect(await f.signOut({ destinationId, login: alice })).toBe(answered(kind, destinationId));
    expect(f.accounts.shownDrain("engine")?.phase).toBe(destinationId && "failed");
    Object.assign(f.cli, { login: bob, logoutWorks: true });
    await f.signOut(destinationId ? { destinationId } : { login: alice });
    expect(f.ended).toEqual([]);
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([bob, bob]);
  });

  it("after a restart between a failed Sign Out and its retry", async () => {
    const before = await pc(kind);
    await before.lifecycle.restore();
    await before.refresh();
    const destinationId = before.accounts.snapshot[0]?.id;
    before.cli.logoutWorks = false;
    expect(await before.signOut({ destinationId, login: alice })).toBe(answered(kind, destinationId));
    expect(before.accounts.shownDrain("engine")?.phase).toBe(destinationId && "failed");
    await before.close();
    Object.assign(before.cli, { login: bob, logoutWorks: true });
    const f = await pc(kind, before.home);
    await f.lifecycle.restore();
    await f.signOut(destinationId ? { destinationId } : { login: alice });
    expect(f.ended).toEqual([]);
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([bob, bob]);
  });

  it("while its login is renewed, and after a renewal that followed a signed-out check", async () => {
    const f = await pc(kind);
    await f.lifecycle.restore();
    await f.refresh();
    f.cli.reads = false;
    await f.refresh();
    expect(await f.shown()).toBe(alice);
    f.cli.reads = true;
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([alice, alice]);
    f.cli.alive = false;
    await f.used();
    f.cli.login = undefined;
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([null, null]);
    Object.assign(f.cli, { login: alice, alive: true });
    await f.refresh();
    expect([await f.used(), await f.shown()]).toEqual([alice, alice]);
  });
});

it.each(engines.filter(([, kind]) => ACCOUNT_DRIVERS.includes(kind)))("a %s addition accepted before a restart waits for its login, then names the row that holds it", async (_name, kind) => {
  const before = await pc(kind);
  const { id } = await before.accounts.add("engine");
  await before.accounts.identify(id, undefined, true);
  await before.close();
  const f = await pc(kind, before.home);
  f.unread.is = true;
  await f.lifecycle.restore();
  expect(f.lifecycle.signInResult(id, "pc")).toMatchObject({ state: "pending" });
  f.unread.is = false;
  await f.registry.retryAccount(id);
  expect(f.lifecycle.signInResult(id, "pc")).toEqual({ state: "duplicate", existingId: f.accounts.snapshot[0]!.id });
});
