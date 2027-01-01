// One source for "which model does this bot run": the sidebar row and every room bot list read it.
import { useI18n } from "@/lib/i18n";
import { modelChipText, modelFamilyAccent } from "@/lib/model-chip";
import { shownModelSelection, useStore, type AppState, type Bot } from "@/state/store";
import type { RoomModel } from "../../shared/room-model";
import { ProviderBrandMark } from "./ProviderIcons";

export function compactSidebarModelLabel(label: string): string {
  return label.replace(/\s+Contributor$/i, " Cont.");
}

type ModelBot = Pick<Bot, "modelSelection" | "pendingModelSelection">;

export function botEngine(bot: ModelBot, instances: AppState["instances"]) {
  const shown = bot.modelSelection && shownModelSelection(bot);
  return shown ? instances.find((instance) => instance.instanceId === shown.instanceId) : undefined;
}

export function botModel(bot: ModelBot, engine: ReturnType<typeof botEngine>, t: ReturnType<typeof useI18n>["t"]) {
  const shown = bot.modelSelection && shownModelSelection(bot);
  if (!shown) return null;
  const label = engine ? modelChipText({ instance: engine, model: shown.model, effort: shown.effort }, t) : null;
  return { label, text: label && compactSidebarModelLabel(label), driverKind: engine?.driverKind, accent: modelFamilyAccent(engine?.driverKind) };
}

export function useBotModel(bot: ModelBot | RoomModel) {
  const { t } = useI18n();
  const { state } = useStore(["instances"]);
  if ("kind" in bot) return { label: bot.label, text: bot.label, driverKind: bot.kind, accent: modelFamilyAccent(bot.kind) };
  return botModel(bot, botEngine(bot, state.instances), t);
}

export function BotModelLine({ bot, dot = false }: { bot: ModelBot | RoomModel; dot?: boolean }) {
  const model = useBotModel(bot);
  if (!model?.text) return null;
  return (
    <span data-bot-model-line className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-secondary">
      {dot || !model.driverKind
        ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: model.accent }} />
        : <ProviderBrandMark driverKind={model.driverKind} size={14} className="shrink-0" />}
      <span className="min-w-0 flex-1 truncate">{model.text}</span>
    </span>
  );
}
