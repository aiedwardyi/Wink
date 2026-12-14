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

interface ChatDispatch {
  typed: boolean;
  ownerChat: boolean;
  opts?: { automationSource?: string; unattended?: boolean; commsDepth?: number; guest?: boolean; groupReply?: boolean };
}

export function createWorkerTurns() {
  const turns = new Map<string, { botId: string; turn: WorkerTurn; pendingOwner?: () => boolean }>();
  const active = new Map<string, string>();
  return {
    capture(botId: string, threadId: string, instance: Pick<ProviderInstance, "instanceId" | "driverKind" | "account">,
      access?: Pick<SendTurnInput, "approval" | "readOnly" | "attended">, ownerAuto?: () => boolean, chat?: ChatDispatch) {
      const opts = chat?.opts;
      const eligible = access?.approval === "auto" && !access.readOnly && (!chat || (chat.ownerChat && access.attended === true
        && opts?.automationSource === undefined && !opts?.unattended && !opts?.commsDepth && !opts?.guest && !opts?.groupReply));
      // A trusted project can be writable even without any permission arguments.
      const auto = eligible && (!chat || (chat.typed && ownerAuto !== undefined));
      const turn: WorkerTurn = Object.freeze({ instanceId: instance.instanceId, driverKind: instance.driverKind,
        approval: auto ? "auto" : "ask",
        readOnly: access?.readOnly === true,
        ownerAuto: auto ? ownerAuto : undefined,
        ...(instance.account ? { account: Object.freeze({ ...instance.account }) } : {}),
      });
      const previous = turns.get(threadId);
      if (previous && previous.botId !== botId && active.get(previous.botId) === threadId) active.delete(previous.botId);
      turns.set(threadId, { botId, turn, pendingOwner: eligible && chat?.typed === false ? ownerAuto : undefined });
      active.set(botId, threadId);
    },
    beginOwnerSteer(botId: string, threadId: string, ownsReply: () => boolean) {
      const entry = turns.get(threadId);
      const pending = entry?.pendingOwner;
      if (entry?.botId !== botId || active.get(botId) !== threadId || !pending) return;
      const ownerAuto = () => ownsReply() && pending();
      if (!ownerAuto()) return;
      return () => {
        if (turns.get(threadId) !== entry || active.get(botId) !== threadId || entry.pendingOwner !== pending || !ownerAuto()) return;
        entry.turn = Object.freeze({ ...entry.turn, approval: "auto", ownerAuto });
        entry.pendingOwner = undefined;
      };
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
