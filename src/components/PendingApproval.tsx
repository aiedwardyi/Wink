// Pending approval, ported from the upstream pattern: an approval does
// not sit in the transcript waiting to be noticed — it takes over the
// composer. The prompt is disabled, a strip above it says exactly what
// is being asked, and the send row is replaced by the decisions.
//
// Faithful details worth keeping: one at a time with an "n of N" counter,
// the detail printed raw in a monospace block that is NEVER truncated
// (it scrolls instead), and the buttons ordered least-destructive-last so
// the primary action sits under your thumb.
import { memo, useRef, useState } from "react";
import { useStoreDispatch, type Bot, type Message } from "@/state/store";
import { cn } from "@/lib/cn";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { t } from "@/lib/i18n";

interface ApprovalLabels {
  [tool: string]: string;
}

export interface Pending {
  message: Message;
  requestId: string;
  tool: string;
  /** the narrow grant "always allow" writes, computed server-side */
  allowKey?: string;
  detail: string;
  held?: string;
}

/** The persisted payload is the authoritative marker. Tool names are
 * provider-authored display strings and can collide with ours. */
export function isRoutineApproval(pending: Pending): boolean {
  return Boolean(pending.message.card?.routineRequest);
}

/** Open approvals on a thread, oldest first — answered/dismissed drop out. */
export function pendingApprovals(messages: Message[]): Pending[] {
  return messages
    .filter((m) => m.kind === "options" && m.card?.requestId && m.card.tool && !m.card.answered && !m.card.dismissed)
    .map((m) => ({
      message: m,
      requestId: m.card!.requestId!,
      tool: m.card!.tool!,
      allowKey: m.card!.allowKey,
      detail: m.card!.subtitle,
      held: m.card!.held,
    }));
}

/** Routine cards can carry every instruction the user asked for (up to
 * 20,000 characters). Calls should announce the concise, visible title and
 * let the user review those details on screen instead of reading them all. */
export function spokenApprovalPrompt(pending: Pending, requester: string): string {
  const isRoutineRequest = isRoutineApproval(pending);
  if (!isRoutineRequest) {
    return t("approval.spoken", { name: requester, tool: pending.tool, detail: pending.detail });
  }
  const raw = pending.message.card?.title.trim() || t("approval.confirmThisRoutine");
  const title = /[.!?]$/.test(raw) ? raw : `${raw}.`;
  return t("approval.spokenRoutine", { name: requester, title });
}

function label(pending: Pending): string {
  if (isRoutineApproval(pending)) {
    return pending.message.card?.routineRequest?.operation.action === "create"
      ? t("approval.confirmRoutine")
      : t("approval.confirmRoutineChange");
  }
  const nice: ApprovalLabels = {
    Bash: t("approval.commandRequested"),
    shell: t("approval.commandRequested"),
    Read: t("approval.fileReadRequested"),
    Write: t("approval.fileChangeRequested"),
    Edit: t("approval.fileChangeRequested"),
    edit: t("approval.fileChangeRequested"),
  };
  return nice[pending.tool] ?? t("approval.requested");
}

export const PendingApprovalPanel = memo(function PendingApprovalPanel({
  pending,
  count,
  index,
}: {
  pending: Pending;
  count: number;
  index: number;
}) {
  return (
    <div
      role="region"
      aria-label={isRoutineApproval(pending) ? t("approval.pendingRoutineAria") : t("approval.pending")}
      className="flex min-h-0 flex-col overflow-y-auto rounded-t-2xl border-b border-hairline/50 bg-control/40 px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-2" aria-live="polite">
        <span className="text-[11px] uppercase tracking-[0.18em] text-ink-secondary">{t("approval.pending")}</span>
        {count > 1 && (
          <span className="rounded-full bg-control px-1.5 py-0.5 text-[11px] tabular-nums text-ink-secondary">
            {t("find.of", { current: index + 1, total: count })}
          </span>
        )}
        <span className="text-[13px] text-ink">{label(pending)}</span>
        <span className="font-mono text-[11px] text-ink-secondary">
          {isRoutineApproval(pending)
            ? pending.message.card?.routineRequest?.operation.action === "create"
              ? "schedule_routine"
              : "manage_routine"
            : pending.tool}
        </span>
      </div>
      {/* never truncated — long commands wrap and scroll */}
      <pre
        tabIndex={0}
        aria-label={isRoutineApproval(pending) ? t("approval.reviewRoutine") : t("approval.reviewDetails")}
        className="mt-2 max-h-40 min-h-[1lh] overflow-auto overscroll-contain whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-ink"
      >
        {pending.detail}
      </pre>
      {pending.held && <div className="mt-2 text-[12px] text-warning">{pending.held}</div>}
    </div>
  );
});

export function PendingApprovalActions({
  pending,
  threadId,
  bot,
  onCancelTurn,
  waitForAnswer = false,
}: {
  pending: Pending;
  threadId: string;
  /** who asked — "always allow" is remembered against them */
  bot?: Bot;
  onCancelTurn: () => void;
  waitForAnswer?: boolean;
}) {
  const dispatch = useStoreDispatch();
  const terminal = isTerminalSkin(useSkin());
  const isRoutineRequest = isRoutineApproval(pending);
  const sent = useRef(false);
  const [sending, setSending] = useState(false);
  const decide = (behavior: "allow" | "deny", always = false) => {
    if (sent.current) return;
    if (waitForAnswer) {
      sent.current = true;
      setSending(true);
    }
    dispatch({
      type: "decideRequest",
      threadId,
      requestId: pending.requestId,
      behavior,
      message: behavior === "deny" ? "Denied by the user." : undefined,
      alwaysAllow: always && bot && pending.allowKey ? { botId: bot.id, key: pending.allowKey } : undefined,
      ...(waitForAnswer && { onError: () => { sent.current = false; setSending(false); } }),
    });
  };

  const base = "rounded-full px-3.5 py-1.5 text-[13.5px] transition-colors";
  const choices = [
    !isRoutineRequest && (
      <button key="cancel" disabled={sending} onClick={onCancelTurn} className={cn(base, "text-ink-secondary hover:bg-control hover:text-ink")}>
        {t("approval.cancelTurn")}
      </button>
    ),
    <button
      key="deny"
      disabled={sending}
      onClick={() => decide("deny")}
      className={cn(base, "border border-danger/40 text-danger hover:bg-danger/10")}
    >
      {isRoutineRequest ? t("createBot.cancel") : t("approval.deny")}
    </button>,
    !isRoutineRequest && bot && pending.allowKey && (
      <button
        key="always"
        disabled={sending}
        onClick={() => decide("allow", true)}
        title={t("approval.alwaysAllowTitle", { name: bot.name, key: pending.allowKey })}
        className={cn(base, "border border-hairline/50 text-ink hover:bg-control")}
      >
        {t("approval.alwaysAllow")}
      </button>
    ),
    <button
      key="allow"
      disabled={sending}
      onClick={() => decide("allow")}
      className={cn(base, "bg-accent font-medium text-accent-ink hover:brightness-110")}
    >
      {isRoutineRequest ? t("approval.confirm") : t("approval.allowOnce")}
    </button>,
  ];
  return (
    // the Terminal skin lists them like a CLI prompt: allow first, numbered
    <div data-term-choices className="flex flex-wrap items-center justify-end gap-2 px-2 py-2">
      {terminal ? [...choices].reverse() : choices}
    </div>
  );
}
