// Phone notifications over Web Push, for Orbit opened in a phone browser (never the desktop app).
import { api } from "@/state/store";
import type { NotificationTarget } from "./notify";
import { allNotificationsOn, roomAlertsOn } from "./room-alerts";
import { joinedSelection } from "./team-rooms";
import { trackFeature, trackSetting } from "./usage-stats";

export type WebPushState = "unsupported" | "install" | "off" | "on" | "blocked";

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

export async function readWebPushState(): Promise<WebPushState> {
  if (!webPushSupported()) return needsHomeScreen() ? "install" : "unsupported";
  if (Notification.permission === "denied") return "blocked";
  return Notification.permission === "granted" && (await currentSubscription()) ? "on" : "off";
}

/** Call straight from the tap: the permission prompt needs the user gesture. */
export async function enableWebPush(): Promise<WebPushState> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "blocked" : "off";
  await navigator.serviceWorker.register("/sw.js");
  const registration = await navigator.serviceWorker.ready;
  const { publicKey }: { publicKey: string } = await api("/api/web-push");
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlBytes(publicKey) }));
  await postSubscription(subscription);
  trackSetting("phoneNotifications", "off", "on");
  trackFeature("push.on");
  return "on";
}

/** The PC sends the push, so it keeps the rooms each phone switched on with its subscription. */
export async function syncWebPushRooms(): Promise<void> {
  const subscription = await currentSubscription();
  if (subscription) await postSubscription(subscription);
}

function postSubscription(subscription: PushSubscription) {
  const body = JSON.stringify({ ...subscription.toJSON(), on: roomAlertsOn(), muted: !allNotificationsOn() });
  return api("/api/web-push/subscribe", { method: "POST", body });
}

export async function disableWebPush(): Promise<void> {
  const subscription = await currentSubscription();
  if (!subscription) return;
  await api("/api/web-push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: subscription.endpoint }) });
  await subscription.unsubscribe();
  trackSetting("phoneNotifications", "on", "off");
}

export async function testWebPush(botId?: string): Promise<void> {
  const subscription = await currentSubscription();
  if (!subscription) throw new Error("This device is not subscribed");
  await api("/api/web-push/test", { method: "POST", body: JSON.stringify({ endpoint: subscription.endpoint, botId }) });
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
