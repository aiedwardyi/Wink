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
