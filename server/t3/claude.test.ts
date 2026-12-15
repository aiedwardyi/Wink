import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { AccountService } from "../accounts.ts";
import { BotAccounts } from "../bot-accounts.ts";
import { DATA_DIR, ensureDirs } from "../config.ts";
import { ClaudeDriver } from "../drivers/claude.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { Store } from "../store.ts";
import { claudeAccounts } from "./claude.ts";

const cli = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));
const email = "user@example.test";
const orgId = "example";
const status = { loggedIn: true, authMethod: "claude.ai", email, orgId, subscriptionType: null, planTier: "other" };

it.each([
  ["free", status, true],
  ["explicit free plan", { ...status, subscriptionType: "free" }, true],
  ["unknown plan", { ...status, orgId: undefined }, false],
  ["API key", { ...status, authMethod: "api_key" }, false],
  ["paid", { ...status, subscriptionType: "pro", planTier: "pro" }, false],
  ["signed out", { ...status, loggedIn: false }, false],
  ["another organization", { ...status, orgId: "other" }, false],
  ["another user", { ...status, email: "other@example.test" }, false],
  ["network failure", { error: "Network error" }, false],
  ["used-up limit", { error: "HTTP 429 Too Many Requests" }, false],
] as const)("checks the Claude plan at sign-in and refresh for %s", async (_, answer, free) => {
  ensureDirs();
  chmodSync(cli, 0o755);
  const home = mkdtempSync(join(DATA_DIR, "plan-"));
  const file = join(home, "status.json");
  const instances = { claude: { driver: "claudeAgent", config: { cli }, environment: { CLAUDE_CONFIG_DIR: home, FAKE_CLAUDE_AUTH_FILE: file } } };
  const registry = new ProviderRegistry([ClaudeDriver]);
  const accounts = new AccountService(home, () => instances);
  const bots = new BotAccounts(accounts, registry, new Store(() => ({ instanceId: "claude", model: "default" })), { captured: () => null });
  const ready = () => claudeAccounts({ instances }, accounts, bots, registry, new Map()).accounts[0].ready;
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationType: "claude_free", emailAddress: email, organizationUuid: orgId } }));
  const report = (value: object) => writeFileSync(file, JSON.stringify({ ...value, configDirectory: home }));
  report(answer);
  try {
    await registry.load(instances);
    const checked = await registry.readSignInSnapshot("claude", true);
    const [row] = await registry.describe({ refresh: true });
    expect(checked.authenticated).toBe("loggedIn" in answer ? answer.loggedIn : undefined);
    expect(checked.reason === "inactive_subscription").toBe(free);
    expect(row.snapshot.reason === "inactive_subscription").toBe(free);
    if ("loggedIn" in answer) expect(ready()).toBe(answer.loggedIn && !free);
    if (free) {
      report({ ...status, subscriptionType: "pro", planTier: "pro" });
      expect((await registry.readSignInSnapshot("claude", true)).reason).toBeUndefined();
      await registry.describe({ refresh: true });
      expect(ready()).toBe(true);
    }
  } finally {
    await registry.disposeAll();
  }
});
