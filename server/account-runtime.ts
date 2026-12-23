import { AccountError, type AccountService } from "./accounts.ts";
import { AccountLifecycle, type MainChange, type PaneCheck } from "./account-lifecycle.ts";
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
  number?(id: string): number | undefined;
  leaveGeminiKeyMode?(baseId: string): Promise<void>;
}) {
  const bots = deps.bots ?? new BotAccounts(deps.accounts, deps.registry, deps.store, {
    captured: (threadId) => deps.providers.current(threadId),
  });
  const engineOf = (id: string) => deps.accounts.get(id)?.of ?? id;
  const starting = new Set<{ id: string; generation: number }>();
  const lifecycle = new AccountLifecycle(deps.accounts, deps.registry, {
    reload: deps.reload,
    changed: deps.changed,
    onMainChanged: deps.onMainChanged,
    number: deps.number,
    leaveGeminiKeyMode: deps.leaveGeminiKeyMode,
    configBusy: deps.configBusy,
    panesBusy: (id, check) => accountPanesBusy(deps.terminal(), id, engineOf(id), check),
    glance: (id) => {
      const probe = deps.registry.glance(id);
      const usage = deps.usage.pending(id);
      const pending = [probe, usage].filter((job): job is Promise<void> => Boolean(job));
      return pending.length ? Promise.all(pending).then(() => {}) : undefined;
    },
    referenced: async (id, activeOnly) => {
      const of = engineOf(id);
      if (!activeOnly && deps.accounts.defaultFor(of) === id) return "Main";
      if ([...starting].some((hold) => hold.id === id && hold.generation === (deps.accounts.get(id)?.generation ?? 0))) return "starting turn";
      if (deps.providers.inUse(id)) return "provider reload hold";
      const busy = deps.registry.accountBusyReason(id);
      if (busy) return busy;
      if (deps.usage.busy(id)) return "usage read";
      for (const bot of deps.store.bots) {
        const selected = bots.references(bot, id);
        const captured = deps.providers.current(bot.activeThreadId ?? bot.threadId);
        if (selected && (!activeOnly || (deps.botActive(bot.id) && !captured))) return `bot ${bot.id} selection`;
        // A dispatch claim may still be setting up its captured instance.
        if (activeOnly && !captured && deps.botActive(bot.id) && [bot.modelSelection, bot.pendingModelSelection].some((selection) => selection?.instanceId === of)) return `bot ${bot.id} dispatch claim`;
        const adapter = deps.registry.get(id)?.adapter;
        for (const task of bot.tasks ?? []) {
          if (adapter?.hasSession(task.threadId)) return `task ${task.threadId} session`;
          if (adapter?.hasBackgroundWork?.(task.threadId)) return `task ${task.threadId} background work`;
        }
      }
      if (activeOnly) return false;
      const { count, unknown } = await accountPanes(deps.terminal(), id, of, true);
      const panes = count + unknown;
      return panes > 0 && `${panes} live pane${panes === 1 ? "" : "s"}`;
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

const hostUnknown = () => new AccountError("Terminal host is unreachable or account pane state is unknown; try signing out again when the host is available", 409, "host-unknown");

async function accountPanes(terminal: TerminalBridgeAccess | null, id: string, engine: string, working?: boolean) {
  const panes = await livePanesForAccount(terminal, id, engine, undefined, working);
  if (!panes) throw hostUnknown();
  return panes;
}

export async function accountPanesBusy(terminal: TerminalBridgeAccess | null, id: string, engine = id, { activeOnly, signedOut, working }: PaneCheck = {}): Promise<boolean> {
  const { count, unknown } = await accountPanes(terminal, id, engine, working);
  // An unnamed helper can only be using a login that still exists.
  if (unknown && !signedOut) return true;
  if (activeOnly && count > 0) {
    const workers = await liveWorkerRuns(terminal);
    if (!workers.known) throw hostUnknown();
    return workers.runs.some((run) => run.accountId === id && (run.state === "busy" || run.state === "starting"));
  }
  return count > 0;
}
