import { createElement, useLayoutEffect, useRef, useState } from "react";
import { useStreamSelect, visibleMessages, type Action, type AppState, type Bot } from "@/state/store";
import { botNotifyIconPath } from "../../shared/bot-avatar";
import { isOpenRequest } from "../../shared/open-question";
import { typedText } from "../../shared/room-routing";
import { busyRetryLabel } from "./activity-runs";
import { detectChatOptions } from "./chat-options";
import { composeMessage, pasteAttachment, pasteImageAttachment, type Attachment } from "./composer-attachments";
import { showToolCallsEnabled } from "./feature-flags";
import { t as translate, useI18n } from "./i18n";
import { liveActivityLabel } from "./live-activity";
import { mausColorHex } from "./mascot";
import { needsYou } from "./open-question";
import { showPointThread } from "./point-stream";
import { turnPresenceWaiting } from "./send-accept";
import { isShownMessage } from "./shown-message";
import { useSkin } from "./skins";
import { useThreadTurn } from "./thread-stream";
import { liveReply, sameLiveReply, turnPhase, turnStageLabel } from "./turn-stage";

/** The window's own words travel as a paste: shown as plain lines, never read as what the user typed. */
function spotWords({ title, text }: { title: string; text: string }) {
  const window = translate("pointAsk.window", { title });
  return pasteAttachment(text ? window + "\n" + translate("pointAsk.spot", { text }) : window);
}

type Conversation = { session: string; botId: string; threadId: string; questions: PointRow[] };
type Chats = Pick<AppState, "bots" | "connected" | "config" | "acceptedSends">;

const lastBotKey = "omb-point-last-bot";

function lastBot() {
  try { return localStorage.getItem(lastBotKey); }
  catch { return null; }
}

function PointReplies({ chat, bot, state }: { chat: Conversation; bot: Bot; state: Chats }) {
  const { session, threadId, questions } = chat;
  const messages = visibleMessages(bot);
  const accepted = state.acceptedSends[threadId];
  const showTools = showToolCallsEnabled(state.config);
  const lastMessage = messages.at(-1);
  const turn = useThreadTurn(threadId, lastMessage?.id);
  const reply = useStreamSelect(stream => liveReply(stream, threadId, lastMessage?.id), sameLiveReply);
  useLayoutEffect(() => showPointThread(threadId), [threadId]);

  useLayoutEffect(() => {
    const start = messages.findIndex(row => row.sendId === questions[0].id);
    const rows: PointRow[] = [];
    const pending = new Map(questions.map(question => [question.id, question]));
    if (start >= 0) {
      for (const row of messages.slice(start)) {
        const question = row.sendId && pending.get(row.sendId);
        if (question) {
          rows.push(question);
          pending.delete(question.id);
        } else if (row.kind === "text" && !row.placeholder && row.text && isShownMessage(row)) {
          const typed = row.role === "user" && !row.from && typedText(row.text).trim();
          if (row.role === "bot") rows.push({ id: row.id, text: row.text });
          else if (typed) rows.push({ id: row.id, question: true, text: typed });
        }
      }
    }
    const live = start >= 0 && reply;
    if (live) rows.push({ ...live, id: "reply", streaming: true });
    rows.push(...pending.values());

    const waiting = pending.size > 0 || (!turn.ended && turnPresenceWaiting({
      busy: bot.busy, turnActive: turn.signal !== undefined, activity: bot.activity, lastMessage, accepted,
    }));
    const phase = turnPhase({ ...turn, lastMessage, messages });
    const open = needsYou({ messages });
    const needs = messages.some(row => isOpenRequest(row) && row.card?.tool) ? "approval"
      : open.request || open.question || (!waiting && lastMessage?.role === "bot" && lastMessage.kind === "text" && detectChatOptions(lastMessage.text ?? ""))
        ? "choice" : undefined;
    const working = !needs && waiting && !live
      ? turnStageLabel(phase, liveActivityLabel(lastMessage, showTools, bot.activity === "no-signal"), busyRetryLabel(lastMessage))
      : undefined;
    (window.pointDevice ?? window.ogb)?.pointReply?.(session, { type: "chat", rows, working, needs });
  }, [session, questions, messages, accepted, turn, reply, bot.busy, bot.activity, showTools, lastMessage]);
  return null;
}

export function PointAsk({ bot, state, dispatch }: { bot?: Bot; state: Chats; dispatch: (action: Action) => void }) {
  const { t, locale } = useI18n();
  const skin = useSkin();
  const [remembered, remember] = useState(lastBot);
  const current = useRef(state);
  const session = useRef<string>(undefined);
  const [chat, setChat] = useState<Conversation>();
  const device = window.pointDevice;
  const enabled = Boolean(device) || window.ogb?.platform === "win32";
  const target = bot ?? state.bots.find(row => row.id === remembered && !row.hidden);
  const { id, threadId, name, color, mascotStyle, avatarUrl, avatarCrop } = target ?? {};
  useLayoutEffect(() => { current.current = state; });
  useLayoutEffect(() => {
    if (!enabled || !bot?.id || bot.id === remembered) return;
    remember(bot.id);
    try { localStorage.setItem(lastBotKey, bot.id); }
    catch { /* The session still remembers the chat. */ }
  }, [enabled, bot?.id, remembered]);

  useLayoutEffect(() => {
    if (!enabled) return;
    return (window.pointDevice ?? window.ogb)?.onPointAsk?.(async request => {
      if (request.type === "failed") return dispatch({ type: "error", message: translate("pointAsk.captureError") });
      if (request.type === "close") {
        if (session.current === request.session) {
          session.current = undefined;
          setChat(undefined);
        }
        return;
      }
      const { botId, threadId, session: key } = request;
      if (request.type === "open") {
        dispatch({ type: "select", id: botId, reveal: true });
        return;
      }
      if (!request.detached) session.current = key;
      const { sendId, images, question: text, spot } = request;
      const failed = () => session.current === key
        ? (window.pointDevice ?? window.ogb)?.pointReply?.(key, { type: "sendError", sendId })
        : dispatch({ type: "error", message: translate("pointAsk.sendError") });
      const available = () => current.current.connected && current.current.bots.some(row => row.id === botId && row.threadId === threadId);
      if (!available() || (spot && !images?.length)) return failed();
      try {
        const attachments: Attachment[] = [];
        if (spot) attachments.push(spotWords(spot));
        for (const image of images ?? []) {
          const attachment = await pasteImageAttachment(new File([new Uint8Array(image)], "screen.png", { type: "image/png" }));
          if (!attachment || !available()) return failed();
          attachments.push(attachment);
        }
        dispatch({
          type: "send", botId, threadId, sendId, text: composeMessage(text, attachments),
          onError: failed, onRejected: failed,
          onAccepted() {
            if (session.current !== key) return;
            const question = { id: sendId, question: true, text };
            setChat(prev => ({ session: key, botId, threadId, questions: [...(prev?.questions ?? []), question] }));
            (window.pointDevice ?? window.ogb)?.pointReply?.(key, { type: "accepted", sendId });
          },
        });
      } catch {
        failed();
      }
    });
  }, [enabled, dispatch]);

  useLayoutEffect(() => {
    if (!enabled) return;
    if (!id || !threadId || !name || !color || (device && !state.connected)) return (device ?? window.ogb)?.pointTarget?.(null);
    const botName = name.replace(/[\r\n]/g, " ").slice(0, 128);
    const profile = { name: botName, color, mascotStyle, avatarUrl, avatarCrop };
    const face = botNotifyIconPath(profile);
    const labels = {
      botId: id, threadId, name: botName, accent: mausColorHex(color),
      title: t("pointAsk.title", { name: botName }), placeholder: t("composer.placeholder", { name: botName }),
    };
    if (device) {
      const target = { ...labels, color, mascotStyle };
      device.pointTarget(target);
      if (!face.startsWith("/api/attachments/")) return;
      const image = new Image();
      image.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 96;
        canvas.getContext("2d")?.drawImage(image, 0, 0, 96, 96);
        device.pointTarget({ ...target, photo: canvas.toDataURL() });
      };
      image.src = face;
      return () => { image.onload = null; };
    }
    const publish = () => window.ogb?.pointTarget?.({
      ...labels, profile, face, untitled: t("pointAsk.untitled"), locale, skin,
      geometry: document.documentElement.getAttribute("data-shape") ?? "soft", font: getComputedStyle(document.body).fontFamily,
    });
    publish();
    const geometry = new MutationObserver(publish);
    geometry.observe(document.documentElement, { attributeFilter: ["data-shape"] });
    return () => geometry.disconnect();
  }, [enabled, device, state.connected, id, threadId, name, color, mascotStyle, avatarUrl, avatarCrop, t, locale, skin]);

  const owner = chat && state.bots.find(row => row.id === chat.botId && row.threadId === chat.threadId);
  return chat && owner ? createElement(PointReplies, { chat, bot: owner, state }) : null;
}
