// "Can make bots work" just went on: my bots there still on Ask skip steps that need approval while I'm away, so one tap turns them to Auto. Nothing changes mode without that tap.
import { useState } from "react";

import { useI18n } from "@/lib/i18n";
import { usePresence } from "@/lib/use-presence";
import { useStore } from "@/state/store";

import { ConfirmDialog } from "./ConfirmDialog";

/** `offer` takes the group's bot ids; `state.bots` holds only this PC's bots, so a teammate's bot never switches. */
export function useSwitchToAutoConfirm() {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const [asking, setAsking] = useState<readonly string[] | null>(null);
  const confirm = usePresence(asking);
  const onAsk = (ids: readonly string[]) => state.bots.filter((bot) => ids.includes(bot.id) && !bot.autoApprove);
  const offer = (ids: readonly string[]) => {
    if (onAsk(ids).length > 0) setAsking(ids);
  };
  const dialog = confirm.mounted && confirm.value && (
    <ConfirmDialog
      closing={confirm.closing}
      title={t("teamRoom.askBotsTitle")}
      confirmLabel={t("teamRoom.switchToAuto")}
      cancelLabel={t("teamRoom.notNow")}
      danger={false}
      onCancel={() => setAsking(null)}
      onConfirm={() => {
        // the tap is the local-Auto warning's yes too, as in the bot's own Auto/Ask setting
        for (const bot of onAsk(confirm.value!)) dispatch({ type: "updateBot", botId: bot.id, patch: { autoApprove: true, ...(bot.computer === "local" && { acknowledgeLocalAuto: true }) } });
        setAsking(null);
      }}
    />
  );
  return { offer, dialog };
}
