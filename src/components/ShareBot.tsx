// "Share with everyone" for one of my bots in a group: On asks once, then the Auto question for that bot; Off is one tap.
import { useState } from "react";

import { useI18n, type MessageKey } from "@/lib/i18n";
import { usePresence } from "@/lib/use-presence";

import { ConfirmDialog } from "./ConfirmDialog";
import { useSwitchToAutoConfirm } from "./SwitchToAutoConfirm";

/** a message key, or a failure already worded with the bots it names */
export type RoomProblemMessage = MessageKey | { said: string };
export type ShareSwitch = { on: boolean; onToggle: () => void };

/** `localBot` is this PC's id for the group's bot, when it lives here. */
export function useShareBot({ group, send, localBot, onProblem }: { group: string; send: (botId: string, on: boolean) => Promise<unknown>; localBot: (botId: string) => string | undefined; onProblem: (problem: RoomProblemMessage | null) => void }) {
  const { t } = useI18n();
  const [asking, setAsking] = useState<{ id: string; name: string } | null>(null);
  const question = usePresence(asking);
  const [switched, setSwitched] = useState<string | undefined>();
  const autoAsk = useSwitchToAutoConfirm(switched ? [switched] : [], (said) => onProblem({ said }));

  const save = async (id: string, on: boolean) => {
    setSwitched(localBot(id));
    const offer = autoAsk.flipped(id);
    onProblem(null);
    try {
      await send(id, on);
    } catch {
      return onProblem("errors.request");
    }
    if (on) offer();
  };

  const shareSwitch = (bot: { id: string; name: string }, on: boolean): ShareSwitch => ({
    on, onToggle: () => (on ? void save(bot.id, false) : setAsking({ id: bot.id, name: bot.name })),
  });

  const dialog = (
    <>
      {question.mounted && question.value && (
        <ConfirmDialog
          closing={question.closing}
          title={t("teamRoom.shareTitle", { name: question.value.name, group })}
          body={t("teamRoom.shareBody", { name: question.value.name })}
          confirmLabel={t("teamRoom.share")}
          cancelLabel={t("teamRoom.notNow")}
          danger={false}
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void save(question.value!.id, true);
          }}
        />
      )}
      {autoAsk.dialog}
    </>
  );
  return { shareSwitch, dialog, close: () => setAsking(null) };
}
