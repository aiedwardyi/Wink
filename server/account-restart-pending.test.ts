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

it("keeps an accepted addition pending across restart until the first identity check answers", async () => {
  const dir = join(DATA_DIR, "accepted");
  const saved = new AccountService(dir, () => bases);
  const { id } = await saved.add("codex");
  await saved.identify(id, undefined, true);
  const accounts = new AccountService(dir, () => bases);
  const fake = makeFakeDriver({ kind: "codex" }).driver;
  let known = false;
  const registry = new ProviderRegistry([{
    ...fake, create: async input => ({
      ...await fake.create(input), account: input.account,
      snapshot: async (): Promise<ProviderSnapshot> => input.account && !known
        ? { state: "available" }
        : { state: "available", authenticated: true, account: alice, accountIdentity: "alice" },
    }),
  }]);
  await registry.load(instanceConfigs({ instances: bases }, accounts.snapshot), { deferAccountAuth: true });
  const lifecycle = new AccountLifecycle(accounts, registry, {
    referenced: async () => false, reload: async () => {}, invalidate: () => {},
  });
  try {
    await lifecycle.restore();
    expect(registry.accountChecking(id)).toBe(true);
    const checking = lifecycle.signInResult(id, "pc");
    known = true;
    await registry.retryAccount(id);
    expect(lifecycle.signInResult(id, "pc")).toEqual({ state: "duplicate", existingId: "codex" });
    expect(checking).toMatchObject({ state: "pending" });
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});

it("ends the wait of an accepted addition once its first check after a restart reads it signed out", async () => {
  const dir = join(DATA_DIR, "accepted-signed-out");
  const saved = new AccountService(dir, () => bases);
  const { id } = await saved.add("codex");
  await saved.identify(id, undefined, true);
  const accounts = new AccountService(dir, () => bases);
  const fake = makeFakeDriver({ kind: "codex" }).driver;
  const registry = new ProviderRegistry([{
    ...fake, create: async input => ({
      ...await fake.create(input), account: input.account,
      snapshot: async (): Promise<ProviderSnapshot> => ({ state: "available", authenticated: false }),
    }),
  }]);
  await registry.load(instanceConfigs({ instances: bases }, accounts.snapshot), { deferAccountAuth: true });
  const lifecycle = new AccountLifecycle(accounts, registry, {
    referenced: async () => false, reload: async () => {}, invalidate: () => {},
  });
  try {
    await lifecycle.restore();
    expect(accounts.get(id)?.state).toBe("stopped");
    expect(lifecycle.signInResult(id, "pc")).toEqual({ state: "complete" });
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
  }
});
