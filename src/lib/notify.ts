// Desktop notifications, driven by the harness's {kind:"notify"} frames.
// The server decides *whether* something is worth an interruption (it owns
// the per-bot toggle); this only decides how to show it here.
import { activeLocale, t, translate } from "./i18n";
import type { Notification } from "../../server/notify.ts";
import { botNotifyIconPath, type BotAvatarProfileInput } from "../../shared/bot-avatar.ts";
import { allNotificationsOn, roomAlertsOn } from "./room-alerts";

export type NotifyFrame = Notification & { openTerminal?: boolean; terminalSessionId?: string };

function notificationBody(frame: NotifyFrame) {
  if (frame.safetyRefusal) return t("chatNotice.safetyLine", { engine: frame.safetyRefusal });
  if (activeLocale() === "ko" && frame.bodyKo) return frame.bodyKo;
  return frame.kind === "routine-failed" ? t("errors.unfinished", { bot: frame.botName }) : frame.body;
}

export type NotificationTarget = Pick<NotifyFrame, "botId" | "threadId"> & {
  openTerminal?: boolean;
  terminalSessionId?: string;
};

const standalone = () => window.matchMedia?.("(display-mode: standalone)").matches || ("standalone" in navigator && navigator.standalone === true);

// iPadOS calls itself a Mac.
export function phoneTab() {
  if (!globalThis.window?.isSecureContext || window.ogb || standalone()) return;
  const ua = navigator.userAgent ?? "";
  if (/iPhone|iPad|iPod/.test(ua) || (ua.includes("Macintosh") && navigator.maxTouchPoints > 1)) return "ios";
  if (/Android.*Mobile/i.test(ua)) return "android";
}

function installBrowser() {
  const tab = phoneTab();
  if (!tab || /KAKAOTALK|Instagram|GSA\/|FBAN|FBAV|; wv\b/i.test(navigator.userAgent)) return;
  if (tab === "android" || /CriOS\/|Version\/.*Safari\//.test(navigator.userAgent)) return tab;
}

declare global {
  interface WindowEventMap {
    beforeinstallprompt: Event & { prompt(): Promise<void> };
  }
}

const INSTALL_KEY = "omb-home-screen";
export const installTab = installBrowser();
let used = false;
let prompt: WindowEventMap["beforeinstallprompt"] | undefined;

export function installOffer() {
  if (used) return;
  try { if (localStorage.getItem(INSTALL_KEY)) return; } catch { /* private tab */ }
  return installTab === "ios" ? "ios" : prompt;
}

export function closeInstall() {
  used = true;
  prompt = undefined;
  try { localStorage.setItem(INSTALL_KEY, "1"); } catch { /* kept for this tab */ }
}

if (installTab === "android") {
  window.addEventListener("beforeinstallprompt", (event) => {
    if (!(event.prompt instanceof Function)) return;
    event.preventDefault();
    if (!used) prompt = event;
  });
  window.addEventListener("appinstalled", closeInstall);
}

if (globalThis.window && !window.ogb && standalone()) closeInstall();

// Samsung Internet leaves the installed app's permission question unanswered.
export function samsungApp(): boolean {
  return Boolean(globalThis.window && !window.ogb && navigator.userAgent?.includes("SamsungBrowser/") && standalone());
}

/** Ask while handling the settings click. Browsers may reject permission
 * requests that are triggered later by an incoming SSE frame. */
export function requestNotificationPermission(): Promise<NotificationPermission> | null {
  if (typeof Notification === "undefined" || Notification.permission !== "default" || samsungApp()) return null;
  return Notification.requestPermission();
}

export type TerminalAttentionReason = "bell" | "activity" | "exit" | "error";

export interface TerminalAttentionCopy {
  label: string;
  tooltip: string;
}

export function terminalAttentionCopy(
  reason: TerminalAttentionReason,
  locale: "en" | "ko" = "en",
): TerminalAttentionCopy {
  if (locale === "ko") {
    if (reason === "bell") return { label: "대기 중", tooltip: "터미널이 입력을 기다리고 있습니다." };
    if (reason === "activity") return { label: "활동", tooltip: "터미널에 새 활동이 있습니다." };
    if (reason === "exit") return { label: "완료", tooltip: "터미널 프로세스가 끝났습니다." };
    return { label: "오류", tooltip: "터미널에서 오류를 보고했습니다." };
  }
  if (reason === "bell") return { label: "Waiting", tooltip: "The terminal is waiting for input." };
  if (reason === "activity") return { label: "Activity", tooltip: "New terminal activity." };
  if (reason === "exit") return { label: "Finished", tooltip: "The terminal process finished." };
  return { label: "Error", tooltip: "The terminal reported an error." };
}

export function buildTerminalNotification(
  bot: BotAvatarProfileInput & { id: string; name: string; threadId: string; notifications?: boolean },
  reason: TerminalAttentionReason,
  terminalSessionId?: string,
): NotifyFrame | null {
  if (bot.notifications === false) return null;
  const finished = reason === "exit";
  const key = finished ? "notify.terminalDone" : reason === "activity" ? "notify.terminalActivity" : "notify.terminalAttention";
  const frame: NotifyFrame = {
    kind: finished ? "done" : "takeover",
    botId: bot.id,
    botName: bot.name,
    threadId: bot.threadId,
    title: translate("en", key, { name: bot.name }),
    titleKo: translate("ko", key, { name: bot.name }),
    body: reason === "bell" ? "The terminal is waiting for you." : terminalAttentionCopy(reason).tooltip,
    bodyKo: terminalAttentionCopy(reason, "ko").tooltip,
    icon: botNotifyIconPath(bot),
    openTerminal: true,
  };
  if (terminalSessionId) frame.terminalSessionId = terminalSessionId;
  return frame;
}

/** The identity a notification groups under: one bot, wherever it was
 * working. Keyed by bot rather than thread so a single bot running across
 * tasks and rooms coalesces into one stack instead of stacking banners. */
export interface NotificationBotIdentity {
  id: string;
  icon?: string;
}

/** Presentation options for one bot's notifications: the stable per-bot
 * coalescing key platforms replace on (`tag`) and its face. Pure so the
 * grouping rule stays testable on its own. */
export function buildNotificationOptions(bot: NotificationBotIdentity): NotificationOptions {
  return { tag: `openmausbot:${bot.id}`, icon: bot.icon || undefined };
}

const NOTIFY_ICON_MAX_PX = 256;

/** Main can only toast a local image, so the shell gets the bot's face as PNG bytes. Undefined on any failure. */
async function notifyIconDataUrl(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    const res = await fetch(path);
    if (!res.ok) return undefined;
    const bitmap = await createImageBitmap(await res.blob());
    const side = Math.min(bitmap.width, bitmap.height);
    const size = Math.min(side, NOTIFY_ICON_MAX_PX);
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context || !size) return undefined;
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
    bitmap.close();
    return canvas.toDataURL("image/png");
  } catch {
    return undefined;
  }
}

/** Show one only while the app is unfocused: an OS toast over a focused app
 * sits on the Send button and turns a send click into a chat switch.
 * `group` is the group a bot frame's thread belongs to, so its bell quiets bot replies too. */
export function showNotification(
  frame: NotifyFrame,
  onOpen: (target: NotificationTarget) => void,
  visibleThreadId?: string | null,
  group?: string,
  stillCurrent?: () => boolean,
) {
  const chat = frame.kind === "room" ? frame.botId : frame.threadId.startsWith("joined:") ? frame.threadId : group;
  const enabled = () => allNotificationsOn() && (!chat || roomAlertsOn().includes(chat)) && stillCurrent?.() !== false;
  if (!enabled()) return;
  const title = activeLocale() === "ko" && frame.titleKo || frame.title;
  const native = typeof window !== "undefined" ? window.ogb?.showNotification : undefined;
  if (typeof native === "function") {
    const payload: Parameters<typeof native>[0] = {
      title,
      body: notificationBody(frame),
      botId: frame.botId,
      threadId: frame.threadId,
      visibleThreadId: visibleThreadId ?? null,
    };
    if (frame.openTerminal) {
      payload.openTerminal = true;
      if (frame.terminalSessionId) payload.terminalSessionId = frame.terminalSessionId;
    }
    void notifyIconDataUrl(frame.icon).then((icon) => {
      if (enabled()) native(icon ? { ...payload, icon } : payload);
    });
    return;
  }

  if (typeof Notification === "undefined") return;
  if (document.hasFocus()) return;

  const open = () => {
    window.focus();
    const target: NotificationTarget = {
      botId: frame.botId,
      threadId: frame.threadId,
    };
    if (frame.openTerminal) {
      target.openTerminal = true;
      if (frame.terminalSessionId) target.terminalSessionId = frame.terminalSessionId;
    }
    onOpen(target);
  };

  if (Notification.permission === "granted") {
    const options: NotificationOptions = {
      body: notificationBody(frame),
      ...buildNotificationOptions({ id: frame.botId, icon: frame.icon }),
    };
    try {
      new Notification(title, options).onclick = open;
    } catch {
      // Android browsers only allow worker notifications; Web Push covers the phone.
    }
  }
}
