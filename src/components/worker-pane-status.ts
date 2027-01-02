import type { LocaleId, Translate } from "@/lib/i18n";
import type { WorkerShownState } from "@/lib/worker-runs";

export function workerPaneStatus(t: Translate, locale: LocaleId) {
  const working = { state: "working", label: t("workers.working") } as const;
  const waiting = { state: "waiting", label: t("workers.waiting") } as const;
  return {
    working,
    waiting,
    failed: { state: "failed", label: locale === "ko" ? "실패" : "Failed" },
    done: { state: "done", label: t("workers.done") },
    ended: { state: "ended", label: t("workers.ended") },
    helpers: working,
    blocked: waiting,
  } as const satisfies Record<WorkerShownState, { state: WorkerShownState; label: string }>;
}
