import { Check, ShieldCheck, X } from "lucide-react";
import { api, useStoreDispatch, useStoreSelect, visibleMessages, type Bot, type Group, type Message } from "@/state/store";
import { currentAlarm, isOpenRequest } from "../../shared/open-question";
import { pendingApproval, pendingApprovals, PendingApprovalActions } from "./PendingApproval";
import { ApprovalDetail } from "./ApprovalDetail";
import { MemoryCleanUndo } from "./MemoryCleanRow";
import { useChatPreview } from "@/lib/chat-preview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { cardOutcome } from "@/lib/routine-card";

/** The tool's own name is noise to a human: mcp__ogb__computer_batch is
 * "computer batch", Bash is "run a command". */
function toolLabel(tool?: string): string {
  if (!tool) return t("approval.action.generic");
  const bare = tool.replace(/^mcp__[^_]+__/, "").replace(/_/g, " ");
  const nice: Record<string, string> = {
    Bash: t("approval.action.runCommand"),
    Read: t("approval.action.readFile"),
    Write: t("approval.action.writeFile"),
    Edit: t("approval.action.editFile"),
    WebFetch: t("approval.action.fetchPage"),
    WebSearch: t("approval.action.searchWeb"),
    schedule_routine: t("approval.action.scheduleRoutine"),
    manage_routine: t("approval.action.changeRoutine"),
  };
  return nice[tool] ?? bare;
}

function wantsLine(botName: string | undefined, tool?: string): string {
  const action = toolLabel(tool);
  return botName ? t("approval.wantsNamed", { name: botName, action }) : t("approval.wants", { action });
}

function RoutineUndo({ routineId }: { routineId: string }) {
  const dispatch = useStoreDispatch();
  const here = useStoreSelect((state) => state.routines.some((routine) => routine.id === routineId));
  if (!here) return null;
  return (
    <MemoryCleanUndo
      onUndo={() =>
        void api(`/api/routines/${routineId}`, { method: "DELETE" })
          .then(() => dispatch({ type: "routineDeleted", routineId }))
          .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }))
      }
    />
  );
}

function InlineDecision({ chat, bot, message, children }: { chat: Bot | Group; bot?: Bot; message: Message; children: React.ReactNode }) {
  const dispatch = useStoreDispatch();
  const routines = useStoreSelect(state => state.routines);
  const group = "memberIds" in chat;
  const visible = group ? chat.messages : visibleMessages(chat);
  if (!currentAlarm(message, visible, routines)) return null;
  if (pendingApprovals(visible, { ...chat, routines })[0]?.message.id === message.id) return children;
  return (
    <>
      {children}
      <PendingApprovalActions
        pending={pendingApproval(message)}
        threadId={chat.threadId}
        bot={bot}
        onCancelTurn={() => dispatch(group ? { type: "interruptGroup", groupId: chat.id } : { type: "interrupt", botId: chat.id })}
      />
    </>
  );
}

export function ApprovalCard({ chat, bot, message }: {
  chat?: Bot | Group;
  /** who is asking, for the "Name wants to …" line */
  bot?: Bot;
  message: Message;
}) {
  const preview = useChatPreview();
  const card = message.card;
  if (!card) return null;
  const outcome = cardOutcome(card);
  const isRoutineRequest = Boolean(card.routineRequest);
  const routineAction = card.routineRequest?.operation.action;
  const madeAtOnce = routineAction === "create" && card.routineRequest?.atOnce;
  const routineId = card.routineRequest?.resultId;
  const displayTool = isRoutineRequest
    ? routineAction === "create" ? "schedule_routine" : "manage_routine"
    : card.tool;

  const status = (
    <div className="mt-3 flex items-center gap-1.5 text-[13px] text-ink-secondary">
      {outcome?.allowed ? (
        <>
          <Check size={14} className="text-success" />
          {t(outcome.said)}
          {madeAtOnce && routineId && <RoutineUndo routineId={routineId} />}
        </>
      ) : outcome ? (
        <>
          <X size={14} /> {t(outcome.said)}
        </>
      ) : (
        <>
          <ShieldCheck size={14} className="text-accent" />
          {isRoutineRequest ? t("approval.waitConfirm") : t("approval.waitAnswer")}
        </>
      )}
    </div>
  );

  return (
    <div
      className={cn(
        "w-full max-w-[840px] rounded-2xl border bg-card p-4",
        outcome ? "border-hairline/30 opacity-70" : "border-accent/40",
      )}
    >
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-[15px] font-semibold text-ink">
          {outcome && isRoutineRequest ? t(outcome.said) : wantsLine(bot?.name, displayTool)}
        </div>
        {displayTool && !isRoutineRequest && displayTool !== "schedule_routine" && displayTool !== "manage_routine" && <span className="shrink-0 font-mono text-[11px] text-ink-secondary">{displayTool}</span>}
      </div>

      {/* what, exactly */}
      <ApprovalDetail
        card={card}
        label={isRoutineRequest ? t("approval.routineDetails") : t("approval.details")}
        className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink"
      />

      {card.held && (
        <div className="mt-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12.5px] text-warning">
          {card.held}
        </div>
      )}

      {chat && !preview && isOpenRequest(message) && card.tool
        ? <InlineDecision chat={chat} bot={bot} message={message}>{status}</InlineDecision> : status}
    </div>
  );
}
