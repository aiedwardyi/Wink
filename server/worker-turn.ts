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
  foldedOwners?: readonly (() => boolean)[];
  ownerChat: boolean;
  opts?: { automationSource?: string; unattended?: boolean; commsDepth?: number; guest?: boolean; groupReply?: boolean };
}

// A report may pick up several owner replies before or after dispatch.
function joinedReplies(eligible: () => boolean, folded: ChatDispatch["foldedOwners"]) {
  const replies = new Set(folded);
  return {
    eligible,
    accept: (current: () => boolean) => replies.add(current),
    active: () => {
      if (!eligible()) return false;
      for (const current of replies) if (current()) return true;
      return false;
    },
  };
}

export function createWorkerTurns() {
  const turns = new Map<string, { botId: string; turn: WorkerTurn; joined?: ReturnType<typeof joinedReplies> }>();
  const active = new Map<string, string>();
  return {
    capture(botId: string, threadId: string, instance: Pick<ProviderInstance, "instanceId" | "driverKind" | "account">,
      access?: Pick<SendTurnInput, "approval" | "readOnly" | "attended">, ownerAuto?: () => boolean, chat?: ChatDispatch) {
      const opts = chat?.opts;
      const eligible = access?.approval === "auto" && !access.readOnly && (!chat || (chat.ownerChat && access.attended === true
        && opts?.automationSource === undefined && !opts?.unattended && !opts?.commsDepth && !opts?.guest && !opts?.groupReply));
      // A trusted project can be writable even without any permission arguments.
      const joined = eligible && ownerAuto && chat?.typed === false ? joinedReplies(ownerAuto, chat.foldedOwners) : undefined;
      const auto = eligible && (!chat || (chat.typed ? !!ownerAuto : joined?.active()));
      const turn: WorkerTurn = Object.freeze({ instanceId: instance.instanceId, driverKind: instance.driverKind,
        approval: auto ? "auto" : "ask",
        readOnly: access?.readOnly === true,
        ownerAuto: auto ? (joined?.active ?? ownerAuto) : undefined,
        ...(instance.account ? { account: Object.freeze({ ...instance.account }) } : {}),
      });
      const previous = turns.get(threadId);
      if (previous && previous.botId !== botId && active.get(previous.botId) === threadId) active.delete(previous.botId);
      turns.set(threadId, { botId, turn, joined });
      active.set(botId, threadId);
    },
    beginOwnerSteer(botId: string, threadId: string, ownsReply: () => boolean) {
      const entry = turns.get(threadId);
      const joined = entry?.joined;
      if (entry?.botId !== botId || active.get(botId) !== threadId || !joined) return;
      const ownerAuto = () => ownsReply() && joined.eligible();
      if (!ownerAuto()) return;
      return () => {
        if (turns.get(threadId) !== entry || active.get(botId) !== threadId || !ownerAuto()) return;
        joined.accept(ownsReply);
        if (entry.turn.approval === "auto") return;
        entry.turn = Object.freeze({ ...entry.turn, approval: "auto", ownerAuto: joined.active });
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
