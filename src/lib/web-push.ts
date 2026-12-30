// Phone notifications over Web Push, for Orbit opened in a phone browser (never the desktop app).
import { api } from "@/state/store";
import { ConnectionError } from "./error-text";
import { activeLocale } from "./i18n";
import { samsungApp, type NotificationTarget } from "./notify";
import { allNotificationsOn, countSave, phoneAlerts, roomAlertsOn, setPhoneAlerts, setRoomAlerts, type WebPushState } from "./room-alerts";
import { joinedSelection } from "./team-rooms";
import { trackFeature, trackSetting } from "./usage-stats";

let saving = new AbortController();
let newest: Promise<void>;
/** The groups the connect under way tells the PC about. */
let telling: string[] | undefined;
let pcKey = "";
let reading = 0;
// The browser can restore a grant while the PC still has the old subscription muted.
let samsungSync: "needed" | "saving" | undefined;
/** The PC missed the newest choice. */
let unsaved = false;
/** Whether the subscription held here rings: "no" while it waits for the PC, so it goes once nobody wishes it; "unsure" when the PC's answer was lost, so it stays. */
let rings: "yes" | "no" | "unsure" = "yes";

export function webPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    !window.ogb &&
    window.isSecureContext &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

// iOS has push only in an app opened from the Home Screen; iPadOS calls itself a Mac.
function needsHomeScreen(): boolean {
  if (typeof window === "undefined" || window.ogb || !window.isSecureContext) return false;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);
  return ios && !window.matchMedia?.("(display-mode: standalone)").matches;
}

const needsChrome = () => globalThis.Notification?.permission === "default" && samsungApp();

export async function readWebPushState(): Promise<WebPushState> {
  if (needsChrome()) return "samsung";
  if (!webPushSupported()) return needsHomeScreen() ? "install" : "unsupported";
  if (Notification.permission === "denied") return "blocked";
  const held = Notification.permission === "granted" && (await currentSubscription());
  return held && !samsungSync && rings === "yes" && fits(held) ? "on" : "off";
}

/** Not `ready`, which never settles once an install fails, and no second `register`, which waits behind a stuck update. */
async function pushWorker(): Promise<ServiceWorkerRegistration> {
  const registration =
    (await navigator.serviceWorker.getRegistration("/")) ??
    (await navigator.serviceWorker.register("/sw.js").catch((cause) => {
      throw cause instanceof TypeError ? new ConnectionError() : cause;
    }));
  const worker = registration.installing ?? registration.waiting;
  await new Promise<void>((resolve, reject) => {
    const check = () => {
      if (registration.active) resolve();
      else if (!worker || worker.state === "redundant") reject(new ConnectionError());
    };
    worker?.addEventListener("statechange", check);
    check();
  });
  return registration;
}

/** Push services refuse a push signed with another key than the subscription's, as after this PC's data was started fresh. */
function fits(subscription: PushSubscription): boolean {
  const key = subscription.options?.applicationServerKey;
  return !key || !pcKey || String(new Uint8Array(key)) === String(base64UrlBytes(pcKey));
}

/** For as long as Wink is open: the site's or the phone's own settings can change the permission too. */
export function watchWebPush(): (() => void) | undefined {
  // The worker also keeps the page and the offline page, for a phone without alerts and for a Safari tab, which has no push.
  if (!window.ogb && window.isSecureContext && "serviceWorker" in navigator) void pushWorker().catch(() => {});
  if (!webPushSupported()) return;
  const off = new AbortController();
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && checkWebPush(), { signal: off.signal });
  window.addEventListener("online", checkWebPush, { signal: off.signal });
  void navigator.permissions?.query({ name: "notifications" }).then((status) => status.addEventListener("change", checkWebPush, { signal: off.signal }), () => {});
  if (samsungApp()) {
    setPhoneAlerts({ permission: Notification.permission });
    samsungSync = "needed";
  }
  // The PC drops a subscription it can't tie to a signed-in phone, so every open sends this one again.
  void syncWebPushRooms().catch(() => {});
  return () => off.abort();
}

/** The permission decides, not which question was answered: a wish connects once it is granted, or joins the connect under way that says the same. */
export async function checkWebPush(): Promise<void> {
  const read = ++reading;
  const permission = globalThis.Notification?.permission;
  const previous = phoneAlerts();
  if (previous.permission !== undefined && previous.permission !== permission && samsungApp()) samsungSync = "needed";
  if (needsChrome()) {
    for (const chat of previous.wishes) if (chat) setRoomAlerts(chat, false);
    setPhoneAlerts({ permission, state: "samsung", wishes: [], failed: undefined });
    if (samsungSync === "needed" && webPushSupported()) void save().catch(() => {});
    return;
  }
  setPhoneAlerts({ permission });
  if (permission === "granted" && (samsungSync === "needed" || unsaved || phoneAlerts().wishes.length) && telling !== roomAlertsOn()) void save().catch(() => {});
  const state = await readWebPushState().catch(() => "off" as const);
  if (read === reading && permission === globalThis.Notification?.permission) setPhoneAlerts({ state });
}

/** Call straight from the tap: the permission prompt needs the user gesture. */
export function enableWebPush(who = ""): void {
  if (needsChrome()) {
    if (who) setRoomAlerts(who, false);
    void checkWebPush();
    return;
  }
  setPhoneAlerts({ failed: undefined, wishes: [...phoneAlerts().wishes.filter((each) => each !== who), who] });
  if (Notification.permission !== "granted") void Notification.requestPermission().then(checkWebPush, checkWebPush);
  void checkWebPush();
}

/** The one place that tells the PC about alerts. It says all there is now, so it cancels the one under way, which then ends as this one does. `off` takes the subscription away. */
const save = (off = false) => (newest = tellPc(off));

async function tellPc(off: boolean): Promise<void> {
  saving.abort();
  const { signal } = (saving = new AbortController());
  const wished = (telling = phoneAlerts().wishes.length && Notification.permission === "granted" ? roomAlertsOn() : undefined);
  if (off) rings = "no";
  if (samsungSync) samsungSync = "saving";
  try {
    const registration = await (wished ? pushWorker() : navigator.serviceWorker.getRegistration("/"));
    if (wished) ({ publicKey: pcKey } = await api("/api/web-push", { cache: "no-store", signal }));
    let held = await registration?.pushManager.getSubscription();
    if (held && !signal.aborted && (wished ? !fits(held) : rings === "no")) {
      void api("/api/web-push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: held.endpoint }) }).catch(() => {});
      await held.unsubscribe();
      held = null;
    }
    signal.throwIfAborted();
    if (wished && !held) {
      rings = "no";
      held = await registration!.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlBytes(pcKey) });
    }
    if (held) {
      const tell = (sent?: number) =>
        api("/api/web-push/subscribe", { method: "POST", body: JSON.stringify({ ...held.toJSON(), on: roomAlertsOn(), muted: !allNotificationsOn() || needsChrome(), locale: activeLocale(), sent }), signal });
      const sent = countSave();
      let kept = await tell(sent);
      // The PC kept an older choice: its number is from a clock that was ahead, and the storage was emptied since.
      if (sent && kept.sent > sent) kept = await tell(countSave(kept.sent));
      pcKey = kept.publicKey;
    }
    signal.throwIfAborted();
    samsungSync = undefined;
    unsaved = false;
    rings = "yes";
    if (!wished || Notification.permission !== "granted") return checkWebPush();
    setPhoneAlerts({ state: "on", wishes: [] });
    trackSetting("phoneNotifications", "off", "on");
    trackFeature("push.on");
  } catch (cause) {
    const { state, wishes } = phoneAlerts();
    // Taken back or signed out meanwhile: the browser may have made one, or make it late.
    if (wished && !wishes.length && state === "off" && rings !== "unsure") return save(true);
    if (signal.aborted) return newest;
    if (samsungSync) samsungSync = "needed";
    if (!wished) {
      unsaved = true;
      throw cause;
    }
    if (rings === "no") rings = "unsure";
    for (const who of wishes) if (who) setRoomAlerts(who, false);
    setPhoneAlerts({ wishes: [], failed: { cause, wishes } });
  } finally {
    if (!signal.aborted) telling = undefined;
  }
}

/** The PC sends the push, so it keeps the rooms each phone switched on. A group switched `off` takes its wish back. */
export async function syncWebPushRooms(off?: string): Promise<void> {
  if (off) setRoomAlerts(off, false);
  setPhoneAlerts({ wishes: phoneAlerts().wishes.filter((who) => who !== off) });
  if (phoneAlerts().wishes.length) void save().catch(() => {});
  else await save();
}

export async function disableWebPush(): Promise<void> {
  setPhoneAlerts({ wishes: [] });
  await save(true);
  trackSetting("phoneNotifications", "on", "off");
}

export async function testWebPush(botId?: string): Promise<void> {
  const subscription = await currentSubscription();
  if (!subscription) throw new Error("This device is not subscribed");
  await api("/api/web-push/test", { method: "POST", body: JSON.stringify({ endpoint: subscription.endpoint, botId, locale: activeLocale() }) });
}

/** The bot/thread a push notification opens, from its `/?bot=&thread=` url, or a joined room from `/?room=`. */
export function webPushTarget(search: string): NotificationTarget | null {
  const params = new URLSearchParams(search);
  const room = params.get("room");
  if (room) return { botId: joinedSelection(room), threadId: joinedSelection(room) };
  const botId = params.get("bot");
  const threadId = params.get("thread");
  return botId && threadId ? { botId, threadId } : null;
}

/** The blocker a tapped bot call rang about, from its `call=` param. */
export function webPushCall(search: string): string | null {
  return new URLSearchParams(search).get("call")?.trim() || null;
}

function base64UrlBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
