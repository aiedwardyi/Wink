import { useEffect, useLayoutEffect, useRef } from "react";
import { PanelRightClose, PanelRightOpen } from "lucide-react";

import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { shortcutLabel } from "@/lib/shortcuts";
import { togglePane, usePaneOpen } from "@/lib/show-pane";
import { closePane, togglePaneTool, useVerifyWatch } from "@/lib/verify-watch";
import { openWorkerCount } from "@/lib/worker-status";
import { COUNT_BADGE } from "./SidebarConversations";
import { activeWorker } from "@/lib/worker-state";
import { activeMemberWorkers, hasActiveGroupWorkers } from "./MemberWorkers";
import { listedFor, useShareWorkers, WORKER_STATUS, workerStripLabel, type WorkerSource } from "./WorkerRows";

export const paneWorkers = (workers?: WorkerSource) =>
  workers?.readRoster
    ? hasActiveGroupWorkers(workers) ? "listed" : workers.jobs ? "activity" : undefined
    : workers && (listedFor(workers).length > 0 || (workers.helpers?.length ?? 0) > 0)
      ? "listed" : workers?.jobs ? "activity" : workers?.onOpenTerminal ? "tab" : undefined;

export function ShowPaneButton({ threadId, map, workers, className, inPane = false }: { threadId: string; map?: "idle" | "live"; workers?: WorkerSource; className?: string; inPane?: boolean }) {
  const { t } = useI18n();
  const paneOpen = usePaneOpen(threadId);
  const watch = useVerifyWatch();
  const ref = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useShareWorkers(threadId, inPane ? undefined : workers);
  const listed = workers ? (workers.readRoster ? activeMemberWorkers(workers)?.runs ?? [] : listedFor(workers)) : [];
  const hasWorkers = listed.length > 0;
  const workerTab = hasWorkers || Boolean(workers?.onOpenTerminal || workers?.jobs);
  const total = openWorkerCount(listed, workers?.livePanes);
  const first = listed[0];
  const badge = first && total > 0 && listed.some(({ state }) => activeWorker(state));
  const checking = watch?.threadId === threadId;
  const open = checking || paneOpen;
  useLayoutEffect(() => {
    if (!open && restoreFocus.current) { restoreFocus.current = false; ref.current?.focus(); }
  }, [open]);
  useEffect(() => {
    if (inPane) return;
    // A tab key that shuts the pane from inside it hands the keyboard back here.
    const onKeyClose = () => {
      if (document.activeElement?.closest("[data-side-panel]")) restoreFocus.current = true;
    };
    window.addEventListener("orbit:pane-key-close", onKeyClose);
    return () => window.removeEventListener("orbit:pane-key-close", onKeyClose);
  }, [inPane]);
  useEffect(() => {
    if (!workerTab || inPane) return;
    const onToggle = () => {
      // Chat stays mounted under the terminal, so only the button that is not inert answers Alt+W.
      if (ref.current?.closest("[inert]")) return;
      togglePaneTool("workers", threadId, undefined);
    };
    window.addEventListener("orbit:toggle-worker-menu", onToggle);
    return () => window.removeEventListener("orbit:toggle-worker-menu", onToggle);
  }, [workerTab, inPane, threadId]);
  return (
    <button
      ref={ref}
      type="button"
      data-show-pane-button
      data-one-press="brief"
      aria-pressed={open}
      aria-label={hasWorkers || workers?.onOpenTerminal ? workerStripLabel(listed, t) : t("show.pane")}
      title={t("show.pane")}
      data-tip-key={workerTab && !inPane ? shortcutLabel("workers") : undefined}
      onClick={() => open ? closePane() : togglePane(threadId, map, paneWorkers(workers))}
      className={cn("relative shrink-0 rounded-md p-1.5 hover:text-ink md:hover:bg-raised text-ink-secondary", !inPane && "md:translate-x-3.5 md:-translate-y-[11px]", open && !inPane && "md:hidden", className)}
    >
      {open ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
      {badge && (
        <span aria-hidden data-worker-badge={total} data-worker-state={first.state} className={cn(COUNT_BADGE, WORKER_STATUS[first.state].dot, WORKER_STATUS[first.state].ink, "ring-panel")}>
          {total}
        </span>
      )}
    </button>
  );
}
