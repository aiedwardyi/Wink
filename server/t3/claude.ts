import type { AccountService } from "../accounts.ts";
import type { BotAccounts } from "../bot-accounts.ts";
import { instanceConfigs, type AppConfig } from "../config.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { RateLimitsMap } from "../rate-limits-store.ts";

const signedIn = (row: ReturnType<AccountService["list"]>[number], accounts: AccountService): boolean =>
  row.state === "ready" && !row.userSignedOut && !accounts.drains[row.id];

export function codexAccounts(cfg: AppConfig, accounts: AccountService, bots: BotAccounts, registry: ProviderRegistry) {
  const main = bots.routedAccount("codex") ?? "codex";
  const rows = accounts.list().filter(row => row.of === "codex" && row.driverKind === "codex");
  return { main, accounts: rows.map(row => ({
    id: row.id,
    home: row.existing ? instanceConfigs(cfg).codex?.environment?.CODEX_HOME : accounts.get(row.id)?.home,
    ready: signedIn(row, accounts) && registry.accountAvailable(row.id),
    unanswered: signedIn(row, accounts) && registry.unanswered(row.id),
  })) };
}

export function claudeAccounts(cfg: AppConfig, accounts: AccountService, bots: BotAccounts, registry: ProviderRegistry, limits: RateLimitsMap) {
  const main = bots.routedAccount("claude") ?? "claude";
  const order = cfg.usageOrder?.orders.claude ?? [];
  const rows = accounts.list().filter(row => row.of === "claude" && row.driverKind === "claudeAgent");
  return { main, order, accounts: rows.map(row => ({
    id: row.id,
    home: row.existing ? instanceConfigs(cfg).claude?.environment?.CLAUDE_CONFIG_DIR : accounts.get(row.id)?.home,
    ready: signedIn(row, accounts) && registry.accountAvailable(row.id) && !registry.inactiveSubscription(row.id),
    unanswered: signedIn(row, accounts) && registry.unanswered(row.id),
    windows: limits.get(row.id)?.windows,
  })) };
}
