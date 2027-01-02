// A bot was just shared with everyone: one still on Ask skips steps that need approval while I'm away, so one tap turns them to Auto. Nothing changes mode without that tap.
import { Info } from "lucide-react";
import { useRef, useState } from "react";

import { localeTag, useI18n } from "@/lib/i18n";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { usePresence } from "@/lib/use-presence";
import { useStore, type Bot } from "@/state/store";

import { ConfirmDialog } from "./ConfirmDialog";

/** `flipped` when a switch moves returns that request's offer, called once its On is saved; only the latest request per switch can open it. `sharedBot` gives this PC's id for a switch still on, and `state.bots` holds only this PC's bots, so a teammate's bot never switches. `onFailed` gets the message naming the bots a failed save left on Ask, for the panel's own error line: on a phone Group details covers the banner. */
export function useSwitchToAutoConfirm(sharedBot: (key: string) => string | undefined, onFailed: (message: string) => void) {
  const { t, locale } = useI18n();
  const { state, dispatch } = useStore();
  const phone = useIsPhone();
  const [info, setInfo] = useState(false);
  const [asking, setAsking] = useState<readonly string[] | null>(null);
  const confirm = usePresence(asking);
  // saves resolve after the render that started them, so sharing and modes are read when they land
  const now = useRef({ bots: state.bots, sharedBot });
  now.current = { bots: state.bots, sharedBot };
  const onAsk = (keys: readonly string[] | null) => {
    const ids = keys?.map(now.current.sharedBot);
    return now.current.bots.filter((bot) => ids?.includes(bot.id) && !bot.autoApprove);
  };
  const latest = useRef(new Map<string, number>());
  const flipped = (key: string) => {
    const request = (latest.current.get(key) ?? 0) + 1;
    latest.current.set(key, request);
    return () => {
      if (latest.current.get(key) !== request || onAsk([key]).length === 0) return;
      setInfo(false);
      setAsking((open) => [...(open ?? []), key]);
    };
  };
  const names = (list: string[]) => new Intl.ListFormat(localeTag(locale), { type: "conjunction" }).format(list);
  const title = t("teamRoom.askBotsTitle");
  const cut = title.lastIndexOf(" ") + 1;
  let infoText = t("teamRoom.askBotsInfo");
  if (confirm.mounted && onAsk(confirm.value).some((bot) => bot.computer === "local")) {
    infoText += ` ${t("teamRoom.askBotsLocalInfo")}`;
  }
  const dialog = confirm.mounted && (
    <ConfirmDialog
      closing={confirm.closing}
      title={
        <>
          {title.slice(0, cut)}
          <span className="whitespace-nowrap">
            {title.slice(cut)}
            <button
              type="button"
              aria-label={t("teamRoom.askBotsInfoLabel")}
              aria-expanded={phone ? info : undefined}
              title={phone ? undefined : infoText}
              onClick={() => { if (phone) setInfo((open) => !open); }}
              className="relative ml-1.5 rounded p-0.5 align-middle text-ink-secondary hover:text-ink pointer-coarse:after:absolute pointer-coarse:after:-inset-3"
            >
              <Info size={13} />
            </button>
          </span>
        </>
      }
      confirmLabel={t("teamRoom.switchToAuto")}
      cancelLabel={t("teamRoom.notNow")}
      danger={false}
      onCancel={() => setAsking(null)}
      onConfirm={() => {
        // the tap is the local-Auto warning's yes too, as in the bot's own Auto/Ask setting
        const failed: Bot[] = [];
        for (const bot of onAsk(asking)) {
          const onError = () => {
            failed.push(bot);
            const called = failed.map(({ id, name }) => now.current.bots.find((each) => each.id === id)?.name ?? name);
            const message = t("teamRoom.autoFailedNamed", { name: names(called) });
            dispatch({ type: "error", message });
            onFailed(message);
          };
          dispatch({ type: "updateBot", botId: bot.id, patch: { autoApprove: true, ...(bot.computer === "local" && { acknowledgeLocalAuto: true }) }, onError });
        }
        setAsking(null);
      }}
    >
      {phone && info && <p data-ask-bots-info className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{infoText}</p>}
    </ConfirmDialog>
  );
  return { flipped, dialog };
}
