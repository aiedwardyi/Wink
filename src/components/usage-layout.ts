import type { UsageBoardAccount, UsageBoardEngine } from "@/lib/usage-board";

export const USAGE_LAYOUT: "A" | "B" = "B";

export function usageAccounts(engine: UsageBoardEngine): UsageBoardAccount[] {
  // A signed-out Gemini account shows its sign-in state only: a reading held from before is stale.
  return engine.accounts.filter((account) => !account.credit)
    .map((account) => engine.engine === "gemini" && account.signIn === "signed-out" ? { ...account, windows: [], observedAt: null } : account);
}
