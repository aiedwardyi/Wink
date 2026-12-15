import { Redo2 } from "lucide-react";
import { useMemo } from "react";
import { useI18n } from "@/lib/i18n";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { switchHeld } from "../../../server/pending-model";
import { modelChanges } from "./view-changes";
import "./view.css";

// Label-only layout from T3 TimelineSystemDivider. See ../T3-LICENSE.
export function useModelDividers(transcript: Message[], engine: InstanceInfo | undefined, catalog?: InstanceInfo[]) {
  const { t } = useI18n();
  const changes = useMemo(() => modelChanges(transcript, engine, t, catalog), [transcript, engine, t, catalog]);
  return (id: string) => {
    const label = changes.get(id);
    return label && (
      <div data-model-change role="separator" aria-label={label}
        className="flex min-w-0 items-center gap-2 py-2 text-[0.6875rem] leading-4 text-ink-secondary">
        <span aria-hidden="true" className="h-px flex-1 bg-hairline/70" />
        <span className="flex min-w-0 flex-wrap items-center justify-center gap-1.5 rounded-full px-2 py-1">
          <span className="inline-flex min-w-0 items-baseline gap-1.5 align-baseline font-medium [overflow-wrap:anywhere]">{label}</span>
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
