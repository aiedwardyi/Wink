import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { AccountLifecycle } from "./account-lifecycle.ts";
import { AccountService } from "./accounts.ts";
import { BotAccounts } from "./bot-accounts.ts";
import { DATA_DIR, instanceConfigs } from "./config.ts";
import type { ProviderSnapshot } from "./contracts.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { Store } from "./store.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

vi.mock("./env-path.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env-path.ts")>()),
  augmentedPath: () => "", cliLauncher: () => null,
}));

const bases = { codex: { driver: "codex" } };
const alice = "alice@example.test";
const bob = "bob@example.test";

it("keeps a replacement login when Retry Sign Out follows a failed Main removal", async () => {
  const accounts = new AccountService(join(DATA_DIR, "retry"), () => bases);
  const backup = await accounts.add("codex");
  await accounts.identify(backup.id, "backup");
  const fake = makeFakeDriver({ kind: "codex" }).driver;
  let login: string | undefined = alice;
  const registry = new ProviderRegistry([{
    ...fake, defaultConfig: () => ({ cli: "fake" }), install: { login: { args: ["login"] }, logout: ["logout"] },
    create: async (input) => ({
      ...await fake.create(input), account: input.account,
      snapshot: async (): Promise<ProviderSnapshot> => input.account
        ? { state: "available", authenticated: true, accountIdentity: "backup", account: "backup@example.test" }
        : { state: "available", authenticated: !!login, account: login },
    }),
  }]);
  await registry.load(instanceConfigs({ instances: bases }, accounts.snapshot));
  const store = new Store(() => ({ instanceId: "codex", model: "codex-1" }));
  const bots = new BotAccounts(accounts, registry, store, { captured: () => null });
  const lifecycle = new AccountLifecycle(accounts, registry, {
    referenced: async () => false, reload: async () => {}, invalidate: () => {},
  }, bots);
  const ended: string[] = [];
  const start = vi.spyOn(registry.logins, "start").mockImplementation(async () => {
    if (login === bob) { ended.push(login); login = undefined; }
    return {};
  });
  vi.spyOn(registry.logins, "wait").mockResolvedValue(undefined);
  vi.spyOn(registry.logins, "state").mockImplementation(() => login ? "failed" : "complete");
  try {
    await expect(lifecycle.remove("codex", backup.id, undefined, alice)).rejects.toMatchObject({ code: "sign-out-failed" });
    expect(start).toHaveBeenCalledOnce();
    const retry = accounts.shownDrain("codex")!;
    expect(retry.phase).toBe("failed");
    login = bob;
    await lifecycle.remove("codex", retry.destinationId).catch((error) => expect(error.code).toBe("login-changed"));
    expect(ended).toEqual([]);
  } finally {
    lifecycle.dispose();
    await registry.disposeAll();
    vi.restoreAllMocks();
  }
});
