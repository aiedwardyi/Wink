import type { AccountContext } from "./account-policy.ts";
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";

export interface WorkerTurn {
  readonly roomAsk?: string;
  readonly instanceId: string;
  readonly driverKind: string;
  readonly account?: AccountContext;
  readonly approval?: "ask" | "auto";
  readonly readOnly?: boolean;
  readonly ownerAuto?: () => boolean;
}

export type WorkerTurnResolver = (botId: string, threadId?: string) => WorkerTurn | undefined;

export function createWorkerTurns() {
  const turns = new Map<string, { botId: string; turn: WorkerTurn }>();
  const activeThread = (botId: string) => {
    let only: string | undefined;
    for (const [threadId, owner] of turns) {
      if (owner.botId !== botId) continue;
      if (only !== undefined) return undefined;
      only = threadId;
    }
    return only;
  };
  return {
    capture(botId: string, threadId: string, instance: Pick<ProviderInstance, "instanceId" | "driverKind" | "account">,
      access?: Pick<SendTurnInput, "approval" | "readOnly">, ownerAuto?: () => boolean, roomAsk?: string) {
      const auto = access?.approval === "auto" && !access.readOnly;
      const turn: WorkerTurn = Object.freeze({ ...(roomAsk && { roomAsk }), instanceId: instance.instanceId, driverKind: instance.driverKind,
        approval: auto ? "auto" : "ask",
        readOnly: access?.readOnly === true,
        ownerAuto: auto ? ownerAuto : undefined,
        ...(instance.account ? { account: Object.freeze({ ...instance.account }) } : {}),
      });
      turns.set(threadId, { botId, turn });
    },
    resolveWorkerTurn(botId: string, threadId = activeThread(botId)): WorkerTurn | undefined {
      const owner = threadId && turns.get(threadId);
      return owner && owner.botId === botId ? owner.turn : undefined;
    },
    roomAsk: (slot: string) => turns.get(slot)?.turn.roomAsk,
    activeThread,
    settled(threadId: string) {
      turns.delete(threadId);
    },
  };
}
