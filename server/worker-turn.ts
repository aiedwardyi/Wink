import type { AccountContext } from "./account-policy.ts";
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";

export interface WorkerTurn {
  readonly instanceId: string;
  readonly driverKind: string;
  readonly account?: AccountContext;
  readonly approval?: "ask" | "auto";
  readonly readOnly?: boolean;
  readonly ownerAuto?: () => boolean;
}

export type WorkerTurnResolver = (botId: string) => WorkerTurn | undefined;

export function createWorkerTurns() {
  const turns = new Map<string, { botId: string; turn: WorkerTurn }>();
  const active = new Map<string, string>();
  return {
    capture(botId: string, threadId: string, instance: Pick<ProviderInstance, "instanceId" | "driverKind" | "account">,
      access?: Pick<SendTurnInput, "approval" | "readOnly">, ownerAuto?: () => boolean) {
      const auto = access?.approval === "auto" && !access.readOnly;
      const turn: WorkerTurn = Object.freeze({ instanceId: instance.instanceId, driverKind: instance.driverKind,
        approval: auto ? "auto" : "ask",
        readOnly: access?.readOnly === true,
        ownerAuto: auto ? ownerAuto : undefined,
        ...(instance.account ? { account: Object.freeze({ ...instance.account }) } : {}),
      });
      const previous = turns.get(threadId);
      if (previous && previous.botId !== botId && active.get(previous.botId) === threadId) active.delete(previous.botId);
      turns.set(threadId, { botId, turn });
      active.set(botId, threadId);
    },
    resolveWorkerTurn(botId: string): WorkerTurn | undefined {
      const threadId = active.get(botId);
      return threadId ? turns.get(threadId)?.turn : undefined;
    },
    activeThread: (botId: string) => active.get(botId),
    settled(threadId: string) {
      const entry = turns.get(threadId);
      if (entry && active.get(entry.botId) === threadId) active.delete(entry.botId);
      turns.delete(threadId);
    },
  };
}
