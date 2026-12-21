import { Suspense, useCallback, useEffect, useState } from "react";

import { useStore, type Bot } from "@/state/store";
import { useChatPreview } from "@/lib/chat-preview";
import { useI18n } from "@/lib/i18n";
import { callsSupported, placeCall, showCallChat, useActiveCall, useCallNote, type ActiveCall } from "@/lib/live-call/active";
import { callAudio } from "@/lib/live-call/warm-audio";
import { lazyView } from "@/lib/stale-build";
import { usePresence } from "@/lib/use-presence";
import { CallButton } from "./CallView";
import { ConfirmDialog } from "./ConfirmDialog";
import { useDesktopCapabilities } from "./DesktopCapabilities";

const LiveCallBar = lazyView(() => import("./LiveCallBar").then((m) => ({ default: m.LiveCallBar })));
const LiveCallBox = lazyView(() => import("./LiveCallBox").then((m) => ({ default: m.LiveCallBox })));
export const warmCallViews = () => Promise.all([LiveCallBar.preload(), LiveCallBox.preload()]);

/** A room calls the caller's own lead bot, else the first visible one. */
export const roomCallBot = (bots: readonly Bot[]): Bot | undefined => bots.find((bot) => bot.chiefOfStaff && !bot.hidden) ?? bots.find((bot) => !bot.hidden);

/** The one way a screen mounts a call: a room call is the bot's own call with the room attached. */
export function useCallControls(bot: Bot | undefined, hidden: boolean, room?: ActiveCall["room"]) {
  const { state } = useStore();
  const { t, locale } = useI18n();
  const voiceCalls = state.config?.features?.voiceCalls === true;
  const preview = useChatPreview();
  const { capabilities, ready } = useDesktopCapabilities();
  const active = useActiveCall();
  const note = useCallNote(room ? undefined : bot);
  const on = Boolean(bot && active?.botId === bot.id && (!room || (active.room?.id === room.id && active.room.kind === room.kind)));
  useEffect(() => (on && !hidden && !preview ? showCallChat() : undefined), [hidden, on, preview]);
  const roomId = room?.id;
  const roomKind = room?.kind;
  const roomName = room?.name ?? "";
  // Rooms keep the Gemini voice: only a 1:1 call can be answered by the bot itself.
  const answer = roomId ? undefined : state.config?.liveCall?.answer;
  const trial = voiceCalls && !room && answer !== "bot" && state.config?.liveCall?.openaiTrial === true;
  const [confirmTrial, setConfirmTrial] = useState<Pick<Bot, "id" | "threadId">>();
  useEffect(() => {
    if (hidden || !trial || bot?.id !== confirmTrial?.id || bot?.threadId !== confirmTrial?.threadId) setConfirmTrial(undefined);
  }, [hidden, trial, bot?.id, bot?.threadId, confirmTrial]);
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    if (!active || on || hidden) setSwitching(false);
  }, [active, hidden, on]);
  const currentBot = active ? (state.bots.find((candidate) => candidate.id === active.botId) ?? active.bot) : null;
  const switchConfirm = usePresence(
    switching && active && !on && bot
      ? { current: active.room?.name || currentBot?.name || "", next: roomName || bot.name }
      : null,
  );
  // A phone's context is born in the tap, the only place it may play from; a desktop hover may have made one already.
  const place = useCallback(() => {
    if (!bot) return;
    if (trial) return setConfirmTrial({ id: bot.id, threadId: bot.threadId });
    placeCall(bot, callAudio(), undefined, roomId && roomKind ? { id: roomId, kind: roomKind, name: roomName } : undefined, answer);
  }, [answer, bot, roomId, roomKind, roomName, trial]);
  const start = useCallback(() => {
    if (!bot) return;
    if (active && !on) {
      setSwitching(true);
      return;
    }
    place();
  }, [active, bot, on, place]);
  if (!bot || !voiceCalls) return { on: false, bar: null, composer: {} };
  const available = ready && capabilities.dictation.available && Boolean(window.ogb?.speechStart);
  const failure = note?.inChat && note.botId === bot.id && !hidden && !preview ? note : undefined;
  const statusBar = (on || failure) && <Suspense fallback={null}><LiveCallBar bot={bot} failure={failure} /></Suspense>;
  const switchDialog = trial && confirmTrial?.id === bot.id && confirmTrial.threadId === bot.threadId ? (
    <ConfirmDialog
      title={locale === "ko" ? "OpenAI 음성 통화를 시작할까요?" : "Start an OpenAI voice call?"}
      body={locale === "ko" ? "음성이 OpenAI로 전송되며 API 요금이 부과됩니다." : "Audio goes to OpenAI and uses API credit."}
      confirmLabel={locale === "ko" ? "통화 시작" : "Start call"}
      cancelLabel={locale === "ko" ? "취소" : "Cancel"}
      danger={false}
      onCancel={() => setConfirmTrial(undefined)}
      onConfirm={() => {
        setConfirmTrial(undefined);
        placeCall(bot, callAudio(), undefined, undefined, answer, true);
      }}
    />
  ) : switchConfirm.value && (
    <ConfirmDialog
      closing={switchConfirm.closing}
      title={t("composer.callSwitchTitle", { current: switchConfirm.value.current })}
      body={t("composer.callSwitchBody", { current: switchConfirm.value.current, next: switchConfirm.value.next })}
      confirmLabel={t("composer.callSwitchConfirm")}
      onCancel={() => setSwitching(false)}
      onConfirm={() => {
        setSwitching(false);
        place();
      }}
    />
  );
  return {
    on,
    bar: switchDialog ? <>{statusBar}{switchDialog}</> : statusBar,
    composer: {
      callBot: bot,
      call: on ? (box: { closing: boolean }) => <Suspense fallback={null}><LiveCallBox bot={bot} {...box} /></Suspense> : undefined,
      onCall: !on && callsSupported() ? start : undefined,
      callButton: !on && !trial && available && !state.config?.gemini?.configured ? <CallButton bot={bot} helpAbove /> : undefined,
    },
  };
}
