import { Redo2 } from "lucide-react";
import { useMemo } from "react";
import { useI18n } from "@/lib/i18n";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { switchHeld } from "../../../server/pending-model";
import { modelChanges } from "./view-changes";
import "./view.css";

export function useModelDividers(transcript: Message[], engine: InstanceInfo | undefined) {
  const { t } = useI18n();
  const changes = useMemo(() => modelChanges(transcript, engine, t), [transcript, engine, t]);
  return (id: string) => {
    const label = changes.get(id);
    return label && (
      <div data-model-change role="separator" aria-label={label} className="-my-1.5 flex items-center text-center text-[13px] leading-4 text-ink-secondary">
        <span className="h-px flex-1 bg-hairline" />
        <span className="min-w-0 bg-app px-3 font-medium [overflow-wrap:anywhere]">{label}</span>
        <span className="h-px flex-1 bg-hairline" />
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
