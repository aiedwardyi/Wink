// The same-bot call's host: loaded only when a call is answered by "Same bot", so a Gemini voice call never runs this code.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { api, useStore, visibleMessages, type Bot, type Message } from "@/state/store";
import { endCall, startCall, watchTurns } from "@/lib/call";
import { botDraftId } from "@/lib/drafts";
import type { ActiveCall } from "@/lib/live-call/active";
import { CallAudio } from "@/lib/live-call/audio";
import { GeminiLive } from "@/lib/live-call/gemini";
import { SameBotCall } from "@/lib/live-call/same-bot";
import { SileroGate } from "@/lib/live-call/speech-gate";
import { useCallVolume } from "@/lib/live-call/volume";
import { sendInput } from "@/lib/usage-stats";
import { callPost, publish, useAnswerSwitch, useCallEnd, useCallEntry } from "./LiveCallBar";

export function SameBotSession({ active, bot }: { active: ActiveCall; bot: Bot }) {
  const { state, dispatch } = useStore(["config"]);
  const entry = useCallEntry(bot.id);
  const target = useRef(bot);
  target.current = bot;
  /** The task each of this call's sends went to. */
  const sentOn = useRef(new Map<string, string>());
  const [live] = useState(() => {
    const audio = active.handoff?.audio ?? new CallAudio(active.sound);
    const call = new SameBotCall({
      entry,
      botId: bot.id,
      engine: () => new GeminiLive(),
      audio,
      gate: new SileroGate(),
      post: callPost(active),
      prefs: bot.call,
      send: (text, sendId, unsent) => {
        const { id: botId, threadId } = target.current;
        sentOn.current.set(sendId, threadId);
        sendInput("call");
        dispatch({ type: "send", botId, text, threadId, sendId, keep: { draftId: botDraftId(botId, threadId), text, onEnded: () => unsent(true) }, onError: unsent, onRejected: unsent });
      },
    });
    if (active.handoff?.muted) call.mute(true);
    return { call, audio, level: (mic: boolean) => audio.level(mic) };
  });
  const { call } = live;
  const snap = useSyncExternalStore(call.subscribe, call.state, call.state);
  const moved = useAnswerSwitch(active, call, live.audio, snap);
  const onEnd = useCallEnd(active, call, snap);
  const mounted = useRef(false);
  const { configured } = entry.current;
  const messages = visibleMessages(bot);

  useEffect(() => {
    publish(bot.id, live);
    return () => publish(bot.id, undefined);
  }, [bot.id, live]);

  const kicked = useRef(false);
  useEffect(() => {
    if (!state.config || kicked.current) return;
    kicked.current = true;
    void call.start();
  }, [call, state.config]);

  // A Gemini key saved from the chat's key card starts the call it was asked for.
  const keyed = useRef(configured);
  useEffect(() => {
    const added = configured && !keyed.current;
    keyed.current = configured;
    if (added && snap.status === "needsKey") void call.start();
  }, [call, configured, snap.status]);

  useEffect(() => {
    mounted.current = true;
    startCall(bot.id);
    const onVisible = () => call.hidden(document.hidden);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", onVisible);
      // StrictMode remounts at once; only a real unmount hangs up.
      queueMicrotask(() => {
        if (mounted.current) return;
        call.end();
        if (moved.current) return;
        endCall(bot.id);
        onEnd();
      });
    };
  }, [bot.id, call, moved, onEnd]);

  useEffect(() => {
    call.observe({ busy: Boolean(bot.busy), messages });
  }, [bot.busy, call, messages]);

  // A reply can settle while the chat still says busy or after a task switch.
  useEffect(() => watchTurns((threadId) => {
    if (![...sentOn.current.values()].includes(threadId)) return;
    void api(`/api/threads/${threadId}/messages?limit=200`).then((page: { messages?: Message[] }) => Array.isArray(page?.messages) && call.settle(page.messages), () => {});
  }), [call]);

  const picks = bot.call;
  const volume = useCallVolume();
  useEffect(() => call.retune(picks ?? {}, volume), [call, picks?.voice, picks?.speed, picks?.style, picks?.language, volume]);

  return null;
}
