// "Can make bots work" just went on: my bots there still on Ask skip steps that need approval while I'm away, so one tap turns them to Auto. Nothing changes mode without that tap.
import { useRef, useState } from "react";

import { useI18n } from "@/lib/i18n";
import { usePresence } from "@/lib/use-presence";
import { useStore } from "@/state/store";

import { ConfirmDialog } from "./ConfirmDialog";

/** `flipped` when a switch moves, `offer` once its On is saved; a switch turned back off meanwhile asks nothing. `state.bots` holds only this PC's bots, so a teammate's bot never switches. */
export function useSwitchToAutoConfirm() {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const [asking, setAsking] = useState<readonly string[] | null>(null);
  const confirm = usePresence(asking);
  const latest = useRef(new Map<string, boolean>());
  const flipped = (key: string, on: boolean) => void latest.current.set(key, on);
  const onAsk = (ids: readonly string[]) => state.bots.filter((bot) => ids.includes(bot.id) && !bot.autoApprove);
  const offer = (key: string, ids: readonly string[]) => {
    if (latest.current.get(key) && onAsk(ids).length > 0) setAsking(ids);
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
  return { flipped, offer, dialog };
}
