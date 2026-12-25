import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, useStore, visibleMessages, type Bot, type Message } from "@/state/store";
import { startCall, endCall } from "@/lib/call";
import { useI18n } from "@/lib/i18n";
import { walkVisible } from "@/lib/open-question";
import { fallBack, onQueueCancelled, onVoiceAnswer, onVoiceOutcome, reportDelivery, type ActiveCall } from "@/lib/live-call/active";
import { OpenAICall } from "@/lib/live-call/openai";
import { useCallVolume } from "@/lib/live-call/volume";
import { fetchResponse } from "@/lib/api-request";
import { post, publish, useCallEnd } from "./LiveCallBar";

export function OpenAILiveSession({ active, bot }: { active: ActiveCall; bot: Bot }) {
  const { locale } = useI18n();
  const { state } = useStore();
  const gemini = useRef(false);
  gemini.current = state.config?.gemini?.configured === true;
  const moved = useRef(false);
  const shown = useRef(bot);
  shown.current = bot;
  const [call] = useState(() => new OpenAICall({
    botId: active.botId, threadId: active.bot.threadId, sound: active.sound, post, korean: locale === "ko",
    fallBack: (muted, why) => (moved.current = gemini.current && fallBack(active, muted, why)),
    hangUp: (callId, closed) => {
      const tell = () => fetchResponse(`/api/bots/${active.botId}/call/openai/end`, {
        method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ callId, closed }),
      });
      // Without a network it is said again once, when that is back.
      void tell().catch(() => globalThis.addEventListener?.("online", () => void tell().catch(() => {}), { once: true }));
    },
    record: (callId, stats) => void post(`/api/bots/${active.botId}/call/end`, {
      threadId: active.bot.threadId, callId, recordOnly: true, stats: { device: matchMedia("(pointer: coarse)").matches ? "phone" : "desktop", ...stats },
    }).catch(() => {}),
    // The page holds every version of the chat. Only the one on the screen is read out, with the rows that follow it and are only late.
    rows: () => api(`/api/threads/${active.bot.threadId}/messages?limit=200`).then(({ messages }: { messages?: Message[] }) => {
      const leaf = shown.current.activeLeafId;
      if (!messages || !leaf) return messages;
      const paths = messages.map(row => walkVisible(messages, row.id, true));
      return paths.findLast(path => path.some(row => row.id === leaf)) ?? [];
    }),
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
    const settled = onVoiceOutcome((outcome) => call.outcome(outcome));
    const leave = () => call.end(false);
    window.addEventListener("pagehide", leave);
    void call.start();
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", leave);
      publish(active.botId, undefined);
      off();
      settled();
      // React may immediately remount a call in development.
      queueMicrotask(() => {
        if (mounted.current) return;
        leave();
        if (moved.current) return;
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
