import { useLayoutEffect, useRef, useState } from "react";
import type { Action, AppState, Bot, Group } from "@/state/store";
import { botNotifyIconPath } from "../../shared/bot-avatar";
import { uploadPicture } from "./chip-upload";
import { composeMessage, pasteImageAttachment, type Attachment } from "./composer-attachments";
import { t as translate, useI18n } from "./i18n";
import { DEFAULT_MAUS_COLOR, mausColorHex } from "./mascot";
import { useSkin } from "./skins";

type Chats = Pick<AppState, "bots" | "groups" | "connected">;

const lastBotKey = "omb-point-last-bot";

function lastBot() {
  try { return localStorage.getItem(lastBotKey); }
  catch { return null; }
}

export function PointAsk({ bot, group, state, dispatch }: { bot?: Bot; group?: Group; state: Chats; dispatch: (action: Action) => void }) {
  const { t, locale } = useI18n();
  const skin = useSkin();
  const [remembered, remember] = useState(lastBot);
  const current = useRef(state);
  const device = window.pointDevice;
  const enabled = Boolean(device) || window.ogb?.platform === "win32";
  const target = group ? undefined : bot ?? state.bots.find(row => row.id === remembered && !row.hidden);
  const { id, threadId, name } = group ?? target ?? {};
  const { color = DEFAULT_MAUS_COLOR, mascotStyle, avatarUrl, avatarCrop } = target ?? {};
  const groupId = group?.id;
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
      const { session, botId, groupId, threadId, sendId, question, images, posted } = request;
      const reply = (receipt: PointReceipt) => (window.pointDevice ?? window.ogb)?.pointReply?.(session, receipt);
      const accepted = () => reply({ type: "accepted", sendId });
      const failed = () => reply({ type: "sendError", sendId });
      const chat = () => {
        const { connected, bots, groups } = current.current;
        const chats = groupId ? groups : bots;
        return connected && chats.find(row => row.id === (groupId ?? botId) && row.threadId === threadId);
      };
      const destination = chat();
      if (!images?.length || !destination) return failed();
      if (posted && destination.messages.some(row => row.role === "user" && row.sendId === posted.sendId)) return accepted();
      try {
        let text = posted?.text;
        if (text === undefined) {
          const attachments: Attachment[] = [];
          for (const image of images) {
            const attachment = await pasteImageAttachment(new File([new Uint8Array(image)], "screen.png", { type: "image/png" }), true, uploadPicture);
            if (!attachment || !chat()) return failed();
            attachments.push(attachment);
          }
          text = composeMessage(question, attachments);
        }
        // A new upload would change the path and make the same send look like a different message.
        reply({ type: "posting", sendId, text });
        const message = { threadId, sendId: posted?.sendId ?? sendId, text, onAccepted: accepted, onError: failed };
        if (groupId !== undefined) dispatch({ type: "sendGroup", groupId, ...message });
        else dispatch({ type: "send", botId, ...message, point: true, onRejected: stopped => stopped ? reply({ type: "stopped", sendId }) : failed() });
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
      ...(groupId ? { groupId } : { botId: id }), threadId, name: botName, accent: mausColorHex(color),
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
  }, [enabled, device, state.connected, id, groupId, threadId, name, color, mascotStyle, avatarUrl, avatarCrop, t, locale, skin]);

  return null;
}
