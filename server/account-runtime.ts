import { AccountError, type AccountService } from "./accounts.ts";
import { AccountLifecycle, type MainChange } from "./account-lifecycle.ts";
import { BotAccounts } from "./bot-accounts.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { ProviderReload } from "./harness/provider-reload.ts";
import type { Store } from "./store.ts";
import type { RateLimitsMap } from "./rate-limits-store.ts";
import type { createUsageRefresh } from "./usage-refresh.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";
import { livePanesForAccount, liveWorkerRuns } from "./worker-panes.ts";

export function createAccountRuntime(deps: {
  accounts: AccountService; registry: ProviderRegistry; providers: ProviderReload; store: Store;
  reload(): Promise<void>; rateLimits: RateLimitsMap; saveRateLimits(): void;
  usage: ReturnType<typeof createUsageRefresh>; availability: Map<string, boolean>;
  invalidateWaits(id: string): void;
  botActive(id: string): boolean; terminal(): TerminalBridgeAccess | null; configBusy(): boolean;
  bots?: BotAccounts;
  changed?(usageId?: string): void;
  onMainChanged?(change: MainChange): void;
  recheck?(): Promise<unknown>;
  number?(id: string): number | undefined;
}) {
  const bots = deps.bots ?? new BotAccounts(deps.accounts, deps.registry, deps.store, {
    captured: (threadId) => deps.providers.current(threadId),
  });
  const starting = new Set<{ id: string; generation: number }>();
  const lifecycle = new AccountLifecycle(deps.accounts, deps.registry, {
    reload: deps.reload,
    changed: deps.changed,
    onMainChanged: deps.onMainChanged,
    number: deps.number,
    configBusy: deps.configBusy,
    recheck: deps.recheck,
    panesBusy: (id, activeOnly) => accountPanesBusy(deps.terminal(), id, activeOnly),
    glance: (id) => {
      const probe = deps.registry.glance(id);
      const usage = deps.usage.pending(id);
      const pending = [probe, usage].filter((job): job is Promise<void> => Boolean(job));
      return pending.length ? Promise.all(pending).then(() => {}) : undefined;
    },
    referenced: async (id, activeOnly) => {
      if (!activeOnly && deps.accounts.defaultFor(deps.accounts.get(id)?.of ?? id) === id) return "Main";
      if ([...starting].some((hold) => hold.id === id && hold.generation === (deps.accounts.get(id)?.generation ?? 0))) return "starting turn";
      if (deps.providers.inUse(id)) return "provider reload hold";
      for (const bot of deps.store.bots) {
        const selected = bots.references(bot, id);
        const captured = deps.providers.current(bot.activeThreadId ?? bot.threadId);
        if (selected && (!activeOnly || (deps.botActive(bot.id) && !captured))) return `bot ${bot.id} selection`;
        const of = deps.accounts.get(id)?.of ?? id;
        // A dispatch claim may still be setting up its captured instance.
        if (activeOnly && !captured && deps.botActive(bot.id) && [bot.modelSelection, bot.pendingModelSelection].some((selection) => selection?.instanceId === of)) return `bot ${bot.id} dispatch claim`;
        const adapter = deps.registry.get(id)?.adapter;
        for (const task of bot.tasks ?? []) {
          if (adapter?.hasSession(task.threadId)) return `task ${task.threadId} session`;
          if (adapter?.hasBackgroundWork?.(task.threadId)) return `task ${task.threadId} background work`;
        }
      }
      // Sign-out can ignore a second short job after waiting for the first.
      const busy = deps.registry.accountBusyReason(id);
      if (busy) return busy;
      const panes = activeOnly ? 0 : await livePaneCount(deps.terminal(), id);
      if (panes > 0) return `${panes} live pane${panes === 1 ? "" : "s"}`;
      return deps.usage.busy(id) && "usage read";
    },
    invalidate: (id) => {
      deps.registry.invalidateAccount(id);
      deps.usage.invalidate(id);
      deps.rateLimits.delete(id);
      deps.saveRateLimits();
      deps.availability.delete(id);
      deps.invalidateWaits(id);
      deps.store.clearAccountSessions(id);
    },
  }, bots);
  return Object.assign(lifecycle, {
    holdStarting(accountId: string, generation: number) {
      const hold = { id: accountId, generation };
      starting.add(hold);
      return () => { starting.delete(hold); };
    },
  });
}

async function livePaneCount(terminal: TerminalBridgeAccess | null, id: string) {
  const panes = await livePanesForAccount(terminal, id);
  if (panes.unknown) throw new AccountError("Terminal host is unreachable or account pane state is unknown; try signing out again when the host is available", 409, "host-unknown");
  return panes.count;
}

export async function accountPanesBusy(terminal: TerminalBridgeAccess | null, id: string, activeOnly = false): Promise<boolean> {
  const count = await livePaneCount(terminal, id);
  if (activeOnly && count > 0) {
    const workers = await liveWorkerRuns(terminal);
    if (!workers.known) throw new AccountError("Terminal host is unreachable or account pane state is unknown; try signing out again when the host is available", 409, "host-unknown");
    return workers.runs.some((run) => run.accountId === id && (run.state === "busy" || run.state === "starting"));
  }
  return count > 0;
}
