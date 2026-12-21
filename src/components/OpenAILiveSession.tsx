import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { visibleMessages, type Bot } from "@/state/store";
import { startCall, endCall } from "@/lib/call";
import { useI18n } from "@/lib/i18n";
import { onQueueCancelled, onVoiceAnswer, reportDelivery, type ActiveCall } from "@/lib/live-call/active";
import { OpenAICall } from "@/lib/live-call/openai";
import { useCallVolume } from "@/lib/live-call/volume";
import { post, publish, useCallEnd } from "./LiveCallBar";

export function OpenAILiveSession({ active, bot }: { active: ActiveCall; bot: Bot }) {
  const { locale } = useI18n();
  const [call] = useState(() => new OpenAICall({
    botId: active.botId, threadId: active.bot.threadId, sound: active.sound, post, korean: locale === "ko",
    delivery: (sendId, notice) => reportDelivery(active.botId, active.bot.threadId, sendId, notice),
  }));
  const snap = useSyncExternalStore(call.subscribe, call.state, call.state);
  const onEnd = useCallEnd(active, call, snap);
  const mounted = useRef(false);
  const volume = useCallVolume();
  const messages = visibleMessages(bot);

  useEffect(() => { active.sound.voice.volume = volume; }, [active, volume]);

  useLayoutEffect(() => {
    mounted.current = true;
    startCall(active.botId);
    publish(active.botId, { call, level: call.level, trial: true });
    const off = onQueueCancelled((ids) => call.cancelled(ids));
    const leave = () => call.end(false);
    window.addEventListener("pagehide", leave);
    void call.start();
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", leave);
      publish(active.botId, undefined);
      off();
      // React may immediately remount a call in development.
      queueMicrotask(() => {
        if (mounted.current) return;
        leave();
        endCall(active.botId);
        onEnd();
      });
    };
  }, [active, call, onEnd]);

  useLayoutEffect(() => {
    const busy = Boolean(bot.busy);
    void call.observe(messages, busy);
    return onVoiceAnswer(answer => { void call.observe(messages, busy, answer); });
  }, [bot.busy, call, messages]);

  return null;
}
