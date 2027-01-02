import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { AccountLifecycle } from "./account-lifecycle.ts";
import { AccountService } from "./accounts.ts";
import { DATA_DIR, instanceConfigs } from "./config.ts";
import type { ProviderSnapshot } from "./contracts.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

vi.mock("./env-path.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env-path.ts")>()),
  augmentedPath: () => "", cliLauncher: () => null,
}));

const bases = { codex: { driver: "codex" } };
const alice = "alice@example.test";
const bob = "bob@example.test";

it("recognizes a terminal login on Refresh after the engine reported expiration", async () => {
  const accounts = new AccountService(join(DATA_DIR, "external"), () => bases);
  const fake = makeFakeDriver({ kind: "codex" }).driver;
  let login: string | undefined = alice;
  const registry = new ProviderRegistry([{
    ...fake, create: async input => ({
      ...await fake.create(input),
      snapshot: async (): Promise<ProviderSnapshot> => ({ state: "available", authenticated: !!login, account: login }),
    }),
  }]);
  await registry.load(instanceConfigs({ instances: bases }, accounts.snapshot));
  const lifecycle = new AccountLifecycle(accounts, registry, {
    referenced: async () => false, reload: async () => {}, invalidate: () => {},
  });
  try {
    await registry.describe({ refresh: true });
    expect(registry.accountAvailable("codex", true)).toBe(true);
    login = undefined;
    await lifecycle.signedOut("codex");
    expect(registry.accountStopped("codex")).toBe(true);
    login = bob;
    await registry.describe({ refresh: true });
    const [row] = await registry.describe({ rescan: true });
    expect(await registry.get("codex")!.snapshot({ refresh: true })).toMatchObject({ authenticated: true, account: bob });
    expect({ ready: registry.accountAvailable("codex", true), account: row.snapshot.account }).toEqual({ ready: true, account: bob });
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});

it("keeps an expired login stopped while its CLI still calls it signed in, and takes it back after a signed-out check", async () => {
  const accounts = new AccountService(join(DATA_DIR, "dead-token"), () => bases);
  const fake = makeFakeDriver({ kind: "codex" }).driver;
  let login: string | undefined = alice;
  const registry = new ProviderRegistry([{
    ...fake, create: async input => ({
      ...await fake.create(input),
      snapshot: async (): Promise<ProviderSnapshot> => ({ state: "available", authenticated: !!login, account: login }),
    }),
  }]);
  await registry.load(instanceConfigs({ instances: bases }, accounts.snapshot));
  const lifecycle = new AccountLifecycle(accounts, registry, {
    referenced: async () => false, reload: async () => {}, invalidate: () => {},
  });
  try {
    await registry.describe({ refresh: true });
    await lifecycle.signedOut("codex");
    await registry.describe({ refresh: true });
    await registry.describe({ rescan: true });
    expect(registry.accountStopped("codex")).toBe(true);
    login = undefined;
    await registry.describe({ refresh: true });
    expect(registry.accountStopped("codex")).toBe(true);
    login = alice;
    await registry.describe({ refresh: true });
    expect(registry.accountAvailable("codex", true)).toBe(true);
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});

it.each([
  ["codex", "codex", "auth.json", "CODEX_HOME", "refresh"],
  ["codex", "codex", "auth.json", "CODEX_HOME", "rescan"],
  ["claude", "claudeAgent", ".credentials.json", "CLAUDE_CONFIG_DIR", "refresh"],
] as const)("re-enables an expired %s login renewed outside Wink with the same account (%s, %s, %s, %s)", async (id, kind, file, envKey, mode) => {
  const root = join(DATA_DIR, `same-renew-${id}-${mode}`);
  const home = join(root, "cli-home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, file), JSON.stringify({ token: "expired-token" }));
  const ownBases = { [id]: { driver: kind } };
  const accounts = new AccountService(join(root, "accounts"), () => ownBases);
  const fake = makeFakeDriver({ kind }).driver;
  const registry = new ProviderRegistry([{
    ...fake, create: async input => ({
      ...await fake.create(input),
      loginConfig: () => ({ cli: id, env: { [envKey]: home } }),
      snapshot: async (): Promise<ProviderSnapshot> => ({ state: "available", authenticated: true, account: alice }),
    }),
  }]);
  await registry.load(instanceConfigs({ instances: ownBases }, accounts.snapshot));
  const lifecycle = new AccountLifecycle(accounts, registry, {
    referenced: async () => false, reload: async () => {}, invalidate: () => {},
  });
  try {
    await registry.describe({ refresh: true });
    expect(registry.accountAvailable(id, true)).toBe(true);
    await lifecycle.signedOut(id);
    expect(registry.accountStopped(id)).toBe(true);
    // Unrenewed dead token still stays blocked on Refresh.
    await registry.describe({ refresh: true });
    expect(registry.accountStopped(id)).toBe(true);
    // Renewed outside Wink with the SAME account.
    writeFileSync(join(home, file), JSON.stringify({ token: "fresh-token" }));
    const [row] = await registry.describe(mode === "rescan" ? { rescan: true } : { refresh: true });
    expect({ ready: registry.accountAvailable(id, true), account: row.snapshot.account }).toEqual({ ready: true, account: alice });
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});

it("re-enables an expired added login renewed outside Wink with the same account on Refresh, and refuses a stranger", async () => {
  const root = join(DATA_DIR, "same-renew-added");
  const accounts = new AccountService(join(root, "accounts"), () => bases);
  const added = await accounts.add("codex");
  const ready = await accounts.identify(added.id, "id-alice");
  writeFileSync(join(ready.home, "auth.json"), JSON.stringify({ token: "expired-added" }));
  let identity = "id-alice";
  let account = alice;
  const fake = makeFakeDriver({ kind: "codex" }).driver;
  const registry = new ProviderRegistry([{
    ...fake, create: async input => ({
      ...await fake.create(input),
      loginConfig: () => ({ cli: "codex", env: { CODEX_HOME: input.account?.home ?? join(root, "base") } }),
      snapshot: async (): Promise<ProviderSnapshot> => input.account
        ? { state: "available", authenticated: true, account, accountIdentity: identity, accountAuthenticated: true }
        : { state: "available", authenticated: false },
    }),
  }]);
  await registry.load(instanceConfigs({ instances: bases }, accounts.snapshot));
  const lifecycle = new AccountLifecycle(accounts, registry, {
    referenced: async () => false, reload: async () => {}, invalidate: () => {},
  });
  try {
    await registry.describe({ refresh: true });
    expect(registry.accountAvailable(ready.id, true)).toBe(true);
    await lifecycle.signedOut(ready.id);
    expect(accounts.get(ready.id)?.state).toBe("stopped");
    expect(registry.accountStopped(ready.id)).toBe(true);
    // Stranger signing into the expired folder must not unblock it.
    identity = "id-bob";
    account = bob;
    writeFileSync(join(ready.home, "auth.json"), JSON.stringify({ token: "bob-token" }));
    await registry.describe({ refresh: true });
    expect(accounts.get(ready.id)?.state).toBe("stopped");
    expect(registry.accountStopped(ready.id)).toBe(true);
    // Same account renewing outside Wink unblocks it on Refresh.
    identity = "id-alice";
    account = alice;
    writeFileSync(join(ready.home, "auth.json"), JSON.stringify({ token: "alice-fresh-token" }));
    await registry.describe({ refresh: true });
    expect(accounts.get(ready.id)?.state).toBe("ready");
    expect(registry.accountAvailable(ready.id, true)).toBe(true);
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});
