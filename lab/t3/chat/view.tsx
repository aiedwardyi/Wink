import { ArrowRight, ArrowRightLeft, Redo2 } from "lucide-react";
import { useMemo } from "react";
import { ProviderMark } from "@/components/ProviderIcons";
import { useI18n } from "@/lib/i18n";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { switchHeld } from "../../../server/pending-model";
import { modelChanges, type HandoffEndpoint } from "./view-changes";
import "./view.css";

// Adapted from T3 TimelineSystemDivider and HandoffRow. See ../T3-LICENSE.
function Endpoint({ driverKind, label }: HandoffEndpoint) {
  return (
    <span data-handoff-provider={driverKind} title={label} className="inline-flex min-w-0 items-center gap-1.5">
      <span aria-hidden="true" className="size-3.5 shrink-0">
        <ProviderMark driverKind={driverKind} size={14} className="fill-current" />
      </span>
      <span className="truncate font-medium">{label}</span>
    </span>
  );
}

export function useModelDividers(transcript: Message[], engine: InstanceInfo | undefined, catalog?: InstanceInfo[]) {
  const { t } = useI18n();
  const changes = useMemo(() => modelChanges(transcript, engine, t, catalog), [transcript, engine, t, catalog]);
  return (id: string) => {
    const change = changes.get(id);
    if (!change) return null;
    const handoff = typeof change === "string" ? null : change;
    const label = typeof change === "string" ? change : t("chat.contextHandoff");
    const ariaLabel = handoff ? t("chat.contextHandoffAria", { from: handoff.from.label, to: handoff.to.label }) : label;
    return (
      <div data-model-change role="separator" aria-label={ariaLabel}
        className="flex min-w-0 items-center gap-2 py-2 text-[0.6875rem] leading-4 text-ink-secondary">
        <span aria-hidden="true" className="h-px flex-1 bg-hairline/70" />
        <span className="flex min-w-0 flex-wrap items-center justify-center gap-1.5 rounded-full px-2 py-1">
          <span className="inline-flex min-w-0 items-baseline gap-1.5 align-baseline font-medium [overflow-wrap:anywhere]">
            {handoff && <ArrowRightLeft aria-hidden="true" className="size-3 shrink-0 self-center" />}
            {label}
          </span>
          {handoff && (
            <span className="inline-flex min-w-0 flex-wrap items-center justify-center gap-1.5">
              <Endpoint {...handoff.from} />
              <ArrowRight aria-hidden="true" className="size-3 shrink-0 opacity-70" />
              <Endpoint {...handoff.to} />
            </span>
          )}
        </span>
        <span aria-hidden="true" className="h-px flex-1 bg-hairline/70" />
      </div>
    );
  };
}

export function showSteer(bot: Bot | undefined) {
  return bot?.busy && !switchHeld({ modelSelection: bot.modelSelection, pendingModelSelection: bot.pendingModelSelection ?? undefined });
}

export function SteerMarker() {
  return (
    <div className="mb-1 flex items-center gap-1 bg-app px-1 text-[12px] text-ink-secondary" title="Steered the active turn">
      <Redo2 size={13} aria-hidden="true" />
      Steer
    </div>
  );
}
