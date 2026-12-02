// Per-app consent for Windows host control: the first time a bot wants an app,
// its call waits here until the person answers.
import { randomUUID } from "node:crypto";

export type AppDecision = "allow" | "once" | "deny";
export type AppAsk = { id: string; botId: string; threadId: string; app: string; label: string };

// Under the loopback request ceiling, so an unanswered ask comes back as a deny.
const ASK_TIMEOUT_MS = 240_000;

export function createAppGate({
  remembered,
  remember,
  asked,
  timeoutMs = ASK_TIMEOUT_MS,
}: {
  remembered: (botId: string) => readonly string[];
  remember: (botId: string, app: string) => void;
  /** Phase 2 renders this as the ask card. */
  asked: (ask: AppAsk) => void;
  timeoutMs?: number;
}) {
  const pending = new Map<string, AppAsk & { settle: (decision: AppDecision) => void }>();
  const once = new Map<string, Set<string>>();
  const turn = (ask: { botId: string; threadId: string }) => `${ask.botId}\0${ask.threadId}`;

  return {
    ask(input: Omit<AppAsk, "id">): Promise<boolean> {
      if (remembered(input.botId).includes(input.app) || once.get(turn(input))?.has(input.app)) return Promise.resolve(true);
      const ask = { ...input, id: randomUUID() };
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => settle("deny"), timeoutMs);
        timer.unref?.();
        function settle(decision: AppDecision) {
          clearTimeout(timer);
          pending.delete(ask.id);
          if (decision === "allow") remember(ask.botId, ask.app);
          if (decision === "once") once.set(turn(ask), new Set([...(once.get(turn(ask)) ?? []), ask.app]));
          resolve(decision !== "deny");
        }
        pending.set(ask.id, { ...ask, settle });
        asked(ask);
      });
    },
    answer(id: string, decision: AppDecision): boolean {
      const ask = pending.get(id);
      if (!ask) return false;
      ask.settle(decision);
      return true;
    },
    pending(): AppAsk[] {
      return [...pending.values()].map(({ settle: _, ...ask }) => ask);
    },
    /** A turn's end or Stop: "Just once" lapses and open asks are denied. */
    endTurn(botId: string, threadId: string): void {
      once.delete(turn({ botId, threadId }));
      for (const ask of [...pending.values()]) if (ask.botId === botId && ask.threadId === threadId) ask.settle("deny");
    },
  };
}
