import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import type { ProviderSnapshot } from "./contracts.ts";
import { settleSizeRefusals } from "./drivers/size-refusal.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { PlanModels } from "./plan-models.ts";
import { createInstanceChecks } from "./instance-checks.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { testHome } from "./testing/test-home.ts";

async function slowRegistry(slow: () => Promise<ProviderSnapshot>) {
  const fast = makeFakeDriver({ kind: "fast" });
  const late = makeFakeDriver({ kind: "slow" });
  const create = late.driver.create.bind(late.driver);
  late.driver.create = async (input) => Object.assign(await create(input), { snapshot: slow });
  const registry = new ProviderRegistry([fast.driver, late.driver]);
  await registry.load({ a: { driver: "fast" }, b: { driver: "slow" } });
  return registry;
}

const states = (rows: { instanceId: string; snapshot: ProviderSnapshot }[]) =>
  Object.fromEntries(rows.map((row) => [row.instanceId, row.snapshot.state]));

describe("first-run engine checks", () => {
  it("lists a fast engine while a slow one is still checking, then pushes the slow one", async () => {
    let release!: () => void;
    const registry = await slowRegistry(() => new Promise((resolve) => { release = () => resolve({ state: "available", authenticated: true }); }));
    const publish = vi.fn();
    const checks = createInstanceChecks(registry, publish);

    expect(states(await checks.describe())).toEqual({ a: "checking", b: "checking" });
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(states(publish.mock.lastCall![0])).toEqual({ a: "available", b: "checking" });

    release();
    await vi.waitFor(() => expect(states(publish.mock.lastCall![0])).toEqual({ a: "available", b: "available" }));
    expect(states(await registry.describeCached())).toEqual({ a: "available", b: "available" });
  });

  it("ends a failed check in the same row describeCached gives", async () => {
    const registry = await slowRegistry(async () => { throw new Error("cli exploded"); });
    const publish = vi.fn();
    const checks = createInstanceChecks(registry, publish);

    await checks.describe();
    await vi.waitFor(() => expect(states(publish.mock.lastCall![0])).toEqual({ a: "available", b: "unavailable" }));
    const failed = publish.mock.lastCall![0].find((row: { instanceId: string }) => row.instanceId === "b");
    expect(failed.snapshot).toEqual((await registry.describeCached()).find((row) => row.instanceId === "b")!.snapshot);
    expect(failed.snapshot.reason).toBe("cli exploded");
  });

  it("pushes a check that lands while the first list is being read", async () => {
    let landed: () => void = () => {};
    let done = false;
    const row = (state: ProviderSnapshot["state"]) => ({ instanceId: "b", snapshot: { state } });
    const registry = {
      describeKnown: vi.fn(async () => {
        const rows = [row(done ? "available" : "checking")];
        if (!done) { done = true; landed(); }
        return rows;
      }),
      describeCached: vi.fn(async () => []),
      signedIn: () => undefined,
      signInPending: () => false,
      standing: () => undefined,
      onProbed: (listener: () => void) => { landed = listener; return () => {}; },
    };
    const publish = vi.fn();
    // SAFETY: the stub returns only the fields createInstanceChecks reads.
    const checks = createInstanceChecks(registry as unknown as Parameters<typeof createInstanceChecks>[0], publish);

    expect(states(await checks.describe() as never)).toEqual({ b: "checking" });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith([row("available")]));
  });

  it("answers a stopped account unavailable, never checking", async () => {
    const registry = await slowRegistry(async () => ({ state: "available" }));
    registry.blockAccount("b", true);
    const checks = createInstanceChecks(registry, vi.fn());

    expect(states(await checks.describe())).toMatchObject({ b: "unavailable" });
  });

  it("answers checked engines as before and pushes nothing on a later refresh", async () => {
    const registry = await slowRegistry(async () => ({ state: "available" }));
    await registry.describe();
    const publish = vi.fn();
    const checks = createInstanceChecks(registry, publish);

    expect(states(await checks.describe())).toEqual({ a: "available", b: "available" });
    await registry.describe({ refresh: true });
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([true, false])("pushes a later check that turns sign-in to %s", async (authenticated) => {
    let current = !authenticated;
    const registry = await slowRegistry(async () => ({ state: "available", authenticated: current }));
    await registry.describe();
    const publish = vi.fn();
    const checks = createInstanceChecks(registry, publish);
    await checks.describe();

    current = authenticated;
    await registry.describe({ refresh: true });
    await vi.waitFor(() => expect(publish.mock.lastCall?.[0].find((row: { instanceId: string }) => row.instanceId === "b")?.snapshot.authenticated).toBe(authenticated));
  });

  it("keeps a confirmed sign-out in every window through a check that could not tell, until a confirmed sign-in", async () => {
    // a: another engine whose sign-in changes and pushes the whole list. b: a CLI whose check can time out.
    let other = true;
    let slow: boolean | undefined = false;
    const fast = makeFakeDriver({ kind: "fast" });
    const late = makeFakeDriver({ kind: "slow" });
    for (const [fake, read] of [[fast, () => other], [late, () => slow]] as const) {
      const create = fake.driver.create.bind(fake.driver);
      fake.driver.create = async (input) => Object.assign(await create(input), { snapshot: async (): Promise<ProviderSnapshot> => ({ state: "available", authenticated: read() }) });
    }
    const registry = new ProviderRegistry([fast.driver, late.driver]);
    await registry.load({ a: { driver: "fast" }, b: { driver: "slow" } });
    await registry.describe();
    type Rows = { instanceId: string; snapshot: ProviderSnapshot }[];
    const pushed: Rows[] = [];
    const checks = createInstanceChecks(registry, (rows) => { pushed.push(rows); });
    const signIn = (rows: Rows) => rows.find((row) => row.instanceId === "b")?.snapshot.authenticated;
    // The first window shows the card.
    expect(signIn(await checks.describe())).toBe(false);

    // A second window re-checks while the CLI is too slow to answer.
    slow = undefined;
    expect(signIn(await registry.describe({ refresh: true }))).toBe(false);

    // Then another engine's change pushes the whole list, queued after anything the slow check pushed.
    other = false;
    expect(signIn(await registry.describe({ refresh: true }))).toBe(false);
    await vi.waitFor(() => expect(pushed.at(-1)?.find((row) => row.instanceId === "a")?.snapshot.authenticated).toBe(false));
    // The first window never saw the slow engine leave signed out.
    expect(pushed.map(signIn)).toEqual(pushed.map(() => false));

    // A confirmed sign-out still reads signed out; a confirmed sign-in clears it in every window.
    slow = false;
    expect(signIn(await registry.describe({ refresh: true }))).toBe(false);
    slow = true;
    expect(signIn(await registry.describe({ refresh: true }))).toBe(true);
    await vi.waitFor(() => expect(signIn(pushed.at(-1) ?? [])).toBe(true));
  });
  it.each(["before", "after"])("keeps the sign-in card in an open window through a version check and a status check that time out, another engine changing %s the CLI answers again", async (order) => {
    let other = true;
    let codex: ProviderSnapshot = { state: "available", authenticated: false };
    const fast = makeFakeDriver({ kind: "fast" });
    const late = makeFakeDriver({ kind: "slow" });
    for (const [fake, read] of [[fast, (): ProviderSnapshot => ({ state: "available", authenticated: other })], [late, () => codex]] as const) {
      const create = fake.driver.create.bind(fake.driver);
      fake.driver.create = async (input) => Object.assign(await create(input), { snapshot: async () => read() });
    }
    const registry = new ProviderRegistry([fast.driver, late.driver]);
    await registry.load({ a: { driver: "fast" }, b: { driver: "slow" } });
    await registry.describe();
    type Rows = { instanceId: string; snapshot: ProviderSnapshot }[];
    const pushed: Rows[] = [];
    const checks = createInstanceChecks(registry, (rows) => { pushed.push(rows); });
    const row = (rows: Rows) => rows.find((candidate) => candidate.instanceId === "b")!.snapshot;
    const card = (rows: Rows) => row(rows).authenticated === false;
    // Another engine's change pushes the whole list.
    const otherChanges = async () => {
      other = false;
      await registry.describe({ refresh: true });
      await vi.waitFor(() => expect(pushed.at(-1)?.find((candidate) => candidate.instanceId === "a")?.snapshot.authenticated).toBe(false));
    };
    expect(card(await checks.describe())).toBe(true);

    // Another window re-checks: --version times out, so the CLI reads unavailable, still signed out.
    codex = { state: "unavailable", reason: "CLI not found" };
    expect(row(await registry.describe({ refresh: true }))).toMatchObject({ state: "unavailable", authenticated: false });
    if (order === "before") {
      await otherChanges();
      expect(row(pushed.at(-1)!).state).toBe("unavailable");
    }
    // The next check finds the CLI but its status times out.
    codex = { state: "available" };
    expect(row(await registry.describe({ refresh: true }))).toMatchObject({ state: "available", authenticated: false });
    if (order === "after") await otherChanges();
    expect(pushed.map(card)).toEqual(pushed.map(() => true));

    codex = { state: "available", authenticated: true };
    await registry.describe({ refresh: true });
    await vi.waitFor(() => expect(row(pushed.at(-1)!).authenticated).toBe(true));
  });

  it("shows signed out after a Wink sign-out through a check that times out, and starts a new account unconfirmed", async () => {
    let snapshot: ProviderSnapshot = { state: "available", authenticated: true };
    const fake = makeFakeDriver({ kind: "slow" });
    const create = fake.driver.create.bind(fake.driver);
    const registry = new ProviderRegistry([{ ...fake.driver, defaultConfig: () => ({ cli: "fake" }), install: { logout: ["logout"] },
      create: async (input) => Object.assign(await create(input), { account: input.account, snapshot: async () => snapshot }) }]);
    const publish = vi.fn();
    try {
      await registry.load({ b: { driver: "slow" } });
      await registry.describe();
      const checks = createInstanceChecks(registry, publish);
      const signIn = async () => (await registry.describe({ refresh: true }))[0].snapshot.authenticated;
      expect((await checks.describe())[0].snapshot.authenticated).toBe(true);

      vi.spyOn(registry.logins, "start").mockImplementation(async () => { snapshot = { state: "available", authenticated: false }; return {}; });
      vi.spyOn(registry.logins, "state").mockReturnValue("complete");
      expect(await registry.signOut("b")).toBe(true);
      snapshot = { state: "available" };
      expect(await signIn()).toBe(false);

      await registry.load({ b: { driver: "slow", account: { id: "b", of: "slow", home: testHome(), generation: 2 } } });
      publish.mockClear();
      expect(await signIn()).toBeUndefined();
      expect(publish).not.toHaveBeenCalled();
      snapshot = { state: "available", authenticated: true };
      expect(await signIn()).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await registry.disposeAll();
    }
  });
});

describe("an engine whose own server may be silent", () => {
  /** `a` is an ordinary engine; `local` shows itself once its server has answered. */
  function pc(check: () => Promise<void> = async () => {}) {
    const ordinary = makeFakeDriver({ kind: "ordinary" });
    const local = makeFakeDriver({ kind: "local" });
    const create = local.driver.create.bind(local.driver);
    let up = false;
    let changed = () => {};
    let answer!: (up: boolean) => void;
    const silent = () => new Promise<boolean>((resolve) => { answer = resolve; });
    let server = silent();
    const ask = async () => { up = await server; };
    local.driver.create = async (input) => Object.assign(await create(input), {
      modelsReady: ask(), refreshModels: ask, hidden: () => !up,
      onServerChanged: (listener: () => void) => { changed = listener; },
      snapshot: async (): Promise<ProviderSnapshot> => {
        const state = up ? "available" : "unavailable";
        await check();
        return { state };
      },
    });
    return {
      drivers: [ordinary.driver, local.driver], answer: (now: boolean) => answer(now), hush: () => { server = silent(); },
      sendFinds: (now: boolean) => { up = now; changed(); },
    };
  }
  const configs = { a: { driver: "ordinary" }, local: { driver: "local" } };

  it("holds no list and no Refresh, and its row comes and goes with a push", async () => {
    const { drivers, answer, hush } = pc();
    const registry = new ProviderRegistry(drivers);
    await registry.load(configs);
    const publish = vi.fn();
    const checks = createInstanceChecks(registry, publish);
    const alone = { a: "available" };
    expect(states(await registry.describe({ refresh: true }))).toEqual(alone);
    expect(states(await registry.describeCached())).toEqual(alone);
    expect(states(await checks.describe())).toEqual(alone);
    expect(publish).not.toHaveBeenCalled();

    answer(true);
    await vi.waitFor(() => expect(states(publish.mock.lastCall![0])).toEqual({ ...alone, local: "available" }));
    hush();
    expect(states(await registry.describe({ refresh: true }))).toEqual({ ...alone, local: "available" });
    answer(false);
    await vi.waitFor(() => expect(states(publish.mock.lastCall![0])).toEqual(alone));
  });

  it("pushes nothing where its server never answers", async () => {
    const { drivers, answer } = pc();
    const registry = new ProviderRegistry(drivers);
    await registry.load(configs);
    const publish = vi.fn();
    const landed = vi.fn();
    const checks = createInstanceChecks(registry, publish);
    await registry.describe();
    await checks.describe();
    registry.onProbed(landed);
    answer(false);
    await vi.waitFor(() => expect(landed).toHaveBeenCalledWith("local"));
    expect(publish).not.toHaveBeenCalled();
  });

  it("shows what a send found while a check was still running", async () => {
    let running = Promise.resolve();
    let asked = 0;
    const { drivers, answer, sendFinds } = pc(() => { asked += 1; return running; });
    const registry = new ProviderRegistry(drivers, { inUse: (id) => id === "local" });
    await registry.load(configs);
    const publish = vi.fn();
    const checks = createInstanceChecks(registry, publish);
    await checks.describe();
    answer(true);
    await vi.waitFor(() => expect(states(publish.mock.lastCall![0])).toEqual({ a: "available", local: "available" }));

    let finish!: () => void;
    running = new Promise((resolve) => { finish = resolve; });
    await registry.describe({ refresh: true });
    await vi.waitFor(() => expect(asked).toBe(2));
    sendFinds(false);
    finish();
    await vi.waitFor(() => expect(states(publish.mock.lastCall![0])).toEqual({ a: "available", local: "unavailable" }));
    expect(asked).toBe(3);
  });

  it("is not among the model lists the start waits for", async () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const code = index.slice(index.indexOf("const startupModels: "), index.indexOf('await startupTiming.track("registry"'));
    const { drivers } = pc();
    const { registry, startupModels } = new Function("scope", `with (scope) { ${ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText}\nreturn { registry, startupModels }; }`)({
      PlanModels, ProviderRegistry, BUILT_IN_DRIVERS: drivers, starting: true, DATA_DIR: undefined, store: { bots: [] }, providerUpdates: { pending: () => undefined, guardHelpers: () => {} }, settleSizeRefusals,
    });
    await registry.load(configs);
    expect(registry.get("local").modelsReady).toBeInstanceOf(Promise);
    expect(startupModels).toEqual([]);
  });
});
